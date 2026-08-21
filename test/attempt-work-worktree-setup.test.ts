import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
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

/**
 * `WORKTREE_SETUP_COMMAND` prepares a worktree (e.g. installing
 * dependencies). It must run once per worktree, and must run again on a
 * reused worktree that never completed setup successfully, instead of only
 * running when the worktree was just created.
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

test("worktree setup runs on creation but not again on a clean reused worktree", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-worktree-setup-once-"));
  const worktreesRoot = join(root, ".lfi", "worktrees");
  const stateRoot = join(root, ".lfi", "state");
  const tools = join(root, "tools");
  const logs = join(root, ".lfi", "logs");
  const calls = join(root, "codex-calls");
  const setupCalls = join(root, "setup-calls");
  await mkdir(tools, { recursive: true });
  await initRepo(root);
  await writeFile(
    join(tools, "codex"),
    `#!/bin/sh
printf 'called\n' >> "${calls}"
${completeReviewWithNoFindings(codexCompletionEvent("completed", "reviewed"))}
printf 'implemented\n' > implemented.txt
${codexCompletionEvent("completed", "implemented")}
`,
  );
  await chmod(join(tools, "codex"), 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${tools}:${originalPath ?? ""}`;
  const runAttempt = () =>
    attemptWork({
      cwd: root,
      worktreesRoot,
      baseRef: "main",
      task: {
        id: "LFI-20",
        number: 20,
        title: "Reuse a prepared worktree",
        sourcePath: ".scratch/[READY] LFI-20 — reuse.md",
        body: "Create implemented.txt.",
      },
      config: {
        ...DEFAULT_CONFIG,
        ISOLATION_PROVIDER: "none" as const,
        WORKTREE_SETUP_COMMAND: `printf 'setup\n' >> "${setupCalls}"`,
        VALIDATION_RETRY_COUNT: 0,
        VALIDATION_REPAIR_ATTEMPTS: 0,
        VALIDATE_COMMAND: "printf 'still red\n' >&2; exit 1",
      },
      gitDirectory: join(root, ".git"),
      log: { directory: logs, startedAt: new Date().toISOString(), iteration: 1 },
      taskTemplate: "Implement {{TASK_ID}}.",
      language: "en" as const,
      stateRoot,
    });
  try {
    const first = await runAttempt();
    assert.equal(first.accepted, false);
    assert.equal(first.validationPending, true);
    assert.equal(
      await readFile(setupCalls, "utf8"),
      "setup\n",
      "setup runs once for the newly created worktree",
    );

    const second = await runAttempt();
    assert.equal(second.accepted, false);
    assert.equal(second.validationPending, true);
    assert.equal(
      await readFile(setupCalls, "utf8"),
      "setup\n",
      "setup does not run again for a worktree it already prepared",
    );
    assert.equal(
      await readFile(calls, "utf8"),
      "called\ncalled\n",
      "the reused worktree short-circuits before re-running the worker or reviewer",
    );
  } finally {
    process.env.PATH = originalPath;
  }
});

test("worktree setup re-runs on a reused worktree whose setup never completed", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-worktree-setup-retry-"));
  const worktreesRoot = join(root, ".lfi", "worktrees");
  const stateRoot = join(root, ".lfi", "state");
  const tools = join(root, "tools");
  const logs = join(root, ".lfi", "logs");
  const calls = join(root, "codex-calls");
  const setupCalls = join(root, "setup-calls");
  await mkdir(tools, { recursive: true });
  await initRepo(root);
  await writeFile(
    join(tools, "codex"),
    `#!/bin/sh
printf 'called\n' >> "${calls}"
${completeReviewWithNoFindings(codexCompletionEvent("completed", "reviewed"))}
printf 'implemented\n' > implemented.txt
${codexCompletionEvent("completed", "implemented")}
`,
  );
  await chmod(join(tools, "codex"), 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${tools}:${originalPath ?? ""}`;
  const taskKey = "lfi-21";
  const runAttempt = () =>
    attemptWork({
      cwd: root,
      worktreesRoot,
      baseRef: "main",
      task: {
        id: "LFI-21",
        number: 21,
        title: "Repair a worktree missing its setup marker",
        sourcePath: ".scratch/[READY] LFI-21 — repair.md",
        body: "Create implemented.txt.",
      },
      config: {
        ...DEFAULT_CONFIG,
        ISOLATION_PROVIDER: "none" as const,
        WORKTREE_SETUP_COMMAND: `printf 'setup\n' >> "${setupCalls}"`,
        VALIDATION_RETRY_COUNT: 0,
        VALIDATION_REPAIR_ATTEMPTS: 0,
        VALIDATE_COMMAND: "printf 'still red\n' >&2; exit 1",
      },
      gitDirectory: join(root, ".git"),
      log: { directory: logs, startedAt: new Date().toISOString(), iteration: 1 },
      taskTemplate: "Implement {{TASK_ID}}.",
      language: "en" as const,
      stateRoot,
    });
  try {
    const first = await runAttempt();
    assert.equal(first.accepted, false);
    assert.equal(first.validationPending, true);
    assert.equal(await readFile(setupCalls, "utf8"), "setup\n");

    // Simulate an interrupted run: the worktree survives but its setup marker
    // does not (e.g. it predates this LFI version, or a prior setup run was
    // killed before writing the marker).
    await rm(`${join(worktreesRoot, taskKey)}.setup-complete`, { force: true });

    const second = await runAttempt();
    assert.equal(second.accepted, false);
    assert.equal(second.validationPending, true);
    assert.equal(
      await readFile(setupCalls, "utf8"),
      "setup\nsetup\n",
      "setup re-runs because the reused worktree never recorded a completed setup",
    );
  } finally {
    process.env.PATH = originalPath;
  }
});
