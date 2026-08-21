import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { attemptWork } from "../src/attempt-work.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { integrateAttempts } from "../src/integration.js";
import { runCommand } from "../src/process.js";
import { createRunMetrics } from "../src/run-metrics.js";
import { codexCompletionEvent } from "./helpers/agent-events.js";
import { useFixtureSkillRoot } from "./support.js";

// Prompt rendering inlines skill bodies, so stock templates need a skill root
// that does not depend on what this machine has installed.
useFixtureSkillRoot();

/**
 * Every agent invocation a task goes through must reach the run's metrics as
 * its own measurement: the number of measurements on a stage is what tells the
 * reader how many rounds that stage needed.
 */

const codexUsageEvent = (input: number, output: number): string =>
  `printf '%s\\n' '${JSON.stringify({
    type: "turn.completed",
    usage: {
      input_tokens: input,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: output,
    },
  })}'`;

const initRepo = async (root: string): Promise<void> => {
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.name", "LFI Test"],
    ["config", "user.email", "lfi@example.test"],
  ]) {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
  }
  await writeFile(join(root, "README.md"), "base\n");
  for (const args of [
    ["add", "."],
    ["commit", "-m", "test: initialize repository"],
  ]) {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
  }
};

const prepare = async (
  prefix: string,
  codexScript: string,
): Promise<{ root: string; tools: string }> => {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const tools = join(root, "tools");
  await mkdir(tools, { recursive: true });
  await initRepo(root);
  await writeFile(join(tools, "codex"), codexScript.replaceAll("{{ROOT}}", root));
  await chmod(join(tools, "codex"), 0o755);
  return { root, tools };
};

const runAttempt = (
  root: string,
  metrics: ReturnType<typeof createRunMetrics>,
  config: Partial<typeof DEFAULT_CONFIG> = {},
) =>
  attemptWork({
    cwd: root,
    worktreesRoot: join(root, ".lfi", "worktrees"),
    baseRef: "main",
    task: {
      id: "LFI-91",
      number: 91,
      title: "Measure the pipeline",
      sourcePath: ".scratch/[READY] LFI-91 — measure.md",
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
    metrics,
  });

const withTools = async <T>(
  tools: string,
  body: () => Promise<T>,
): Promise<T> => {
  const originalPath = process.env.PATH;
  process.env.PATH = `${tools}:${originalPath ?? ""}`;
  try {
    return await body();
  } finally {
    process.env.PATH = originalPath;
  }
};

test("every agent phase of an attempt is recorded, once per round", async () => {
  // Verification reports the finding unresolved on the first round, so the
  // remediation and verification stages each run twice.
  const { root, tools } = await prepare(
    "lfi-metrics-rounds-",
    `#!/bin/sh
prompt=$(cat)
verdicts_path=$(printf '%s\\n' "$prompt" | sed -n 's/^Verdicts file: //p')
findings_path=$(printf '%s\\n' "$prompt" | sed -n 's/^Findings file: //p')
${codexUsageEvent(1200, 300)}
if [ -n "$verdicts_path" ]; then
  if [ -f "{{ROOT}}/verified-once" ]; then
    printf '[{"verdict":"resolved","rationale":"addressed"}]' > "$verdicts_path"
  else
    touch "{{ROOT}}/verified-once"
    printf '[{"verdict":"unresolved","rationale":"still open"}]' > "$verdicts_path"
  fi
  ${codexCompletionEvent("completed", "verified")}
  exit 0
fi
if [ -n "$findings_path" ]; then
  printf '[{"axis":"spec","severity":"blocking","description":"missing guard","failureScenario":"an empty input is accepted"}]' > "$findings_path"
  ${codexCompletionEvent("completed", "reviewed")}
  exit 0
fi
printf 'work %s\\n' "$(date +%s%N)" >> implemented.txt
${codexCompletionEvent("completed", "implemented")}
`,
  );
  const metrics = createRunMetrics("run-1");
  const attempt = await withTools(tools, () =>
    runAttempt(root, metrics, { MAX_REMEDIATION_ROUNDS: 2 }),
  );

  assert.equal(attempt.accepted, true, attempt.summary);
  const report = metrics.report();
  assert.deepEqual(
    report.measurements.map((measurement) => measurement.stage),
    ["task", "review", "remediation", "verification", "remediation", "verification"],
  );
  assert.deepEqual(
    [...new Set(report.measurements.map((measurement) => measurement.taskId))],
    ["LFI-91"],
  );
  assert.deepEqual(
    report.byStage.map((stage) => [stage.stage, stage.calls]),
    [["task", 1], ["review", 1], ["remediation", 2], ["verification", 2]],
  );
  assert.equal(report.totals.calls, 6);
  assert.equal(report.totals.usage.output, 6 * 300);
  assert.equal(report.totals.totalInput, 6 * 1200);
  assert.ok(report.totals.durationMs >= 0);
  for (const measurement of report.measurements) {
    assert.equal(measurement.outcome, "completed");
    assert.equal(measurement.agent, "codex");
  }
});

test("a failed phase is recorded with its failed outcome", async () => {
  const { root, tools } = await prepare(
    "lfi-metrics-failure-",
    `#!/bin/sh
cat > /dev/null
${codexUsageEvent(500, 100)}
${codexCompletionEvent("incomplete", "gave up")}
exit 0
`,
  );
  const metrics = createRunMetrics();
  const attempt = await withTools(tools, () => runAttempt(root, metrics));

  assert.equal(attempt.accepted, false);
  const report = metrics.report();
  assert.deepEqual(
    report.measurements.map((measurement) => [
      measurement.stage,
      measurement.outcome,
    ]),
    [["task", "incomplete"]],
  );
});

test("validation repair is recorded as its own stage for each attempt", async () => {
  const { root, tools } = await prepare(
    "lfi-metrics-repair-",
    `#!/bin/sh
prompt=$(cat)
${codexUsageEvent(800, 200)}
case "$prompt" in
  *"Validation repair"*)
    printf 'repaired\\n' >> repaired.txt
    ${codexCompletionEvent("completed", "repaired")}
    exit 0
    ;;
esac
printf 'implemented\\n' > implemented.txt
${codexCompletionEvent("completed", "implemented")}
`,
  );
  // Red once, green afterwards: exactly one model repair, then a passing gate.
  await writeFile(
    join(root, "tools", "validate"),
    `#!/bin/sh
if [ -f "${root}/validated-once" ]; then exit 0; fi
touch "${root}/validated-once"
echo "validation failed" >&2
exit 1
`,
  );
  await chmod(join(root, "tools", "validate"), 0o755);
  const metrics = createRunMetrics();
  const attempt = await withTools(tools, () =>
    runAttempt(root, metrics, {
      REVIEW_ENABLED: false,
      VALIDATION_REPAIR_ATTEMPTS: 1,
      VALIDATE_COMMAND: join(root, "tools", "validate"),
    }),
  );

  assert.equal(attempt.accepted, true, attempt.summary);
  const report = metrics.report();
  assert.deepEqual(
    report.measurements.map((measurement) => measurement.stage),
    ["task", "validation-repair"],
  );
  const [task] = report.byTask;
  assert.equal(task?.taskId, "LFI-91");
  assert.equal(task?.calls, 2);
});

test("integration books its combined validation repair against the integration", async () => {
  const { root, tools } = await prepare(
    "lfi-metrics-integration-",
    `#!/bin/sh
cat > /dev/null
${codexUsageEvent(700, 150)}
printf 'repaired\\n' > worker.txt
${codexCompletionEvent("completed", "validation repair")}
`,
  );
  const git = async (...args: string[]) => {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
  };
  await writeFile(join(root, ".gitignore"), ".lfi/*\ntools/\n");
  await git("add", ".");
  await git("commit", "-m", "test: ignore run artefacts");
  const remote = await mkdtemp(join(tmpdir(), "lfi-metrics-integration-origin-"));
  const initialized = await runCommand("git", ["init", "--bare", remote]);
  assert.equal(initialized.exitCode, 0, initialized.stderr);
  await git("remote", "add", "origin", remote);
  await git("push", "-u", "origin", "main");
  await git("switch", "-c", "lfi/lfi-1");
  await writeFile(join(root, "worker.txt"), "worker\n");
  await git("add", "worker.txt");
  await git("commit", "-m", "feat: worker result");
  await git("switch", "main");

  const metrics = createRunMetrics();
  await withTools(tools, () =>
    integrateAttempts({
      cwd: root,
      worktreesRoot: join(root, ".lfi", "worktrees"),
      baseRef: "main",
      baseBranch: "main",
      runId: "metrics-integration",
      log: {
        directory: join(root, ".lfi", "logs"),
        startedAt: new Date().toISOString(),
        iteration: 1,
      },
      attempts: [{
        task: {
          id: "LFI-1",
          number: 1,
          title: "Deliver worker result",
          sourcePath: join(root, "task.md"),
          body: "Deliver the result.",
        },
        accepted: true,
        summary: "implemented",
        worktreePath: root,
        branch: "lfi/lfi-1",
      }],
      config: {
        ...DEFAULT_CONFIG,
        ISOLATION_PROVIDER: "none" as const,
        VALIDATION_RETRY_COUNT: 0,
        VALIDATION_REPAIR_ATTEMPTS: 1,
        // Red in the combined worktree until the repair rewrites the file the
        // task branch added, green on the base revision that lacks it, so
        // exactly one narrow repair runs inside the allowed paths.
        VALIDATE_COMMAND:
          "if test -f worker.txt; then grep -q repaired worker.txt; else true; fi",
      },
      gitDirectory: join(root, ".git"),
      language: "en" as const,
      metrics,
      beforeDelivery: async (integrationPath) => {
        await mkdir(join(integrationPath, ".scratch"), { recursive: true });
        await writeFile(
          join(integrationPath, ".scratch", "[DONE] LFI-1 — task.md"),
          "Type: task\nBlocked by: None\nTier: light\n\nDone.\n",
        );
        for (const args of [
          ["add", ".scratch"],
          ["commit", "-m", "chore(lfi): complete LFI-1"],
        ]) {
          const result = await runCommand("git", args, { cwd: integrationPath });
          assert.equal(result.exitCode, 0, result.stderr);
        }
      },
    }),
  );

  const report = metrics.report();
  assert.deepEqual(
    report.measurements.map((measurement) => [
      measurement.taskId,
      measurement.stage,
      measurement.outcome,
    ]),
    [["integration", "validation-repair", "completed"]],
  );
  assert.equal(report.totals.usage.output, 150);
});
