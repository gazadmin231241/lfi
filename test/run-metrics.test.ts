import assert from "node:assert/strict";
import test from "node:test";

import {
  addUsage,
  createRunMetrics,
  emptyUsage,
  formatDuration,
  formatRunMetrics,
  formatTokenCount,
  summarizeRun,
  totalInputTokens,
  type StageMeasurement,
} from "../src/run-metrics.js";

const measurement = (
  overrides: Partial<StageMeasurement> = {},
): StageMeasurement => ({
  taskId: "LFI-91",
  stage: "task",
  agent: "codex",
  model: "gpt-test",
  usage: { uncachedInput: 60, cacheRead: 1000, cacheWrite: 100, output: 500 },
  durationMs: 60_000,
  outcome: "completed",
  ...overrides,
});

test("addUsage keeps an unknown bucket unknown and sums the known ones", () => {
  assert.deepEqual(
    addUsage(
      { uncachedInput: 60, cacheRead: 1000, cacheWrite: undefined, output: 5 },
      { uncachedInput: 40, cacheRead: undefined, cacheWrite: 7, output: 5 },
    ),
    { uncachedInput: 100, cacheRead: 1000, cacheWrite: 7, output: 10 },
  );
  assert.deepEqual(addUsage(emptyUsage, emptyUsage), emptyUsage);
});

test("totalInputTokens sums every input bucket and stays unknown without one", () => {
  assert.equal(
    totalInputTokens({
      uncachedInput: 60,
      cacheRead: 182_340,
      cacheWrite: 12_010,
      output: 11_786,
    }),
    194_410,
  );
  assert.equal(totalInputTokens({ ...emptyUsage, output: 10 }), undefined);
  assert.equal(totalInputTokens({ ...emptyUsage, cacheRead: 12 }), 12);
});

test("formatTokenCount stays compact and marks an unknown count", () => {
  assert.equal(formatTokenCount(undefined), "?");
  assert.equal(formatTokenCount(0), "0");
  assert.equal(formatTokenCount(812), "812");
  assert.equal(formatTokenCount(1500), "1.5k");
  assert.equal(formatTokenCount(194_410), "194k");
  assert.equal(formatTokenCount(1_240_000), "1.2M");
});

test("formatDuration keeps its units in the run's language", () => {
  assert.equal(formatDuration(45_000, "en"), "45s");
  assert.equal(formatDuration(750_000, "en"), "12m 30s");
  assert.equal(formatDuration(3_723_000, "en"), "1h 02m");
  assert.equal(formatDuration(45_000, "ru"), "45с");
  assert.equal(formatDuration(750_000, "ru"), "12м 30с");
  assert.equal(formatDuration(3_723_000, "ru"), "1ч 02м");
});

test("summarizeRun aggregates by stage, by task and over the whole run", () => {
  const report = summarizeRun([
    measurement(),
    measurement({
      stage: "review",
      usage: { uncachedInput: 10, cacheRead: 500, cacheWrite: undefined, output: 20 },
      durationMs: 30_000,
    }),
    measurement({
      taskId: "LFI-92",
      usage: { uncachedInput: 5, cacheRead: 5, cacheWrite: 5, output: 5 },
      durationMs: 10_000,
      outcome: "failed",
    }),
  ], "run-1");

  assert.equal(report.runId, "run-1");
  assert.deepEqual(report.totals, {
    calls: 3,
    usage: { uncachedInput: 75, cacheRead: 1505, cacheWrite: 105, output: 525 },
    totalInput: 1685,
    durationMs: 100_000,
  });
  assert.deepEqual(report.byStage.map((stage) => stage.stage), ["task", "review"]);
  assert.deepEqual(report.byStage[0], {
    stage: "task",
    calls: 2,
    usage: { uncachedInput: 65, cacheRead: 1005, cacheWrite: 105, output: 505 },
    totalInput: 1175,
    durationMs: 70_000,
  });
  assert.deepEqual(report.byTask.map((task) => task.taskId), ["LFI-91", "LFI-92"]);
  assert.deepEqual(report.byTask[0]?.byStage.map((stage) => stage.stage), [
    "task",
    "review",
  ]);
  assert.equal(report.byTask[1]?.calls, 1);
  assert.equal(report.measurements.length, 3);
});

test("summarizeRun reports an empty run without inventing counts", () => {
  const report = summarizeRun([]);
  assert.deepEqual(report.totals, {
    calls: 0,
    usage: emptyUsage,
    totalInput: undefined,
    durationMs: 0,
  });
  assert.deepEqual(report.byStage, []);
  assert.deepEqual(report.byTask, []);
});

test("summarizeRun keeps a stage total unknown when a provider reported nothing", () => {
  const report = summarizeRun([
    measurement({ usage: emptyUsage }),
    measurement({ usage: emptyUsage, stage: "review" }),
  ]);
  assert.equal(report.totals.totalInput, undefined);
  assert.equal(report.totals.usage.output, undefined);
});

test("createRunMetrics records measurements and reports them", () => {
  const metrics = createRunMetrics("run-2");
  metrics.record(measurement());
  metrics.record(measurement({ stage: "merge", durationMs: 1000 }));
  const report = metrics.report();
  assert.equal(report.runId, "run-2");
  assert.equal(report.totals.calls, 2);
  assert.deepEqual(report.byStage.map((stage) => stage.stage), ["task", "merge"]);
});

test("createRunMetrics report is a snapshot that later records do not mutate", () => {
  const metrics = createRunMetrics();
  metrics.record(measurement());
  const report = metrics.report();
  metrics.record(measurement());
  assert.equal(report.totals.calls, 1);
  assert.equal(metrics.report().totals.calls, 2);
});

const report = summarizeRun([
  measurement({
    usage: { uncachedInput: 60, cacheRead: 182_340, cacheWrite: 12_010, output: 11_786 },
    durationMs: 540_000,
  }),
  measurement({
    stage: "review",
    usage: { uncachedInput: 40, cacheRead: 11_660, cacheWrite: 0, output: 1214 },
    durationMs: 210_000,
  }),
]);

test("formatRunMetrics writes an English summary of the run", () => {
  const lines = formatRunMetrics(report, "en");
  assert.deepEqual(lines, [
    "Usage: 2 calls, 206k in (194k cache read, 12k cache write), 13k out, 12m 30s",
    "  Stages:",
    "    task: 1 call, 194k in, 11.8k out, 9m 00s",
    "    review: 1 call, 11.7k in, 1.2k out, 3m 30s",
    "  Tasks:",
    "    LFI-91: 2 calls, 206k in, 13k out, 12m 30s",
  ]);
});

test("formatRunMetrics writes a Russian summary of the run", () => {
  const lines = formatRunMetrics(report, "ru");
  assert.deepEqual(lines, [
    "Расход: 2 вызова, 206k вход (194k из кэша, 12k в кэш), 13k выход, 12м 30с",
    "  Стадии:",
    "    task: 1 вызов, 194k вход, 11.8k выход, 9м 00с",
    "    review: 1 вызов, 11.7k вход, 1.2k выход, 3м 30с",
    "  Задачи:",
    "    LFI-91: 2 вызова, 206k вход, 13k выход, 12м 30с",
  ]);
});

test("formatRunMetrics agrees the Russian call noun with its count", () => {
  const callLine = (calls: number): string => {
    const lines = formatRunMetrics(
      summarizeRun(Array.from({ length: calls }, () => measurement())),
      "ru",
    );
    return lines[0] ?? "";
  };
  assert.match(callLine(1), /1 вызов,/u);
  assert.match(callLine(2), /2 вызова,/u);
  assert.match(callLine(5), /5 вызовов,/u);
  assert.match(callLine(11), /11 вызовов,/u);
  assert.match(callLine(21), /21 вызов,/u);
});

test("formatRunMetrics prints an unknown count rather than a zero", () => {
  const lines = formatRunMetrics(
    summarizeRun([measurement({ usage: emptyUsage, durationMs: 5000 })]),
    "en",
  );
  assert.equal(lines[0], "Usage: 1 call, ? in, ? out, 5s");
});

test("formatRunMetrics summarizes an empty run in one line", () => {
  assert.deepEqual(formatRunMetrics(summarizeRun([]), "en"), [
    "Usage: no agent calls recorded.",
  ]);
  assert.deepEqual(formatRunMetrics(summarizeRun([]), "ru"), [
    "Расход: вызовов агента не было.",
  ]);
});

test("the report serializes to JSON without losing its aggregates", () => {
  const parsed: unknown = JSON.parse(JSON.stringify(report));
  assert.equal(
    (parsed as { totals: { totalInput: number } }).totals.totalInput,
    206_110,
  );
});
