import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { attemptWork } from "../src/attempt-work.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import type { ExecutionTier } from "../src/execution-tier.js";
import type { Language } from "../src/i18n.js";
import { runCommand } from "../src/process.js";
import { codexCompletionEvent } from "./helpers/agent-events.js";
import { useFixtureSkillRoot } from "./support.js";

useFixtureSkillRoot();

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
 * Runs one task whose review always reports a blocking finding that
 * verification would resolve, so the number of agent calls tells the review
 * depth apart: one call skips review, two stop at review, four run the full
 * remediation and verification cycle.
 */
const runLightTierAttempt = async (options: {
  tier?: ExecutionTier;
  config?: Partial<typeof DEFAULT_CONFIG>;
  language?: Language;
  reviewOutput?: string;
}) => {
  const root = await mkdtemp(join(tmpdir(), "lfi-light-tier-"));
  const worktreesRoot = join(root, ".lfi", "worktrees");
  const tools = join(root, "tools");
  const calls = join(root, "codex-calls");
  const logs = join(root, ".lfi", "logs");
  const printed: string[] = [];
  await mkdir(tools, { recursive: true });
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
  await writeFile(
    join(tools, "codex"),
    `#!/bin/sh
prompt=$(cat)
call=1
if [ -f "${calls}" ]; then call=$(( $(wc -l < "${calls}") + 1 )); fi
printf '%s\n' "$call" >> "${calls}"
if [ "$call" -eq 1 ]; then
  printf 'implemented\n' > result.txt
  ${codexCompletionEvent("completed", "phase completed")}
else
  findings_path=$(printf '%s\n' "$prompt" | sed -n 's/^Findings file: //p')
  if [ -n "$findings_path" ]; then
    printf '%s' '${options.reviewOutput ?? blockingFinding}' > "$findings_path"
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
        id: "LFI-7",
        number: 7,
        title: "Take the light path",
        sourcePath: ".scratch/[READY] LFI-7 — light.md",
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
        output: {
          log: (message) => printed.push(message),
          error: (message) => printed.push(message),
          flush: async () => undefined,
        },
      },
      taskTemplate: "Implement {{TASK_ID}}.",
      language: options.language ?? "en",
    });
    return { result, calls, logs, printed: printed.join("\n") };
  } finally {
    process.env.PATH = originalPath;
  }
};

test("the default light tier review depth keeps the full remediation cycle", async () => {
  const { result, calls, printed } = await runLightTierAttempt({ tier: "light" });

  assert.equal(DEFAULT_CONFIG.LIGHT_TIER_REVIEW, "full");
  assert.equal(result.accepted, true, result.summary);
  assert.equal(await readFile(calls, "utf8"), "1\n2\n3\n4\n");
  assert.doesNotMatch(printed, /light tier/u);
});

test("advisory light tier review accepts blocking findings without remediation", async () => {
  const { result, calls, logs, printed } = await runLightTierAttempt({
    tier: "light",
    config: { LIGHT_TIER_REVIEW: "advisory" },
  });

  assert.equal(result.accepted, true, result.summary);
  assert.equal(await readFile(calls, "utf8"), "1\n2\n");
  assert.match(printed, /light tier/u);
  assert.match(printed, /LIGHT_TIER_REVIEW=advisory/u);
  assert.match(printed, /The empty value is accepted\./u);
  assert.match(
    await readFile(join(logs, "LFI-7-review.log"), "utf8"),
    /The empty value is accepted\./u,
  );
  await assert.rejects(readFile(join(logs, "LFI-7-remediation.log"), "utf8"));
  await assert.rejects(readFile(join(logs, "LFI-7-verification.log"), "utf8"));
});

test("advisory light tier review reports a clean review too", async () => {
  const { result, printed } = await runLightTierAttempt({
    tier: "light",
    config: { LIGHT_TIER_REVIEW: "advisory" },
    reviewOutput: "[]",
  });

  assert.equal(result.accepted, true, result.summary);
  assert.match(printed, /light tier/u);
  assert.match(printed, /no blocking findings/u);
});

test("the light tier notice follows the configured language", async () => {
  const { printed } = await runLightTierAttempt({
    tier: "light",
    config: { LIGHT_TIER_REVIEW: "advisory" },
    language: "ru",
  });

  assert.match(printed, /уровень light/u);
  assert.match(printed, /не отработан/u);
});

test("light tier review can be skipped entirely", async () => {
  const { result, calls, logs, printed } = await runLightTierAttempt({
    tier: "light",
    config: { LIGHT_TIER_REVIEW: "off" },
  });

  assert.equal(result.accepted, true, result.summary);
  assert.equal(await readFile(calls, "utf8"), "1\n");
  assert.match(printed, /LIGHT_TIER_REVIEW=off/u);
  await assert.rejects(readFile(join(logs, "LFI-7-review.log"), "utf8"));
});

test("standard tasks keep the full cycle whatever the light tier depth is", async () => {
  for (const depth of ["advisory", "off"] as const) {
    const { result, calls, printed } = await runLightTierAttempt({
      tier: "standard",
      config: { LIGHT_TIER_REVIEW: depth },
    });

    assert.equal(result.accepted, true, result.summary);
    assert.equal(await readFile(calls, "utf8"), "1\n2\n3\n4\n");
    assert.doesNotMatch(printed, /LIGHT_TIER_REVIEW/u);
  }
});

test("deep tasks keep the full cycle whatever the light tier depth is", async () => {
  for (const depth of ["advisory", "off"] as const) {
    const { result, calls } = await runLightTierAttempt({
      tier: "deep",
      config: { LIGHT_TIER_REVIEW: depth },
    });

    assert.equal(result.accepted, true, result.summary);
    assert.equal(await readFile(calls, "utf8"), "1\n2\n3\n4\n");
  }
});

test("a task without a declared tier keeps the full cycle", async () => {
  const { result, calls } = await runLightTierAttempt({
    config: { LIGHT_TIER_REVIEW: "off" },
  });

  assert.equal(result.accepted, true, result.summary);
  assert.equal(await readFile(calls, "utf8"), "1\n2\n3\n4\n");
});

test("REVIEW_ENABLED=false still wins over an advisory light tier depth", async () => {
  const { result, calls, printed } = await runLightTierAttempt({
    tier: "light",
    config: { LIGHT_TIER_REVIEW: "advisory", REVIEW_ENABLED: false },
  });

  assert.equal(result.accepted, true, result.summary);
  assert.equal(await readFile(calls, "utf8"), "1\n");
  assert.doesNotMatch(printed, /LIGHT_TIER_REVIEW/u);
});
