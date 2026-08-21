import type { AgentRunResult } from "./agent-provider.js";
import type { AgentModel } from "./config.js";

/**
 * The flags an attempt carries over from the agent runs it made: facts about
 * the invocation itself (an unusable model selection, an exhausted provider
 * allowance) rather than about the work produced. Each one maps an
 * `AgentRunResult` to the matching subset of `Attempt` fields, so a call site
 * spreads the result into the attempt it returns.
 */

/**
 * The part of an attempt result that records a selection this run cannot use.
 * A non-zero exit whose output names the model or the reasoning level as the
 * reason is a configuration error, so LFI reports it and stops using the pair
 * rather than retrying it or quietly asking for an adjacent level instead.
 */
export const unusableSelection = (
  result: AgentRunResult,
  target: AgentModel,
): { unavailableModel?: AgentModel; unsupportedReasoning?: true } =>
  result.exitCode !== 0 &&
  target.model &&
  (result.unavailableModel || result.unsupportedReasoning)
    ? {
        unavailableModel: target,
        ...(result.unsupportedReasoning ? { unsupportedReasoning: true as const } : {}),
      }
    : {};

/** The limit fields an attempt carries once some phase hit a provider limit. */
export interface ProviderLimitOutcome {
  providerLimitReached?: true;
  providerLimitResetHint?: string;
}

export interface ProviderLimitTracker {
  observe: (result: AgentRunResult) => void;
  readonly outcome: ProviderLimitOutcome;
}

/**
 * Remembers the first agent call of an attempt that both failed and named an
 * exhausted provider allowance as the reason, together with that call's own
 * reset hint. Every phase of one attempt reports into the same tracker, so
 * the attempt is marked whether the limit was hit while implementing,
 * reviewing, remediating, or verifying. A failed phase ends the attempt, so
 * no later phase of it is attempted on an allowance that is already out.
 *
 * The failure is required, not incidental: `providerLimitReached` is matched
 * against the agent's own prose as well as its errors, and an agent that
 * completed a task about throttling may well have written "rate limit
 * reached" itself. Only a run that ended on it is evidence of it.
 *
 * Waiting out the reset or stopping the run is the run's decision (see
 * run-workflow.ts); the attempt only carries the fact and the provider's own
 * reset text.
 */
export const createProviderLimitTracker = (): ProviderLimitTracker => {
  let outcome: ProviderLimitOutcome = {};
  const failed = (result: AgentRunResult): boolean =>
    result.exitCode !== 0 || result.status !== "completed";
  return {
    observe: (result) => {
      if (!result.providerLimitReached || !failed(result)) return;
      if (outcome.providerLimitReached) return;
      outcome = {
        providerLimitReached: true,
        ...(result.providerLimitResetHint
          ? { providerLimitResetHint: result.providerLimitResetHint }
          : {}),
      };
    },
    get outcome() {
      return outcome;
    },
  };
};
