import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_CONFIG,
  parseEnvConfig,
  renderCommandTemplate,
  resolveReviewerModel,
  resolveVerifierModel,
  serializeEnvConfig,
  taskValidateCommand,
} from "../src/config.js";

/**
 * `TASK_VALIDATE_COMMAND` is the per-task gate: projects that own a cheaper,
 * range-aware check should not pay for the full repository validation twice.
 * An empty value must keep the historical behaviour exactly.
 */

test("task validation falls back to the full validation command when unset", () => {
  const config = {
    ...DEFAULT_CONFIG,
    VALIDATE_COMMAND: "pnpm validate",
  };

  assert.equal(taskValidateCommand(config), "pnpm validate");
  assert.equal(DEFAULT_CONFIG.TASK_VALIDATE_COMMAND, "");
});

test("task validation prefers its own command when set", () => {
  const config = {
    ...DEFAULT_CONFIG,
    VALIDATE_COMMAND: "pnpm validate",
    TASK_VALIDATE_COMMAND: "pnpm validate:range {{BASE_REF}} {{HEAD}}",
  };

  assert.equal(
    taskValidateCommand(config),
    "pnpm validate:range {{BASE_REF}} {{HEAD}}",
  );
});

test("command placeholders expand to the task base ref and the worktree head", () => {
  assert.equal(
    renderCommandTemplate("check {{BASE_REF}} {{HEAD}}", {
      baseRef: "main",
      head: "abc1234",
    }),
    "check main abc1234",
  );
  assert.equal(
    renderCommandTemplate("check {{BASE_REF}}..{{HEAD}} {{BASE_REF}}", {
      baseRef: "trunk",
      head: "deadbee",
    }),
    "check trunk..deadbee trunk",
  );
});

test("a command without placeholders is left untouched", () => {
  assert.equal(
    renderCommandTemplate("pnpm validate", { baseRef: "main", head: "abc" }),
    "pnpm validate",
  );
  assert.equal(
    renderCommandTemplate("", { baseRef: "main", head: "abc" }),
    "",
  );
});

/**
 * `VERIFIER_MODEL` narrows the expensive reviewer down to the cheap
 * "resolved / unresolved" pass. Unset, verification must stay on whatever
 * model review itself runs on.
 */

test("verification inherits the reviewer model when VERIFIER_MODEL is empty", () => {
  const config = {
    ...DEFAULT_CONFIG,
    STANDARD_MODEL: "codex:standard:low",
    DEEP_MODEL: "codex:deep:low",
    REVIEWER_MODEL: "pi:reviewer:high",
    REVIEWER_REASONING_EFFORT: "high" as const,
  };

  assert.deepEqual(resolveVerifierModel(config), resolveReviewerModel(config));
  assert.deepEqual(resolveVerifierModel(config), {
    agent: "pi",
    model: "reviewer",
    reasoning: "high",
  });
});

test("verification falls through to the worker tier when neither model is set", () => {
  const config = {
    ...DEFAULT_CONFIG,
    DEFAULT_MODEL: "codex:base:low",
    DEEP_MODEL: "codex:deep:low",
    REASONING_EFFORT: "low" as const,
  };

  assert.deepEqual(resolveVerifierModel(config, "deep"), {
    agent: "codex",
    model: "deep",
    reasoning: "low",
  });
});

test("verification uses its own model and reasoning effort when configured", () => {
  const config = {
    ...DEFAULT_CONFIG,
    REVIEWER_MODEL: "pi:reviewer:high",
    REVIEWER_REASONING_EFFORT: "high" as const,
    VERIFIER_MODEL: "codex:verifier",
    VERIFIER_REASONING_EFFORT: "low" as const,
  };

  assert.deepEqual(resolveVerifierModel(config), {
    agent: "codex",
    model: "verifier",
    reasoning: "low",
  });
  assert.deepEqual(resolveReviewerModel(config), {
    agent: "pi",
    model: "reviewer",
    reasoning: "high",
  });
});

test("configuration round-trips the task validation command and the verifier model", () => {
  const config = {
    ...DEFAULT_CONFIG,
    VALIDATE_COMMAND: "pnpm validate",
    TASK_VALIDATE_COMMAND: "pnpm validate:range {{BASE_REF}} {{HEAD}}",
    REVIEWER_MODEL: "pi:reviewer:high",
    REVIEWER_REASONING_EFFORT: "high" as const,
    VERIFIER_MODEL: "codex:verifier:low",
    VERIFIER_REASONING_EFFORT: "low" as const,
  };

  const restored = parseEnvConfig(serializeEnvConfig(config));

  assert.deepEqual(restored, config);
  assert.deepEqual(
    parseEnvConfig(serializeEnvConfig(config, "ru")),
    config,
  );
});

test("an existing config without the new keys keeps its previous behaviour", () => {
  const legacy = parseEnvConfig(
    [
      "VALIDATE_COMMAND=pnpm validate",
      "REVIEWER_MODEL=pi:reviewer:high",
      "",
    ].join("\n"),
  );

  assert.equal(legacy.TASK_VALIDATE_COMMAND, "");
  assert.equal(legacy.VERIFIER_MODEL, "");
  assert.equal(taskValidateCommand(legacy), "pnpm validate");
  assert.deepEqual(resolveVerifierModel(legacy), resolveReviewerModel(legacy));
});
