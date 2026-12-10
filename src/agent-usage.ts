import type { AgentProvider } from "./agent-provider.js";
import { jsonRecord, numberField, stringField } from "./json-fields.js";
import { addUsage, totalInputTokens, type TokenUsage } from "./run-metrics.js";

/**
 * How a provider's usage events add up over one invocation.
 * - `sum`: each event reports one model call, so the calls accumulate.
 * - `last`: each event restates the session total, so only the newest counts.
 */
export type UsageAccrual = "sum" | "last";

interface UsageReader {
  /** The label the log line carries, kept per provider so its events stay greppable. */
  label: string;
  accrual: UsageAccrual;
  read: (
    event: Record<string, unknown>,
    type: string | undefined,
  ) => TokenUsage | undefined;
}

const buckets = (
  record: Record<string, unknown>,
  fields: {
    uncachedInput: string;
    cacheRead: string;
    cacheWrite: string;
    output: string;
  },
): TokenUsage => ({
  uncachedInput: numberField(record, fields.uncachedInput),
  cacheRead: numberField(record, fields.cacheRead),
  cacheWrite: numberField(record, fields.cacheWrite),
  output: numberField(record, fields.output),
});

const usageReaderByAgent: Record<AgentProvider, UsageReader> = {
  agy: {
    label: "result",
    accrual: "last",
    read: (event, type) => {
      if (type !== "result") return undefined;
      const reported = jsonRecord(jsonRecord(event.result)?.usage);
      if (!reported) return undefined;
      const input = numberField(reported, "input_tokens");
      const cacheRead = numberField(reported, "cache_read_tokens");
      return {
        uncachedInput: input === undefined ? undefined : Math.max(0, input - (cacheRead ?? 0)),
        cacheRead,
        cacheWrite: undefined,
        output: numberField(reported, "output_tokens"),
      };
    },
  },
  // Claude Code emits one `result` event per invocation carrying the session's
  // cumulative totals, so a second one would restate them, not add to them.
  // Its `input_tokens` already excludes both cache buckets.
  claude: {
    label: "result",
    accrual: "last",
    read: (event, type) => {
      if (type !== "result") return undefined;
      const reported = jsonRecord(event.usage);
      return reported
        ? buckets(reported, {
            uncachedInput: "input_tokens",
            cacheRead: "cache_read_input_tokens",
            cacheWrite: "cache_creation_input_tokens",
            output: "output_tokens",
          })
        : undefined;
    },
  },
  // One `turn.completed` per turn, and a turn's usage is its own, so turns add
  // up. Codex counts the whole prompt in `input_tokens` with the cache buckets
  // as subsets of it; LFI keeps its buckets disjoint and subtracts them out.
  codex: {
    label: "turn.completed",
    accrual: "sum",
    read: (event, type) => {
      if (type !== "turn.completed") return undefined;
      const reported = jsonRecord(event.usage);
      if (!reported) return undefined;
      const prompt = numberField(reported, "input_tokens");
      const cacheRead = numberField(reported, "cached_input_tokens");
      const cacheWrite = numberField(reported, "cache_write_input_tokens");
      return {
        uncachedInput: prompt === undefined
          ? undefined
          : Math.max(0, prompt - (cacheRead ?? 0) - (cacheWrite ?? 0)),
        cacheRead,
        cacheWrite,
        output: numberField(reported, "output_tokens"),
      };
    },
  },
  // The harness reports usage per assistant message, one per model call, and
  // its buckets are already disjoint. Messages within a turn add up.
  dsh: {
    label: "usage",
    accrual: "sum",
    read: (event, type) => {
      if (type !== "assistant/message") return undefined;
      const reported = jsonRecord(jsonRecord(event.data)?.usage);
      return reported
        ? buckets(reported, {
            uncachedInput: "inputTokens",
            cacheRead: "cacheReadTokens",
            cacheWrite: "cacheWriteTokens",
            output: "outputTokens",
          })
        : undefined;
    },
  },
  // pi hangs usage off the assistant message it belongs to, with disjoint
  // buckets. `message_update` also carries a cumulative snapshot, but LFI reads
  // only the authoritative `message_end`, so the messages add up.
  pi: {
    label: "usage",
    accrual: "sum",
    read: (event, type) => {
      if (type !== "message_end") return undefined;
      const message = jsonRecord(event.message);
      if (!message || stringField(message, "role") !== "assistant") return undefined;
      const reported = jsonRecord(message.usage);
      return reported
        ? buckets(reported, {
            uncachedInput: "input",
            cacheRead: "cacheRead",
            cacheWrite: "cacheWrite",
            output: "output",
          })
        : undefined;
    },
  },
};

/** The usage one parsed event reports, or `undefined` when it reports none. */
export const readEventUsage = (
  agent: AgentProvider,
  event: Record<string, unknown>,
  type: string | undefined,
): TokenUsage | undefined => usageReaderByAgent[agent].read(event, type);

/**
 * A technical log line. Its field names stay English so a run's logs stay
 * greppable regardless of the language the run is reported in.
 */
export const formatUsageLine = (
  label: string,
  usage: TokenUsage,
  durationMs?: number,
): string =>
  [
    label,
    `input=${usage.uncachedInput ?? "?"}`,
    `output=${usage.output ?? "?"}`,
    `cache_read=${usage.cacheRead ?? "?"}`,
    `cache_write=${usage.cacheWrite ?? "?"}`,
    `total_in=${totalInputTokens(usage) ?? "?"}`,
    ...(durationMs === undefined ? [] : [`duration=${Math.round(durationMs / 1000)}s`]),
  ].join(" ");

/** The label a provider's per-event usage line carries. */
export const usageLabel = (agent: AgentProvider): string =>
  usageReaderByAgent[agent].label;

export interface UsageAccumulator {
  /** Fold in one event's usage, following the provider's accrual rule. */
  add: (usage: TokenUsage) => void;
  total: () => TokenUsage;
}

export const createUsageAccumulator = (
  agent: AgentProvider,
): UsageAccumulator => {
  const { accrual } = usageReaderByAgent[agent];
  let total: TokenUsage | undefined;
  return {
    add: (usage) => {
      total = accrual === "last" || !total ? usage : addUsage(total, usage);
    },
    total: () => total ?? {
      uncachedInput: undefined,
      cacheRead: undefined,
      cacheWrite: undefined,
      output: undefined,
    },
  };
};
