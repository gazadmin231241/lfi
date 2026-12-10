import type { AgentProvider } from "./agent-provider.js";

/**
 * A CLI reporting that its provider ran out of session/usage allowance for
 * this run, distinct from an ordinary failed stage. Deciding whether to wait
 * out the reset or stop the run is the caller's call (see run-workflow.ts);
 * this module only recognises the fact reliably and, where the provider says
 * when it resets, carries that text along verbatim. Regexes stay narrow
 * enough that the word "limit" in an unrelated error (a recursion limit, a
 * config value named "*_limit", a context-window limit) does not trip them.
 */
// `combinedOutput` (the string these regexes run against) is not just
// provider error text: it also carries the agent's own prose, including its
// final summary. That prose regularly contains bare numbers that happen to
// equal 429 (a test count like "93/93", a line number) and, for an agent
// asked to work on throttling, the words "rate limit" themselves ("added
// rate limiting middleware"). Every alternative below therefore requires a
// second, unrelated signal alongside the number or the phrase — a
// status/error word next to "429", or "reached"/"exceeded" right after "rate
// limit(ed)" — the same discipline unavailableModelErrorByAgent uses to stay
// off ordinary prose.
const httpTooManyRequests =
  /(?:\b(?:https?|status(?:\s*code)?|error)\b[^\n]{0,15}\b429\b|\b429\b[^\n]{0,15}\b(?:error|too many requests)\b)/
    .source;
const rateLimitHit = /rate[- ]?limit(?:ed)?\s*(?:reached|exceeded)\b/.source;
const tooManyRequests = /\btoo many requests\b/.source;

const providerLimitErrorByAgent: Record<AgentProvider, RegExp> = {
  agy: new RegExp(
    `(?:quota exceeded|${rateLimitHit}|${tooManyRequests}|${httpTooManyRequests})`,
    "iu",
  ),
  claude: new RegExp(
    `(?:you.?ve hit your (?:\\w+[\\s-]+)*(?:usage|session|rate)?\\s*limit|claude\\.ai usage limit|${rateLimitHit}|${tooManyRequests}|${httpTooManyRequests})`,
    "iu",
  ),
  codex: new RegExp(
    `(?:you.?ve hit your (?:\\w+[\\s-]+)*usage limit|usage limit reached|${rateLimitHit}|${tooManyRequests}|${httpTooManyRequests})`,
    "iu",
  ),
  pi: new RegExp(
    `(?:${rateLimitHit}|${tooManyRequests}|${httpTooManyRequests})`,
    "iu",
  ),
  // The harness surfaces provider refusals as `error <CODE>: <message>`; both
  // codes name an exhausted allowance (RATE_LIMIT is transient, QUOTA is a
  // terminal balance/quota exhaustion), unlike neighbouring codes such as
  // CONTEXT_WINDOW_EXCEEDED. Anchoring to `error <CODE>:` (rather than the
  // bare code word) keeps a source-code mention of a QUOTA constant or
  // variable, plausible in a task about quotas, from tripping this.
  dsh: new RegExp(
    `(?:\\berror\\s+(?:RATE_LIMIT|QUOTA)\\b\\s*:|insufficient balance|quota exceeded|${tooManyRequests})`,
    "iu",
  ),
};

export const isProviderLimitError = (
  agent: AgentProvider,
  message: string,
): boolean => providerLimitErrorByAgent[agent].test(message);

// Providers phrase the reset time however they like ("resets 3:40pm (Europe/
// Moscow)", "resets in 20 minutes", "resets at 2026-08-22T00:00:00Z"). LFI
// only relays that text to the user, never parses it into a date: the format
// depends on the provider and the user's own locale.
const providerLimitResetPattern = /resets?\s*(?:at\s*)?:?\s*([^\n\r]+)/iu;

export const extractProviderLimitResetHint = (
  message: string,
): string | undefined => {
  const match = providerLimitResetPattern.exec(message);
  if (!match) return undefined;
  const hint = match[1]?.trim();
  return hint ? hint : undefined;
};
