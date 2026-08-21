import assert from "node:assert/strict";
import test from "node:test";

import {
  extractProviderLimitResetHint,
  isProviderLimitError,
} from "../src/agent-provider.js";

test("claude provider recognises a session limit message and extracts the reset hint", () => {
  const message = "You've hit your session limit · resets 3:40pm (Europe/Moscow)";
  assert.equal(isProviderLimitError("claude", message), true);
  assert.equal(
    extractProviderLimitResetHint(message),
    "3:40pm (Europe/Moscow)",
  );
});

test("claude provider recognises a session limit message without a reset hint", () => {
  const message = "You've hit your session limit.";
  assert.equal(isProviderLimitError("claude", message), true);
  assert.equal(extractProviderLimitResetHint(message), undefined);
});

test("claude provider recognises an HTTP 429 as a provider limit", () => {
  assert.equal(
    isProviderLimitError("claude", "Request failed with status code 429"),
    true,
  );
});

test("claude provider does not flag an ordinary error mentioning limit", () => {
  assert.equal(
    isProviderLimitError(
      "claude",
      "Error: recursion limit exceeded while parsing config",
    ),
    false,
  );
});

test("claude provider does not flag a bare 429 in the agent's own summary", () => {
  assert.equal(
    isProviderLimitError("claude", "Гейты зелёные: vitest 429/429"),
    false,
  );
  assert.equal(
    isProviderLimitError("claude", "Исправлено на строке 429"),
    false,
  );
});

test("claude provider does not flag an agent that implemented rate limiting", () => {
  assert.equal(
    isProviderLimitError(
      "claude",
      "Added rate limiting middleware to the API to prevent abuse.",
    ),
    false,
  );
});

test("codex provider recognises its usage-limit wording", () => {
  assert.equal(
    isProviderLimitError(
      "codex",
      "You've hit your usage limit. Upgrade to Plus to continue using Codex",
    ),
    true,
  );
  assert.equal(
    isProviderLimitError("codex", "Usage limit reached. Increase your limit."),
    true,
  );
});

test("codex provider does not flag an ordinary error mentioning limit", () => {
  assert.equal(
    isProviderLimitError("codex", "exceeds complexity limits in config.toml"),
    false,
  );
});

test("codex provider does not flag a bare 429 in the agent's own summary", () => {
  assert.equal(
    isProviderLimitError("codex", "93/93 tests passing; see line 429 for the fix"),
    false,
  );
});

test("pi provider recognises rate-limit and 429 wording", () => {
  assert.equal(
    isProviderLimitError("pi", "Hugging Face rate limit reached; retry in 30s"),
    true,
  );
  assert.equal(
    isProviderLimitError("pi", "429 Too Many Requests"),
    true,
  );
});

test("pi provider does not flag an ordinary error mentioning limit", () => {
  assert.equal(
    isProviderLimitError("pi", "context window limit noted in model catalog"),
    false,
  );
});

test("pi provider does not flag rate-limited used as an unrelated adjective", () => {
  assert.equal(
    isProviderLimitError("pi", "we hit the rate limited path in the cache"),
    false,
  );
});

test("pi provider does not flag a bare 429 in the agent's own summary", () => {
  assert.equal(
    isProviderLimitError("pi", "renamed the constant on line 429"),
    false,
  );
});

test("dsh provider recognises its RATE_LIMIT and QUOTA error codes", () => {
  assert.equal(
    isProviderLimitError("dsh", "turn ended: error RATE_LIMIT: too many requests"),
    true,
  );
  assert.equal(
    isProviderLimitError("dsh", "turn ended: error QUOTA: Insufficient balance"),
    true,
  );
});

test("dsh provider does not flag an unrelated error code", () => {
  assert.equal(
    isProviderLimitError("dsh", "turn ended: error CONTEXT_WINDOW_EXCEEDED: too long"),
    false,
  );
});

test("dsh provider does not flag a QUOTA mention in the agent's own code changes", () => {
  assert.equal(
    isProviderLimitError(
      "dsh",
      "Renamed the QUOTA env var to MAX_QUOTA in config.ts and updated the tests.",
    ),
    false,
  );
});

test("extractProviderLimitResetHint returns undefined when there is no reset text", () => {
  assert.equal(
    extractProviderLimitResetHint("429 Too Many Requests"),
    undefined,
  );
});

test("extractProviderLimitResetHint trims the captured hint", () => {
  assert.equal(
    extractProviderLimitResetHint("rate limit reached; resets  in 20 minutes  "),
    "in 20 minutes",
  );
});
