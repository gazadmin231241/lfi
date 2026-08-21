import { localize, pluralizeRu, type Language } from "./i18n.js";

/**
 * Token accounting for one or more model calls.
 *
 * The buckets are DISJOINT, so the input the model actually read is
 * `uncachedInput + cacheRead + cacheWrite` — see {@link totalInputTokens}.
 * Providers report the split differently (some fold cache hits into a single
 * prompt count); the agent layer normalizes them onto this shape before a
 * measurement reaches here.
 *
 * A bucket is `undefined` when the provider did not report it. That is not the
 * same as zero: an unknown count must stay visibly unknown rather than quietly
 * lower a total.
 */
export interface TokenUsage {
  /** Input billed at full rate: neither read from nor written to the cache. */
  uncachedInput?: number | undefined;
  cacheRead?: number | undefined;
  cacheWrite?: number | undefined;
  output?: number | undefined;
}

export const emptyUsage: TokenUsage = {
  uncachedInput: undefined,
  cacheRead: undefined,
  cacheWrite: undefined,
  output: undefined,
};

const addCounts = (
  left: number | undefined,
  right: number | undefined,
): number | undefined => {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return left + right;
};

export const addUsage = (left: TokenUsage, right: TokenUsage): TokenUsage => ({
  uncachedInput: addCounts(left.uncachedInput, right.uncachedInput),
  cacheRead: addCounts(left.cacheRead, right.cacheRead),
  cacheWrite: addCounts(left.cacheWrite, right.cacheWrite),
  output: addCounts(left.output, right.output),
});

/**
 * Every token the model read for these calls. Unknown only when no input bucket
 * was reported at all; a reported bucket next to an unreported one still gives
 * a floor worth printing.
 */
export const totalInputTokens = (usage: TokenUsage): number | undefined => {
  const buckets = [usage.uncachedInput, usage.cacheRead, usage.cacheWrite];
  if (buckets.every((bucket) => bucket === undefined)) return undefined;
  return buckets.reduce<number>((total, bucket) => total + (bucket ?? 0), 0);
};

const scaled = (value: number, unit: string): string => {
  const rounded = value >= 100
    ? Math.round(value)
    : Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}${unit}`;
};

/**
 * Token counts run to six digits, and a run summary holds a dozen of them, so
 * they are printed at the precision a reader compares them at: `194k`, `11.8k`.
 */
export const formatTokenCount = (value: number | undefined): string => {
  if (value === undefined) return "?";
  if (Math.abs(value) < 1000) return String(value);
  if (Math.abs(value) < 1_000_000) return scaled(value / 1000, "k");
  return scaled(value / 1_000_000, "M");
};

const pad = (value: number): string => String(value).padStart(2, "0");

export const formatDuration = (
  durationMs: number,
  language: Language,
): string => {
  const seconds = Math.max(0, Math.round(durationMs / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours > 0) {
    return `${hours}${localize(language, "h", "ч")} ${pad(minutes)}${localize(language, "m", "м")}`;
  }
  if (minutes > 0) {
    return `${minutes}${localize(language, "m", "м")} ${pad(seconds % 60)}${localize(language, "s", "с")}`;
  }
  return `${seconds}${localize(language, "s", "с")}`;
};

/**
 * The stages a run spends agent time in. Open by design: a pipeline may add a
 * stage without this module having to learn about it first, and an unknown name
 * still aggregates and prints.
 */
export const runStages = [
  "task",
  "review",
  "remediation",
  "verification",
  "validation-repair",
  "merge",
  "integration",
] as const;

export type RunStage = (typeof runStages)[number];

/** A known stage, or any other name a pipeline chooses to record. */
export type StageLabel = RunStage | (string & {});

export type MeasurementOutcome = "completed" | "incomplete" | "failed";

/** One agent invocation, as the pipeline observed it. */
export interface StageMeasurement {
  taskId: string;
  stage: StageLabel;
  agent: string;
  model: string;
  usage: TokenUsage;
  durationMs: number;
  outcome: MeasurementOutcome;
}

export interface UsageTotals {
  calls: number;
  usage: TokenUsage;
  /** Cached form of {@link totalInputTokens}, so a serialized report carries it. */
  totalInput: number | undefined;
  durationMs: number;
}

export interface StageTotals extends UsageTotals {
  stage: StageLabel;
}

export interface TaskTotals extends UsageTotals {
  taskId: string;
  byStage: readonly StageTotals[];
}

/** The serializable shape written to `.lfi/state/history/<runId>.json`. */
export interface RunMetricsReport {
  runId?: string | undefined;
  totals: UsageTotals;
  byStage: readonly StageTotals[];
  byTask: readonly TaskTotals[];
  measurements: readonly StageMeasurement[];
}

const accumulate = (
  totals: UsageTotals,
  measurement: StageMeasurement,
): UsageTotals => {
  const usage = addUsage(totals.usage, measurement.usage);
  return {
    calls: totals.calls + 1,
    usage,
    totalInput: totalInputTokens(usage),
    durationMs: totals.durationMs + measurement.durationMs,
  };
};

const zeroTotals = (): UsageTotals => ({
  calls: 0,
  usage: emptyUsage,
  totalInput: undefined,
  durationMs: 0,
});

// Insertion-ordered so a summary reads in the order the run happened rather
// than in an order the reader has to reconstruct.
const groupBy = <Key extends string>(
  measurements: readonly StageMeasurement[],
  key: (measurement: StageMeasurement) => Key,
): ReadonlyMap<Key, readonly StageMeasurement[]> => {
  const groups = new Map<Key, StageMeasurement[]>();
  for (const measurement of measurements) {
    const group = groups.get(key(measurement));
    if (group) group.push(measurement);
    else groups.set(key(measurement), [measurement]);
  }
  return groups;
};

const totalsOf = (measurements: readonly StageMeasurement[]): UsageTotals =>
  measurements.reduce(accumulate, zeroTotals());

const stageTotals = (
  measurements: readonly StageMeasurement[],
): readonly StageTotals[] =>
  Array.from(
    groupBy(measurements, (measurement) => measurement.stage),
    ([stage, group]) => ({ stage, ...totalsOf(group) }),
  );

export const summarizeRun = (
  measurements: readonly StageMeasurement[],
  runId?: string,
): RunMetricsReport => ({
  ...(runId === undefined ? {} : { runId }),
  totals: totalsOf(measurements),
  byStage: stageTotals(measurements),
  byTask: Array.from(
    groupBy(measurements, (measurement) => measurement.taskId),
    ([taskId, group]) => ({
      taskId,
      ...totalsOf(group),
      byStage: stageTotals(group),
    }),
  ),
  measurements: [...measurements],
});

export interface RunMetrics {
  record(measurement: StageMeasurement): void;
  /** A snapshot: later records do not change a report already handed out. */
  report(): RunMetricsReport;
}

export const createRunMetrics = (runId?: string): RunMetrics => {
  const measurements: StageMeasurement[] = [];
  return {
    record: (measurement) => {
      measurements.push(measurement);
    },
    report: () => summarizeRun([...measurements], runId),
  };
};

/**
 * The part of an agent invocation a measurement is made of. Structural on
 * purpose: this module stays independent of the agent layer that produces it.
 */
export interface MeasuredAgentRun {
  usage: TokenUsage;
  durationMs: number;
  exitCode: number;
  status: "completed" | "incomplete" | undefined;
}

/**
 * A non-zero exit is a failure regardless of what the agent claimed, and an
 * agent that exits cleanly without claiming completion is incomplete.
 */
export const measuredOutcome = (
  result: MeasuredAgentRun,
): MeasurementOutcome =>
  result.exitCode !== 0
    ? "failed"
    : result.status === "completed"
      ? "completed"
      : "incomplete";

/**
 * Records one agent invocation. A `undefined` collector is a run that is not
 * measuring — every call site stays a single unconditional statement.
 */
export const recordAgentRun = (
  metrics: RunMetrics | undefined,
  entry: {
    taskId: string;
    stage: StageLabel;
    agent: string;
    model: string;
    result: MeasuredAgentRun;
  },
): void => {
  metrics?.record({
    taskId: entry.taskId,
    stage: entry.stage,
    agent: entry.agent,
    model: entry.model,
    usage: entry.result.usage,
    durationMs: entry.result.durationMs,
    outcome: measuredOutcome(entry.result),
  });
};

// Russian agrees the noun with its count, so a single "вызовов" would read as
// broken grammar for most of the counts a run produces.
const callCount = (count: number, language: Language): string =>
  `${count} ${localize(
    language,
    count === 1 ? "call" : "calls",
    pluralizeRu(count, "вызов", "вызова", "вызовов"),
  )}`;

const totalsLine = (
  totals: UsageTotals,
  language: Language,
  cacheDetail: boolean,
): string => {
  // A breakdown of two unknowns says nothing the `?` before it did not.
  const cacheKnown = totals.usage.cacheRead !== undefined
    || totals.usage.cacheWrite !== undefined;
  const cache = cacheDetail && cacheKnown
    ? ` (${formatTokenCount(totals.usage.cacheRead)} ${localize(language, "cache read", "из кэша")}, ${formatTokenCount(totals.usage.cacheWrite)} ${localize(language, "cache write", "в кэш")})`
    : "";
  return [
    callCount(totals.calls, language),
    `${formatTokenCount(totals.totalInput)} ${localize(language, "in", "вход")}${cache}`,
    `${formatTokenCount(totals.usage.output)} ${localize(language, "out", "выход")}`,
    formatDuration(totals.durationMs, language),
  ].join(", ");
};

/**
 * The run's usage as terminal lines. Returns lines rather than printing them:
 * this module stays free of I/O so the caller decides where they go.
 */
export const formatRunMetrics = (
  report: RunMetricsReport,
  language: Language,
): readonly string[] => {
  const heading = localize(language, "Usage", "Расход");
  if (report.totals.calls === 0) {
    return [
      `${heading}: ${localize(language, "no agent calls recorded.", "вызовов агента не было.")}`,
    ];
  }
  return [
    `${heading}: ${totalsLine(report.totals, language, true)}`,
    `  ${localize(language, "Stages", "Стадии")}:`,
    ...report.byStage.map(
      (stage) => `    ${stage.stage}: ${totalsLine(stage, language, false)}`,
    ),
    `  ${localize(language, "Tasks", "Задачи")}:`,
    ...report.byTask.map(
      (task) => `    ${task.taskId}: ${totalsLine(task, language, false)}`,
    ),
  ];
};
