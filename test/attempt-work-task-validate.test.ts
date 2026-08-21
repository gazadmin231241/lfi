import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { attemptWork } from "../src/attempt-work.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { runCommand } from "../src/process.js";
import {
  codexCompletionEvent,
  completeReviewWithNoFindings,
} from "./helpers/agent-events.js";
import { useFixtureSkillRoot } from "./support.js";

// Prompt rendering inlines skill bodies, so stock templates need a skill root
// that does not depend on what this machine has installed.
useFixtureSkillRoot();

/**
 * `TASK_VALIDATE_COMMAND` is the per-task gate. A project whose full
 * validation is expensive can point it at a cheaper range-aware check; an
 * empty value must keep the per-task gate on `VALIDATE_COMMAND`.
 */

const initRepo = async (root: string) => {
  const git = async (...args: string[]) => {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
  };
  await git("init", "-b", "main");
  await git("config", "user.name", "LFI Test");
  await git("config", "user.email", "lfi@example.test");
  await writeFile(join(root, "README.md"), "base\n");
  await git("add", ".");
  await git("commit", "-m", "test: initialize repository");
};

const prepare = async (prefix: string) => {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const tools = join(root, "tools");
  await mkdir(tools, { recursive: true });
  await initRepo(root);
  await writeFile(
    join(tools, "codex"),
    `#!/bin/sh
${completeReviewWithNoFindings(codexCompletionEvent("completed", "reviewed"))}
printf 'implemented\n' > implemented.txt
${codexCompletionEvent("completed", "implemented")}
`,
  );
  await chmod(join(tools, "codex"), 0o755);
  return { root, tools };
};

const runAttempt = (root: string, config: Partial<typeof DEFAULT_CONFIG>) =>
  attemptWork({
    cwd: root,
    worktreesRoot: join(root, ".lfi", "worktrees"),
    baseRef: "main",
    task: {
      id: "LFI-90",
      number: 90,
      title: "Validate a single task",
      sourcePath: ".scratch/[READY] LFI-90 — validate.md",
      body: "Create implemented.txt.",
    },
    config: {
      ...DEFAULT_CONFIG,
      ISOLATION_PROVIDER: "none" as const,
      VALIDATION_RETRY_COUNT: 0,
      VALIDATION_REPAIR_ATTEMPTS: 0,
      ...config,
    },
    gitDirectory: join(root, ".git"),
    log: {
      directory: join(root, ".lfi", "logs"),
      startedAt: new Date().toISOString(),
      iteration: 1,
    },
    taskTemplate: "Implement {{TASK_ID}}.",
    language: "en" as const,
    stateRoot: join(root, ".lfi", "state"),
  });

test("per-task validation runs the task command with the change range substituted", async () => {
  const { root, tools } = await prepare("lfi-task-validate-");
  const taskCalls = join(root, "task-validate-calls");
  const fullCalls = join(root, "full-validate-calls");
  const originalPath = process.env.PATH;
  process.env.PATH = `${tools}:${originalPath ?? ""}`;
  try {
    const attempt = await runAttempt(root, {
      VALIDATE_COMMAND: `printf 'full\n' >> "${fullCalls}"`,
      TASK_VALIDATE_COMMAND:
        `printf '%s\n' "{{BASE_REF}} {{HEAD}}" >> "${taskCalls}"`,
    });

    assert.equal(attempt.accepted, true, attempt.summary);
    const head = await runCommand("git", ["rev-parse", "HEAD"], {
      cwd: attempt.worktreePath ?? root,
    });
    assert.equal(head.exitCode, 0, head.stderr);
    assert.equal(
      await readFile(taskCalls, "utf8"),
      `main ${head.stdout.trim()}\n`,
      "the task gate receives the base ref and the validated commit",
    );
    assert.equal(
      existsSync(fullCalls),
      false,
      "the full validation command does not run per task",
    );
  } finally {
    process.env.PATH = originalPath;
  }
});

test("per-task validation falls back to the full command when the task command is empty", async () => {
  const { root, tools } = await prepare("lfi-task-validate-fallback-");
  const fullCalls = join(root, "full-validate-calls");
  const originalPath = process.env.PATH;
  process.env.PATH = `${tools}:${originalPath ?? ""}`;
  try {
    const attempt = await runAttempt(root, {
      VALIDATE_COMMAND: `printf 'full\n' >> "${fullCalls}"`,
    });

    assert.equal(attempt.accepted, true, attempt.summary);
    assert.equal(await readFile(fullCalls, "utf8"), "full\n");
  } finally {
    process.env.PATH = originalPath;
  }
});

/**
 * A repair commits new work, so `HEAD` moves. The range the gate is told must
 * move with it: a command still naming the pre-repair commit would judge the
 * work as it was before the repair and call it green.
 */
test("the substituted range follows HEAD across a validation repair", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-task-validate-repair-"));
  const tools = join(root, "tools");
  await mkdir(tools, { recursive: true });
  await initRepo(root);
  // Every non-review session leaves a distinct change behind, so the repair
  // produces a real commit and moves HEAD.
  await writeFile(
    join(tools, "codex"),
    `#!/bin/sh
${completeReviewWithNoFindings(codexCompletionEvent("completed", "reviewed"))}
n=$(cat sessions.txt 2>/dev/null || echo 0)
n=$((n + 1))
printf '%s\n' "$n" > sessions.txt
${codexCompletionEvent("completed", "implemented")}
`,
  );
  await chmod(join(tools, "codex"), 0o755);
  const calls = join(root, "task-validate-heads");
  const counter = join(root, "task-validate-counter");
  const originalPath = process.env.PATH;
  process.env.PATH = `${tools}:${originalPath ?? ""}`;
  try {
    const attempt = await runAttempt(root, {
      VALIDATION_REPAIR_ATTEMPTS: 1,
      VALIDATE_COMMAND: "true",
      TASK_VALIDATE_COMMAND: [
        `printf '%s\n' "{{HEAD}}" >> "${calls}"`,
        `n=$(cat "${counter}" 2>/dev/null || echo 0)`,
        "n=$((n + 1))",
        `printf '%s\n' "$n" > "${counter}"`,
        `[ "$n" -ge 2 ]`,
      ].join("; "),
    });

    assert.equal(attempt.accepted, true, attempt.summary);
    const heads = (await readFile(calls, "utf8")).trim().split("\n");
    assert.equal(heads.length, 2, "the gate ran once before and once after the repair");
    assert.notEqual(
      heads[0],
      heads[1],
      "the post-repair run is told the commit the repair produced",
    );
    const head = await runCommand("git", ["rev-parse", "HEAD"], {
      cwd: attempt.worktreePath ?? root,
    });
    assert.equal(head.exitCode, 0, head.stderr);
    assert.equal(heads[1], head.stdout.trim());
  } finally {
    process.env.PATH = originalPath;
  }
});

test("a failing task command rejects the attempt even when the full command would pass", async () => {
  const { root, tools } = await prepare("lfi-task-validate-red-");
  const originalPath = process.env.PATH;
  process.env.PATH = `${tools}:${originalPath ?? ""}`;
  try {
    const attempt = await runAttempt(root, {
      VALIDATE_COMMAND: "true",
      TASK_VALIDATE_COMMAND: "printf 'range gate is red\n' >&2; exit 1",
    });

    assert.equal(attempt.accepted, false);
    assert.match(attempt.summary, /range gate is red/u);
  } finally {
    process.env.PATH = originalPath;
  }
});
