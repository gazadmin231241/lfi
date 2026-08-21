import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_CONFIG,
  isLightTierReview,
  parseEnvConfig,
  reviewDepthForTier,
  serializeEnvConfig,
  validateConfig,
} from "../src/config.js";
import { lightTierReviewNotice, printLightTierReviewNotice } from "../src/run-display.js";

test("the light tier review depth defaults to the full cycle", () => {
  assert.equal(DEFAULT_CONFIG.LIGHT_TIER_REVIEW, "full");
  assert.equal(parseEnvConfig("").LIGHT_TIER_REVIEW, "full");
});

test("the light tier review depth is read from the config file", () => {
  assert.equal(
    parseEnvConfig("LIGHT_TIER_REVIEW=advisory\n").LIGHT_TIER_REVIEW,
    "advisory",
  );
  assert.equal(
    parseEnvConfig("LIGHT_TIER_REVIEW=off # comment\n").LIGHT_TIER_REVIEW,
    "off",
  );
});

test("an unsupported light tier review depth is rejected", () => {
  assert.throws(
    () => parseEnvConfig("LIGHT_TIER_REVIEW=none\n"),
    /LIGHT_TIER_REVIEW/u,
  );
  assert.throws(
    () =>
      validateConfig({
        ...DEFAULT_CONFIG,
        LIGHT_TIER_REVIEW: "loose" as never,
      }),
    /LIGHT_TIER_REVIEW/u,
  );
  assert.equal(isLightTierReview("full"), true);
  assert.equal(isLightTierReview("advisory"), true);
  assert.equal(isLightTierReview("off"), true);
  assert.equal(isLightTierReview("none"), false);
});

test("the light tier review depth is serialized next to the remediation rounds", () => {
  for (const language of ["en", "ru"] as const) {
    const source = serializeEnvConfig(DEFAULT_CONFIG, language);
    assert.match(source, /^LIGHT_TIER_REVIEW=full # /mu);
    assert.ok(
      source.indexOf("MAX_REMEDIATION_ROUNDS=") <
        source.indexOf("LIGHT_TIER_REVIEW="),
    );
    assert.ok(
      source.indexOf("LIGHT_TIER_REVIEW=") <
        source.indexOf("VALIDATION_RETRY_COUNT="),
    );
    assert.equal(parseEnvConfig(source).LIGHT_TIER_REVIEW, "full");
  }
});

test("only the light tier follows the configured review depth", () => {
  for (const depth of ["full", "advisory", "off"] as const) {
    const config = { ...DEFAULT_CONFIG, LIGHT_TIER_REVIEW: depth };
    assert.equal(reviewDepthForTier(config, "light"), depth);
    assert.equal(reviewDepthForTier(config, "standard"), "full");
    assert.equal(reviewDepthForTier(config, "deep"), "full");
  }
});

test("the skipped review notice names the key that skipped it", () => {
  assert.deepEqual(lightTierReviewNotice("en", "LFI-1", "off", []), [
    "LFI-1: light tier — the review stage was skipped (LIGHT_TIER_REVIEW=off).",
  ]);
  assert.deepEqual(lightTierReviewNotice("ru", "LFI-1", "off", []), [
    "LFI-1: уровень light — этап ревью пропущен (LIGHT_TIER_REVIEW=off).",
  ]);
});

test("the advisory review notice lists the findings left unaddressed", () => {
  assert.deepEqual(
    lightTierReviewNotice("en", "LFI-2", "advisory", [
      "The empty value is accepted.",
      "The retry loop never ends.",
    ]),
    [
      "LFI-2: light tier — review ran without remediation (LIGHT_TIER_REVIEW=advisory); 2 blocking findings were kept as advisory and left unaddressed:",
      "      - The empty value is accepted.",
      "      - The retry loop never ends.",
    ],
  );
  const russian = lightTierReviewNotice("ru", "LFI-2", "advisory", [
    "Пустое значение принимается.",
  ]);
  assert.match(russian[0] ?? "", /1 блокирующее замечание/u);
  assert.match(russian[0] ?? "", /не отработано/u);
  assert.equal(russian[1], "      - Пустое значение принимается.");
});

test("the advisory review notice says so when nothing was left unaddressed", () => {
  assert.deepEqual(lightTierReviewNotice("en", "LFI-3", "advisory", []), [
    "LFI-3: light tier — review ran without remediation (LIGHT_TIER_REVIEW=advisory); no blocking findings were reported.",
  ]);
  assert.match(
    lightTierReviewNotice("ru", "LFI-3", "advisory", [])[0] ?? "",
    /блокирующих замечаний нет/u,
  );
});

test("the notice is printed as one indented block", () => {
  const printed: string[] = [];
  printLightTierReviewNotice(
    {
      log: (message) => printed.push(message),
      error: (message) => printed.push(message),
      flush: async () => undefined,
    },
    "en",
    "LFI-4",
    "advisory",
    ["The empty value is accepted."],
  );

  assert.equal(printed.length, 1);
  assert.match(printed[0] ?? "", /^ {4}LFI-4: light tier/u);
  assert.match(printed[0] ?? "", /- The empty value is accepted\.$/u);
});
