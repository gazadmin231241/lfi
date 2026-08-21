import assert from "node:assert/strict";
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_CONFIG, serializeEnvConfig } from "../src/config.js";
import { serializeTrackerDocument } from "../src/local-tracker.js";
import { listLogRuns } from "../src/log-view.js";
import { runCommand } from "../src/process.js";
import { printRunSummary } from "../src/run-display.js";
import { summarizeRun, type StageMeasurement } from "../src/run-metrics.js";
import { runLfi } from "../src/runner.js";
import {
  codexCompletionEvent,
  completeReviewWithNoFindings,
} from "./helpers/agent-events.js";
import { useFixtureSkillRoot } from "./support.js";

// Prompt rendering inlines skill bodies, so stock templates need a skill root
// that does not depend on what this machine has installed.
useFixtureSkillRoot();

const measurement = (
  overrides: Partial<StageMeasurement> = {},
): StageMeasurement => ({
  taskId: "LFI-1",
  stage: "task",
  agent: "codex",
  model: "gpt-test",
  usage: { uncachedInput: 60, cacheRead: 1000, cacheWrite: 100, output: 500 },
  durationMs: 60_000,
  outcome: "completed",
  ...overrides,
});

const captureSummary = async (
  language: "en" | "ru",
  report?: ReturnType<typeof summarizeRun>,
): Promise<string> => {
  const messages: string[] = [];
  const logs = await mkdtemp(join(tmpdir(), "lfi-metrics-summary-"));
  await printRunSummary(
    {
      log: (message) => messages.push(message),
      error: (message) => messages.push(message),
      flush: async () => undefined,
    },
    language,
    ["LFI-1"],
    [],
    logs,
    new Set(),
    report,
  );
  return messages.join("\n");
};

test("the run summary reports usage per stage and task in English", async () => {
  const summary = await captureSummary(
    "en",
    summarizeRun([
      measurement(),
      measurement({ stage: "review", durationMs: 30_000 }),
    ]),
  );

  assert.match(summary, /Usage: 2 calls, /u);
  assert.match(summary, /Stages:/u);
  assert.match(summary, /task: 1 call, /u);
  assert.match(summary, /review: 1 call, /u);
  assert.match(summary, /Tasks:/u);
  assert.match(summary, /LFI-1: 2 calls, /u);
});

test("the run summary reports usage per stage and task in Russian", async () => {
  const summary = await captureSummary(
    "ru",
    summarizeRun([
      measurement(),
      measurement({ stage: "review", durationMs: 30_000 }),
    ]),
  );

  assert.match(summary, /Расход: 2 вызова, /u);
  assert.match(summary, /Стадии:/u);
  assert.match(summary, /Задачи:/u);
});

test("the run summary omits the usage block when no agent ran", async () => {
  assert.doesNotMatch(await captureSummary("en"), /Usage/u);
  assert.doesNotMatch(
    await captureSummary("en", summarizeRun([])),
    /Usage/u,
  );
  assert.doesNotMatch(await captureSummary("ru", summarizeRun([])), /Расход/u);
});

test("history entries without metrics stay readable next to entries with them", async () => {
  const lfiRoot = await mkdtemp(join(tmpdir(), "lfi-metrics-history-"));
  const historyRoot = join(lfiRoot, "state", "history");
  await mkdir(historyRoot, { recursive: true });
  await writeFile(
    join(historyRoot, "2026-08-20T10-00-00.000Z.json"),
    `${JSON.stringify({
      runId: "2026-08-20T10-00-00.000Z",
      startedAt: "2026-08-20T10:00:00.000Z",
      iterations: 1,
      completed: ["LFI-7"],
      unresolved: [],
      finishedAt: "2026-08-20T10:30:00.000Z",
    })}\n`,
  );
  await writeFile(
    join(historyRoot, "2026-08-21T10-00-00.000Z.json"),
    `${JSON.stringify({
      runId: "2026-08-21T10-00-00.000Z",
      startedAt: "2026-08-21T10:00:00.000Z",
      iterations: 2,
      completed: ["LFI-8"],
      unresolved: [{ id: "LFI-9", reason: "worker failed" }],
      finishedAt: "2026-08-21T10:30:00.000Z",
      metrics: summarizeRun([measurement()], "2026-08-21T10-00-00.000Z"),
    })}\n`,
  );

  const runs = await listLogRuns(lfiRoot);
  assert.deepEqual(runs.map((run) => run.startedAt), [
    "2026-08-21T10:00:00.000Z",
    "2026-08-20T10:00:00.000Z",
  ]);
  assert.deepEqual(runs.map((run) => run.status), ["failed", "completed"]);
  assert.deepEqual(runs.map((run) => run.tasks), [
    ["LFI-8", "LFI-9"],
    ["LFI-7"],
  ]);
});

test("a run writes its metrics into the run history", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-metrics-run-"));
  const lfiRoot = join(root, ".lfi");
  const tasksRoot = join(root, ".scratch");
  const tools = join(root, "tools");
  await mkdir(tasksRoot, { recursive: true });
  await mkdir(lfiRoot, { recursive: true });
  await mkdir(tools, { recursive: true });
  await writeFile(join(root, ".gitignore"), ".lfi/*\n");
  await writeFile(
    join(lfiRoot, "config.env"),
    serializeEnvConfig({
      ...DEFAULT_CONFIG,
      ISOLATION_PROVIDER: "none",
      MAX_PARALLEL: 1,
      MAX_STAGES: 1,
      VALIDATE_COMMAND: "true",
      DEFAULT_MODEL: "codex:worker-model",
    }),
  );
  const taskPath = join(tasksRoot, "[READY] LFI-1 — measured.md");
  await writeFile(
    taskPath,
    serializeTrackerDocument({
      id: "LFI-1",
      number: 1,
      type: "task",
      title: "Measured task",
      status: "ready",
      blockedBy: [],
      body: "Implement LFI-1.\n",
      path: taskPath,
    }),
  );
  await writeFile(
    join(tools, "codex"),
    `#!/bin/sh
${completeReviewWithNoFindings(codexCompletionEvent("completed", "reviewed"))}
printf '%s\\n' '${JSON.stringify({
      type: "turn.completed",
      usage: {
        input_tokens: 2000,
        cached_input_tokens: 500,
        cache_write_input_tokens: 0,
        output_tokens: 400,
      },
    })}'
printf 'implemented\\n' > implemented.txt
git add --all
git commit -m 'agent: implement measured task'
${codexCompletionEvent("completed", "implemented")}
`,
  );
  await chmod(join(tools, "codex"), 0o755);
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.name", "LFI Test"],
    ["config", "user.email", "lfi@example.test"],
    ["add", "."],
    ["commit", "-m", "test: initialize measured repository"],
  ]) {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
  }
  const remote = await mkdtemp(join(tmpdir(), "lfi-metrics-origin-"));
  const initialized = await runCommand("git", ["init", "--bare", remote]);
  assert.equal(initialized.exitCode, 0, initialized.stderr);
  for (const args of [
    ["remote", "add", "origin", remote],
    ["push", "-u", "origin", "main"],
  ]) {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
  }

  const originalPath = process.env.PATH;
  process.env.PATH = `${tools}:${originalPath ?? ""}`;
  try {
    assert.equal(await runLfi(root, "en"), 0);
  } finally {
    process.env.PATH = originalPath;
  }

  const lastRun: unknown = JSON.parse(
    await readFile(join(lfiRoot, "state", "last-run.json"), "utf8"),
  );
  const metrics = (lastRun as { metrics?: ReturnType<typeof summarizeRun> })
    .metrics;
  assert.ok(metrics, "the run summary must carry its metrics");
  assert.equal(metrics.runId, (lastRun as { runId: string }).runId);
  assert.ok(metrics.totals.calls >= 2, JSON.stringify(metrics.byStage));
  assert.deepEqual(
    metrics.byStage.map((stage) => stage.stage).sort(),
    ["review", "task"],
  );
  assert.deepEqual(metrics.byTask.map((task) => task.taskId), ["LFI-1"]);
  assert.ok((metrics.totals.usage.output ?? 0) > 0);
  const history: unknown = JSON.parse(
    await readFile(
      join(lfiRoot, "state", "history", `${(lastRun as { runId: string }).runId}.json`),
      "utf8",
    ),
  );
  assert.deepEqual(
    (history as { metrics?: unknown }).metrics,
    metrics,
  );
});
