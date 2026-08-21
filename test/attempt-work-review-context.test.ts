import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { attemptWork } from "../src/attempt-work.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import type { ExecutionTier } from "../src/execution-tier.js";
import { runCommand } from "../src/process.js";
import { codexCompletionEvent } from "./helpers/agent-events.js";
import { useFixtureSkillRoot } from "./support.js";

useFixtureSkillRoot();

// The review, remediation, and verification phases are told which task they
// are judging (id, task document, implementer's summary) instead of
// rediscovering it by searching the repo, and any phase whose provider
// reported an exhausted allowance marks the whole attempt.

const taskId = "LFI-90";
const taskDocument = ".scratch/[READY] LFI-90 — wire the review context.md";
const implementerSummary = "Implemented the widget and covered it with tests.";

const blockingFinding = JSON.stringify([{
  axis: "spec",
  severity: "blocking",
  description: "The empty value is accepted.",
  failureScenario: "Submitting an empty value reports success.",
}]);

const resolvedVerdict = JSON.stringify([{
  verdict: "resolved",
  rationale: "The empty value is now rejected.",
}]);

/**
 * Runs one attempt with a fake `codex` that records the prompt of every phase,
 * so the tests can read back what each phase was actually told.
 */
const runAttempt = async (options: {
  tier?: ExecutionTier;
  config?: Partial<typeof DEFAULT_CONFIG>;
  /** Findings the review phase writes; defaults to none. */
  reviewOutput?: string;
  /** Extra shell run by the fake agent on the given call number. */
  onCall?: { call: number; script: string };
}) => {
  const root = await mkdtemp(join(tmpdir(), "lfi-review-context-"));
  const worktreesRoot = join(root, ".lfi", "worktrees");
  const tools = join(root, "tools");
  const calls = join(root, "codex-calls");
  const prompts = join(root, "prompts");
  const logs = join(root, ".lfi", "logs");
  await mkdir(tools, { recursive: true });
  await mkdir(prompts, { recursive: true });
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
  const extra = options.onCall
    ? `if [ "$call" -eq ${options.onCall.call} ]; then
  ${options.onCall.script}
fi
`
    : "";
  await writeFile(
    join(tools, "codex"),
    `#!/bin/sh
prompt=$(cat)
call=1
if [ -f "${calls}" ]; then call=$(( $(wc -l < "${calls}") + 1 )); fi
printf '%s\n' "$call" >> "${calls}"
printf '%s' "$prompt" > "${prompts}/$call.txt"
${extra}if [ "$call" -eq 1 ]; then
  printf 'implemented\n' > result.txt
  ${codexCompletionEvent("completed", implementerSummary)}
else
  findings_path=$(printf '%s\n' "$prompt" | sed -n 's/^Findings file: //p')
  if [ -n "$findings_path" ]; then
    printf '%s' '${options.reviewOutput ?? "[]"}' > "$findings_path"
  fi
  verdicts_path=$(printf '%s\n' "$prompt" | sed -n 's/^Verdicts file: //p')
  if [ -n "$verdicts_path" ]; then
    printf '%s' '${resolvedVerdict}' > "$verdicts_path"
  fi
  ${codexCompletionEvent("completed", "phase completed")}
fi
`,
  );
  await chmod(join(tools, "codex"), 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${tools}:${originalPath ?? ""}`;
  try {
    const result = await attemptWork({
      cwd: root,
      worktreesRoot,
      baseRef: "main",
      task: {
        id: taskId,
        number: 90,
        title: "Wire the review context",
        sourcePath: taskDocument,
        body: "Implement a small change.",
        ...(options.tier ? { executionTier: options.tier } : {}),
      },
      config: {
        ...DEFAULT_CONFIG,
        ISOLATION_PROVIDER: "none",
        ...options.config,
      },
      gitDirectory: join(root, ".git"),
      log: {
        directory: logs,
        startedAt: new Date().toISOString(),
        iteration: 1,
      },
      taskTemplate: "Implement {{TASK_ID}}.",
      language: "en",
    });
    const promptFor = async (call: number) =>
      readFile(join(prompts, `${call}.txt`), "utf8");
    return { result, calls, promptFor };
  } finally {
    process.env.PATH = originalPath;
  }
};

const assertCarriesTaskContext = (prompt: string) => {
  assert.match(prompt, new RegExp(`Task: ${taskId}`, "u"));
  assert.ok(
    prompt.includes(`Task document: ${taskDocument}`),
    `prompt is missing the task document path:\n${prompt}`,
  );
  assert.ok(
    prompt.includes(`Implementer's summary: ${implementerSummary}`),
    `prompt is missing the implementer's summary:\n${prompt}`,
  );
};

test("the review phase is told the task id, task document, and implementer's summary", async () => {
  const { result, calls, promptFor } = await runAttempt({});

  assert.equal(result.accepted, true, result.summary);
  assert.equal(await readFile(calls, "utf8"), "1\n2\n");
  assertCarriesTaskContext(await promptFor(2));
});

test("the remediation and verification phases carry the same task context", async () => {
  const { result, calls, promptFor } = await runAttempt({
    reviewOutput: blockingFinding,
  });

  assert.equal(result.accepted, true, result.summary);
  assert.equal(await readFile(calls, "utf8"), "1\n2\n3\n4\n");
  assertCarriesTaskContext(await promptFor(3));
  assertCarriesTaskContext(await promptFor(4));
});

test("no phase prompt is left with an unfilled task-context placeholder", async () => {
  const { promptFor } = await runAttempt({ reviewOutput: blockingFinding });

  for (const call of [2, 3, 4]) {
    assert.doesNotMatch(await promptFor(call), /\{\{[A-Z_]+\}\}/u);
  }
});

test("a light tier attempt with review off still completes", async () => {
  const { result, calls } = await runAttempt({
    tier: "light",
    config: { LIGHT_TIER_REVIEW: "off" },
  });

  assert.equal(result.accepted, true, result.summary);
  assert.equal(await readFile(calls, "utf8"), "1\n");
  assert.equal(result.providerLimitReached, undefined);
});

test("a light tier attempt with advisory review still fills the review context", async () => {
  const { result, calls, promptFor } = await runAttempt({
    tier: "light",
    config: { LIGHT_TIER_REVIEW: "advisory" },
    reviewOutput: blockingFinding,
  });

  assert.equal(result.accepted, true, result.summary);
  assert.equal(await readFile(calls, "utf8"), "1\n2\n");
  assertCarriesTaskContext(await promptFor(2));
});

test("an attempt whose task phase failed on the provider limit reports it with the reset hint", async () => {
  const { result, calls } = await runAttempt({
    onCall: {
      call: 1,
      script: `echo "You've hit your usage limit. Resets 3:40pm (Europe/Moscow)" >&2
  exit 1`,
    },
  });

  assert.equal(result.accepted, false);
  assert.equal(result.providerLimitReached, true);
  assert.equal(result.providerLimitResetHint, "3:40pm (Europe/Moscow)");
  // The failed phase ends the attempt: no review is spent on an allowance
  // that is already out.
  assert.equal(await readFile(calls, "utf8"), "1\n");
});

test("a phase that merely mentioned a limit and still completed is not a limit", async () => {
  const { result } = await runAttempt({
    onCall: {
      call: 1,
      script: `echo "Added the middleware; a rate limit reached response now retries." >&2`,
    },
  });

  assert.equal(result.accepted, true, result.summary);
  assert.equal(result.providerLimitReached, undefined);
  assert.equal(result.providerLimitResetHint, undefined);
});

test("an attempt whose review phase failed on the provider limit reports it too", async () => {
  const { result } = await runAttempt({
    onCall: {
      call: 2,
      script: `echo "usage limit reached. resets in 20 minutes" >&2
  exit 1`,
    },
  });

  assert.equal(result.accepted, false);
  assert.equal(result.providerLimitReached, true);
  assert.equal(result.providerLimitResetHint, "in 20 minutes");
});

test("an attempt no phase reported a limit for carries no limit fields", async () => {
  const { result } = await runAttempt({ reviewOutput: blockingFinding });

  assert.equal(result.accepted, true, result.summary);
  assert.equal(result.providerLimitReached, undefined);
  assert.equal(result.providerLimitResetHint, undefined);
});
