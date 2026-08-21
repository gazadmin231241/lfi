import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { attemptWork } from "../src/attempt-work.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { runCommand } from "../src/process.js";
import { codexCompletionEvent } from "./helpers/agent-events.js";
import { useFixtureSkillRoot } from "./support.js";

// Prompt rendering inlines skill bodies, so stock templates need a skill root
// that does not depend on what this machine has installed.
useFixtureSkillRoot();

/**
 * Verification only asks whether each stated finding was resolved, so it can
 * run on a cheaper model than review itself. `VERIFIER_MODEL` selects that
 * model; unset, verification must stay on the reviewer's model.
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

/**
 * A stub agent that reviews with one blocking finding, then resolves it on
 * re-review, recording the arguments each phase was started with.
 */
const prepare = async (prefix: string) => {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const tools = join(root, "tools");
  const reviewArgs = join(root, "review-args");
  const verifyArgs = join(root, "verify-args");
  await mkdir(tools, { recursive: true });
  await initRepo(root);
  await writeFile(
    join(tools, "codex"),
    `#!/bin/sh
prompt=$(cat)
verdicts_path=$(printf '%s\\n' "$prompt" | sed -n 's/^Verdicts file: //p')
findings_path=$(printf '%s\\n' "$prompt" | sed -n 's/^Findings file: //p')
if [ -n "$verdicts_path" ]; then
  printf '%s\\n' "$*" >> "${verifyArgs}"
  printf '[{"verdict":"resolved","rationale":"addressed"}]' > "$verdicts_path"
  ${codexCompletionEvent("completed", "verified")}
  exit 0
fi
if [ -n "$findings_path" ]; then
  printf '%s\\n' "$*" >> "${reviewArgs}"
  printf '[{"axis":"spec","severity":"blocking","description":"missing guard","failureScenario":"an empty input is accepted"}]' > "$findings_path"
  ${codexCompletionEvent("completed", "reviewed")}
  exit 0
fi
printf 'implemented\\n' > implemented.txt
${codexCompletionEvent("completed", "implemented")}
`,
  );
  await chmod(join(tools, "codex"), 0o755);
  return { root, tools, reviewArgs, verifyArgs };
};

const runAttempt = (root: string, config: Partial<typeof DEFAULT_CONFIG>) =>
  attemptWork({
    cwd: root,
    worktreesRoot: join(root, ".lfi", "worktrees"),
    baseRef: "main",
    task: {
      id: "LFI-91",
      number: 91,
      title: "Verify remediation cheaply",
      sourcePath: ".scratch/[READY] LFI-91 — verify.md",
      body: "Create implemented.txt.",
    },
    config: {
      ...DEFAULT_CONFIG,
      ISOLATION_PROVIDER: "none" as const,
      VALIDATION_RETRY_COUNT: 0,
      VALIDATION_REPAIR_ATTEMPTS: 0,
      VALIDATE_COMMAND: "true",
      DEFAULT_MODEL: "codex:worker-model",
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

test("verification runs on the reviewer model when VERIFIER_MODEL is empty", async () => {
  const { root, tools, reviewArgs, verifyArgs } = await prepare(
    "lfi-verifier-inherit-",
  );
  const originalPath = process.env.PATH;
  process.env.PATH = `${tools}:${originalPath ?? ""}`;
  try {
    const attempt = await runAttempt(root, {
      REVIEWER_MODEL: "codex:reviewer-model",
    });

    assert.equal(attempt.accepted, true, attempt.summary);
    assert.match(await readFile(reviewArgs, "utf8"), /--model reviewer-model/u);
    assert.match(await readFile(verifyArgs, "utf8"), /--model reviewer-model/u);
  } finally {
    process.env.PATH = originalPath;
  }
});

test("verification runs on VERIFIER_MODEL while review keeps the reviewer model", async () => {
  const { root, tools, reviewArgs, verifyArgs } = await prepare(
    "lfi-verifier-own-",
  );
  const originalPath = process.env.PATH;
  process.env.PATH = `${tools}:${originalPath ?? ""}`;
  try {
    const attempt = await runAttempt(root, {
      REVIEWER_MODEL: "codex:reviewer-model",
      VERIFIER_MODEL: "codex:verifier-model",
    });

    assert.equal(attempt.accepted, true, attempt.summary);
    const review = await readFile(reviewArgs, "utf8");
    const verify = await readFile(verifyArgs, "utf8");
    assert.match(review, /--model reviewer-model/u);
    assert.doesNotMatch(review, /verifier-model/u);
    assert.match(verify, /--model verifier-model/u);
    assert.doesNotMatch(verify, /reviewer-model/u);
  } finally {
    process.env.PATH = originalPath;
  }
});
