import assert from "node:assert/strict";
import test from "node:test";

import {
  applyBindingsToConfig,
  BINDING_KEYS,
  createInitialPickerState,
  getInheritOptionLabel,
  handlePickerKey,
  renderPickerView,
  resolveBindingInheritance,
  type ModelBindings,
  type PickerKeyInput,
  type PickerState,
} from "../src/model-binding-picker.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { advancedSettingsOptions } from "../src/init.js";

/**
 * The picker gained a `verifier` binding. It defaults to the reviewer's model
 * because verification only re-checks findings review already stated.
 */

const availability = { codex: true, claude: true, pi: true, dsh: true };

const bindings = (overrides: Partial<ModelBindings> = {}): ModelBindings => ({
  DEFAULT: "",
  light: "",
  standard: "",
  deep: "",
  merger: "",
  reviewer: "",
  verifier: "",
  ...overrides,
});

const nextState = (state: PickerState, key: PickerKeyInput): PickerState => {
  const result = handlePickerKey(state, key);
  assert.equal(result.type, "continue");
  if (result.type !== "continue") throw new Error("unreachable");
  return result.state;
};

test("the verifier binding follows the reviewer binding", () => {
  assert.equal(BINDING_KEYS.at(-1), "verifier");
  assert.deepEqual(
    resolveBindingInheritance(
      bindings({ reviewer: "codex:reviewer:high" }),
      "verifier",
    ),
    { inheritedFrom: "reviewer", resolved: "codex:reviewer:high" },
  );
  assert.deepEqual(
    resolveBindingInheritance(bindings(), "verifier"),
    { inheritedFrom: "reviewer", resolved: "same as task worker" },
  );
  assert.deepEqual(
    resolveBindingInheritance(bindings(), "verifier", "ru"),
    { inheritedFrom: "reviewer", resolved: "та же, что у задачи" },
  );
  assert.deepEqual(
    resolveBindingInheritance(
      bindings({ reviewer: "codex:reviewer:high" }),
      "reviewer",
    ),
    { inheritedFrom: null, resolved: "codex:reviewer:high" },
  );
});

test("the verifier inherit option names the reviewer it falls back to", () => {
  const withReviewer = bindings({ reviewer: "codex:reviewer:high" });
  assert.equal(
    getInheritOptionLabel("verifier", withReviewer, "en"),
    "— Same as reviewer (codex:reviewer:high) —",
  );
  assert.equal(
    getInheritOptionLabel("verifier", withReviewer, "ru"),
    "— Как у ревьюера (codex:reviewer:high) —",
  );
  assert.equal(
    getInheritOptionLabel("reviewer", withReviewer, "en"),
    "— Same model that worked on the task —",
  );
});

test("applyBindingsToConfig writes the verifier model and inherits its reasoning", () => {
  const inherited = applyBindingsToConfig(
    DEFAULT_CONFIG,
    bindings({
      standard: "codex:standard:medium",
      reviewer: "codex:reviewer:high",
    }),
  );
  assert.equal(inherited.VERIFIER_MODEL, "");
  assert.equal(inherited.VERIFIER_REASONING_EFFORT, "high");

  const explicit = applyBindingsToConfig(
    DEFAULT_CONFIG,
    bindings({
      standard: "codex:standard:medium",
      reviewer: "codex:reviewer:high",
      verifier: "codex:verifier:low",
    }),
  );
  assert.equal(explicit.VERIFIER_MODEL, "codex:verifier:low");
  assert.equal(explicit.VERIFIER_REASONING_EFFORT, "low");
  assert.equal(explicit.REVIEWER_MODEL, "codex:reviewer:high");
  assert.equal(explicit.REVIEWER_REASONING_EFFORT, "high");
});

test("the main screen lists the verifier row before the done row", () => {
  let state = createInitialPickerState(
    { reviewer: "codex:reviewer:high" },
    availability,
    "en",
  );
  const view = renderPickerView(state);
  assert.match(view, /verifier\s+\(inherits reviewer\) codex:reviewer:high/u);

  for (let i = 0; i < BINDING_KEYS.length - 1; i += 1) {
    state = nextState(state, { name: "down" });
  }
  assert.equal(state.cursor, BINDING_KEYS.length - 1);
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "agent");
  assert.equal(state.editingBinding, "verifier");
});

test("selecting inherit on the verifier clears the binding", () => {
  let state = createInitialPickerState(
    { reviewer: "codex:reviewer:high", verifier: "codex:verifier:low" },
    availability,
    "en",
  );
  for (let i = 0; i < BINDING_KEYS.length - 1; i += 1) {
    state = nextState(state, { name: "down" });
  }
  state = nextState(state, { name: "return" });
  assert.equal(state.cursor, 0, "cursor 0 is the inherit entry");
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "main");
  assert.equal(state.bindings.verifier, "");
  assert.equal(state.bindings.reviewer, "codex:reviewer:high");
});

test("advanced settings offer the task validation command with its fallback", () => {
  const options = advancedSettingsOptions(
    { ...DEFAULT_CONFIG, VALIDATE_COMMAND: "pnpm validate" },
    "en",
  );
  const entry = options.find((option) => option.value === "taskValidateCommand");
  assert.ok(entry, "the task validation command is offered");
  assert.equal(entry.label, "Task validation command");
  assert.equal(entry.hint, "[same as validation command]");

  const configured = advancedSettingsOptions(
    {
      ...DEFAULT_CONFIG,
      VALIDATE_COMMAND: "pnpm validate",
      TASK_VALIDATE_COMMAND: "pnpm validate:range {{BASE_REF}} {{HEAD}}",
    },
    "ru",
  ).find((option) => option.value === "taskValidateCommand");
  assert.ok(configured);
  assert.equal(configured.label, "Команда проверки задачи");
  assert.equal(configured.hint, "[pnpm validate:range {{BASE_REF}} {{HEAD}}]");
});
