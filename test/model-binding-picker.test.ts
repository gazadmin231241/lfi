import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  applyBindingsToConfig,
  BINDING_KEYS,
  createInitialPickerState,
  DSH_PRESETS,
  DSH_ROUTES,
  fetchOpenCodeModels,
  fetchPiModels,
  formatBindingLine,
  formatDshPresetHint,
  getAvailableReasoning,
  getCuratedModels,
  getCuratedRoutes,
  handlePickerKey,
  parseOpenCodeModelList,
  parsePiModelList,
  prefetchAgentModels,
  renderPickerView,
  resolveBindingInheritance,
  runModelBindingPicker,
  type AgentModelCatalog,
  type ModelBindings,
  type PickerKeyInput,
  type PickerState,
} from "../src/model-binding-picker.js";
import { DEFAULT_CONFIG, parseEnvConfig, type LfiConfig } from "../src/config.js";
import { initializeProject } from "../src/init.js";
import { runCommand } from "../src/process.js";

const nextState = (state: PickerState, key: PickerKeyInput): PickerState => {
  const result = handlePickerKey(state, key);
  assert.equal(result.type, "continue");
  return result.state;
};

// The picker only settles once the emitted keys actually reach Done or cancel.
// Without a deadline a stale key sequence hangs the whole file instead of failing.
const settledBindings = async (
  promise: Promise<ModelBindings | null>,
  timeoutMs = 1000,
): Promise<ModelBindings | null> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(
              `runModelBindingPicker did not settle within ${timeoutMs}ms: the key sequence never reached Done`,
            ),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};
import { supportsReasoningEffort } from "../src/agent-provider.js";

test("resolveBindingInheritance resolves explicit values without inheritance markers", () => {
  const bindings: ModelBindings = {
    DEFAULT: "codex:gpt-5.6-terra:medium",
    light: "codex:gpt-5.6-luna:medium",
    standard: "codex:gpt-5.6-terra:medium",
    deep: "codex:gpt-5.6-sol:high",
    merger: "codex:gpt-5.6-terra:medium",
    reviewer: "codex:gpt-5.6-terra:medium",
    verifier: "",
  };

  const defaultResolved = resolveBindingInheritance(bindings, "DEFAULT", "en");
  assert.equal(defaultResolved.inheritedFrom, null);
  assert.equal(defaultResolved.resolved, "codex:gpt-5.6-terra:medium");

  const lightResolved = resolveBindingInheritance(bindings, "light", "en");
  assert.equal(lightResolved.inheritedFrom, null);
  assert.equal(lightResolved.resolved, "codex:gpt-5.6-luna:medium");
});

test("resolveBindingInheritance resolves empty tier to DEFAULT in English and Russian", () => {
  const bindings: ModelBindings = {
    DEFAULT: "codex:gpt-5.6-terra:medium",
    light: "",
    standard: "codex:gpt-5.6-terra:medium",
    deep: "",
    merger: "",
    reviewer: "",
    verifier: "",
  };

  const lightEn = resolveBindingInheritance(bindings, "light", "en");
  assert.equal(lightEn.inheritedFrom, "DEFAULT");
  assert.equal(lightEn.resolved, "codex:gpt-5.6-terra:medium");

  const deepRu = resolveBindingInheritance(bindings, "deep", "ru");
  assert.equal(deepRu.inheritedFrom, "DEFAULT");
  assert.equal(deepRu.resolved, "codex:gpt-5.6-terra:medium");
});

test("resolveBindingInheritance resolves empty merger to standard and reviewer to the task model", () => {
  const bindings: ModelBindings = {
    DEFAULT: "codex:fallback:low",
    light: "",
    standard: "codex:gpt-5.6-terra:medium",
    deep: "",
    merger: "",
    reviewer: "",
    verifier: "",
  };

  const merger = resolveBindingInheritance(bindings, "merger", "en");
  assert.equal(merger.inheritedFrom, "standard");
  assert.equal(merger.resolved, "codex:gpt-5.6-terra:medium");

  const reviewer = resolveBindingInheritance(bindings, "reviewer", "ru");
  assert.equal(reviewer.inheritedFrom, "task");
  assert.equal(reviewer.resolved, "та же, что у задачи");
});

test("resolveBindingInheritance resolves empty merger and reviewer through standard to DEFAULT when standard is also empty", () => {
  const bindings: ModelBindings = {
    DEFAULT: "codex:gpt-5.6-terra:medium",
    light: "",
    standard: "",
    deep: "",
    merger: "",
    reviewer: "",
    verifier: "",
  };

  const merger = resolveBindingInheritance(bindings, "merger", "en");
  assert.equal(merger.inheritedFrom, "standard");
  assert.equal(merger.resolved, "codex:gpt-5.6-terra:medium");
});

test("formatBindingLine formats resolved and inherited strings matching specification", () => {
  const bindings: ModelBindings = {
    DEFAULT: "codex:gpt-5.6-terra:medium",
    light: "",
    standard: "codex:gpt-5.6-terra:medium",
    deep: "codex:gpt-5.6-sol:high",
    merger: "",
    reviewer: "",
    verifier: "",
  };

  assert.equal(
    formatBindingLine("DEFAULT", bindings, "ru", false),
    "  DEFAULT   codex:gpt-5.6-terra:medium",
  );
  assert.equal(
    formatBindingLine("light", bindings, "ru", false),
    "  light     (наследует DEFAULT) codex:gpt-5.6-terra:medium",
  );
  assert.equal(
    formatBindingLine("light", bindings, "en", false),
    "  light     (inherits DEFAULT) codex:gpt-5.6-terra:medium",
  );
  assert.equal(
    formatBindingLine("merger", bindings, "ru", true),
    "> merger    (наследует standard) codex:gpt-5.6-terra:medium",
  );
});

test("parsePiModelList parses a normal table output into provider/model format", () => {
  const tableOutput = `
provider      model                    context  max-out  thinking  images
antigravity   claude-opus-4-6          250K     64K      yes       yes   
antigravity   claude-sonnet-4-6        200K     64K      yes       yes   
ollama        deepseek-v4-flash:cloud  128K     16.4K    yes       no    
openai-codex  gpt-5.6-terra            272K     128K     yes       yes   
opencode-go   deepseek-v4-flash        1M       384K     yes       no    
`;

  const parsed = parsePiModelList(tableOutput);
  assert.deepEqual(parsed, [
    "antigravity/claude-opus-4-6",
    "antigravity/claude-sonnet-4-6",
    "ollama/deepseek-v4-flash:cloud",
    "openai-codex/gpt-5.6-terra",
    "opencode-go/deepseek-v4-flash",
  ]);
});

test("parsePiModelList handles ANSI escapes, empty lines, and table separators", () => {
  const tableOutput = `
\u001b[1mprovider      model                    context  max-out  thinking  images\u001b[0m
--------------------------------------------------------------------------------
antigravity   claude-sonnet-4-6        200K     64K      yes       yes   

openai-codex  gpt-5.6-terra            272K     128K     yes       yes   
`;

  const parsed = parsePiModelList(tableOutput);
  assert.deepEqual(parsed, [
    "antigravity/claude-sonnet-4-6",
    "openai-codex/gpt-5.6-terra",
  ]);
});

test("parseOpenCodeModelList extracts opencode-go prefixed models and strips prefix", () => {
  const output = `
opencode/big-pickle
opencode/deepseek-v4-flash-free
opencode-go/deepseek-v4-flash
opencode-go/deepseek-v4-pro
opencode-go/glm-5.1
opencode-go/kimi-k3
opencode-go/qwen3.7-max
antigravity/claude-sonnet-4-6
ollama-cloud/deepseek-v4-flash
`;
  assert.deepEqual(parseOpenCodeModelList(output), [
    "deepseek-v4-flash",
    "deepseek-v4-pro",
    "glm-5.1",
    "kimi-k3",
    "qwen3.7-max",
  ]);
});

test("fetchOpenCodeModels resolves parsed models on successful runCommand execution", async () => {
  const fakeRunner = async (_cmd: string, _args: readonly string[]) => ({
    exitCode: 0,
    stdout: `
opencode-go/deepseek-v4-pro
opencode-go/glm-5.1
opencode-go/kimi-k3
`,
    stderr: "",
  });

  const result = await fetchOpenCodeModels({ runner: fakeRunner as any, language: "en" });
  assert.equal(result.ok, true);
  assert.deepEqual(result.models, [
    "deepseek-v4-pro",
    "glm-5.1",
    "kimi-k3",
  ]);
});

test("fetchOpenCodeModels handles errors gracefully", async () => {
  const failingRunner = async () => ({
    exitCode: 1,
    stdout: "",
    stderr: "failed",
  });
  const result = await fetchOpenCodeModels({ runner: failingRunner as any, language: "ru" });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /завершилась с кодом 1/u);
});

test("formatDshPresetHint localizes hints in English and Russian", () => {
  assert.match(formatDshPresetHint("standard", "en"), /full agent/u);
  assert.match(formatDshPresetHint("standard", "ru"), /полный агент/u);
  assert.match(formatDshPresetHint("minimal", "en"), /bash \+ str_replace_editor/u);
  assert.match(formatDshPresetHint("minimal", "ru"), /без скиллов/u);
  assert.match(formatDshPresetHint("code", "en"), /Code Mode/u);
  assert.match(formatDshPresetHint("cordis", "ru"), /создание и редактирование пресетов/u);
});

test("fetchPiModels resolves parsed models on successful runCommand execution", async () => {
  const fakeRunner = async (_cmd: string, _args: readonly string[]) => ({
    exitCode: 0,
    stdout: `
provider      model                    context  max-out  thinking  images
antigravity   claude-sonnet-4-6        200K     64K      yes       yes   
openai-codex  gpt-5.6-terra            272K     128K     yes       yes   
`,
    stderr: "",
  });

  const result = await fetchPiModels({ runner: fakeRunner as any, language: "en" });
  assert.equal(result.ok, true);
  assert.deepEqual(result.models, [
    "antigravity/claude-sonnet-4-6",
    "openai-codex/gpt-5.6-terra",
  ]);
});

test("fetchPiModels returns localized explanation on non-zero exit code, timeout, missing command, or empty catalog", async () => {
  // Non-zero exit code
  const nonZeroRunner = async () => ({
    exitCode: 127,
    stdout: "",
    stderr: "error",
  });
  const resNonZeroEn = await fetchPiModels({ runner: nonZeroRunner as any, language: "en" });
  assert.equal(resNonZeroEn.ok, false);
  assert.match(resNonZeroEn.error ?? "", /exited with code 127/u);

  const resNonZeroRu = await fetchPiModels({ runner: nonZeroRunner as any, language: "ru" });
  assert.equal(resNonZeroRu.ok, false);
  assert.match(resNonZeroRu.error ?? "", /завершилась с кодом 127/u);

  // Missing command / thrown error
  const failingRunner = async () => {
    const err = new Error("spawn pi ENOENT");
    (err as any).code = "ENOENT";
    throw err;
  };
  const resMissingEn = await fetchPiModels({ runner: failingRunner as any, language: "en" });
  assert.equal(resMissingEn.ok, false);
  assert.match(resMissingEn.error ?? "", /not found|not available/iu);

  const resMissingRu = await fetchPiModels({ runner: failingRunner as any, language: "ru" });
  assert.equal(resMissingRu.ok, false);
  assert.match(resMissingRu.error ?? "", /не найден|недоступен/iu);

  // Timeout / AbortError
  const timeoutRunner = async () => {
    const err = new Error("aborted");
    err.name = "AbortError";
    throw err;
  };
  const resTimeoutEn = await fetchPiModels({ runner: timeoutRunner as any, language: "en" });
  assert.equal(resTimeoutEn.ok, false);
  assert.match(resTimeoutEn.error ?? "", /timed out/iu);

  const resTimeoutRu = await fetchPiModels({ runner: timeoutRunner as any, language: "ru" });
  assert.equal(resTimeoutRu.ok, false);
  assert.match(resTimeoutRu.error ?? "", /тайм-аут/iu);

  // Empty / unrecognized output
  const garbageRunner = async () => ({
    exitCode: 0,
    stdout: "unexpected greeting\n",
    stderr: "",
  });
  const resGarbageEn = await fetchPiModels({ runner: garbageRunner as any, language: "en" });
  assert.equal(resGarbageEn.ok, false);
  assert.match(resGarbageEn.error ?? "", /No models found|enter model manually/iu);
});

test("selecting pi with loaded models displays pi models and allows selection with reasoning", () => {
  const availability = { codex: true, claude: true, pi: true, dsh: true };
  let state = createInitialPickerState({}, availability, "en");
  state.modelsByAgent = {
    pi: ["antigravity/claude-sonnet-4-6", "openai-codex/gpt-5.6-terra"],
  };

  // Select DEFAULT -> open agent view
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "agent");

  // Select pi (cursor 2: DEFAULT has no "inherit" entry)
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "model");
  assert.equal(state.selectedAgent, "pi");

  // Model view shows pi models: 0: antigravity/claude-sonnet-4-6, 1: openai-codex/gpt-5.6-terra, 2: custom model…
  const rendered = renderPickerView(state);
  assert.match(rendered, /> antigravity\/claude-sonnet-4-6/u);
  assert.match(rendered, /openai-codex\/gpt-5\.6-terra/u);
  assert.match(rendered, /custom model…/u);

  // Select first model (antigravity/claude-sonnet-4-6) -> reasoning
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "reasoning");
  assert.equal(state.selectedModel, "antigravity/claude-sonnet-4-6");

  // Choose medium reasoning (cursor 1 in reasoning: low, medium, high, xhigh, max)
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "main");
  assert.equal(state.bindings.DEFAULT, "pi:antigravity/claude-sonnet-4-6:medium");
});

test("selecting pi with empty/failed models transitions directly to manual_model with explanation", () => {
  const availability = { codex: true, claude: true, pi: true, dsh: true };
  let state = createInitialPickerState({}, availability, "ru");
  state.modelsByAgent = { pi: [] };
  state.errorMessage = "CLI pi не найден на хосте; введите модель вручную.";

  // Select DEFAULT -> open agent view
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "agent");

  // Select pi (cursor 2: DEFAULT has no "inherit" entry)
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "return" });

  assert.equal(state.view, "manual_model");
  assert.equal(state.selectedAgent, "pi");
  assert.equal(state.inputBuffer, "");
  assert.match(state.errorMessage ?? "", /CLI pi не найден на хосте/u);

  const rendered = renderPickerView(state);
  assert.match(rendered, /Введите модель для pi/u);
  assert.match(rendered, /CLI pi не найден на хосте/u);
});

test("curated routes are provided for dsh and empty for other agents", () => {
  assert.deepEqual(DSH_ROUTES, ["deepseek-official", "opencode-go"]);
  assert.deepEqual(getCuratedRoutes("dsh"), ["deepseek-official", "opencode-go"]);
  assert.deepEqual(getCuratedRoutes("codex"), []);
  assert.deepEqual(getCuratedRoutes("claude"), []);
  assert.deepEqual(getCuratedRoutes("pi"), []);
});

test("curated models are indexed by route for dsh, while pi and dsh without route are empty by default", () => {
  assert.deepEqual(getCuratedModels("codex").slice(0, 3), [
    "gpt-5.6-luna",
    "gpt-5.6-terra",
    "gpt-5.6-sol",
  ]);
  assert.deepEqual(getCuratedModels("claude"), [
    "opus",
    "sonnet",
    "fable",
    "haiku",
    "claude-opus-5-5",
    "claude-opus-5",
    "claude-sonnet-5",
    "claude-fable-5",
    "claude-haiku-4-5-20251001",
  ]);
  assert.deepEqual(getCuratedModels("pi"), []);
  assert.deepEqual(getCuratedModels("dsh"), []);
  assert.deepEqual(getCuratedModels("dsh", "deepseek-official"), [
    "deepseek-v4-pro",
    "deepseek-v4-flash",
  ]);
  assert.deepEqual(getCuratedModels("dsh", "opencode-go"), [
    "deepseek-v4-pro",
    "deepseek-v4-flash",
    "glm-5.1",
    "kimi-k3",
    "qwen3.7-max",
  ]);
  assert.deepEqual(getCuratedModels("dsh", "custom-route"), []);
});

test("available reasoning offers all levels for codex and excludes ultra for claude, pi, and dsh", () => {
  assert.deepEqual(getAvailableReasoning("codex"), [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
  ]);
  for (const agent of ["claude", "pi", "dsh"] as const) {
    assert.deepEqual(getAvailableReasoning(agent), [
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    assert.equal(supportsReasoningEffort(agent, "ultra"), false);
    assert.equal(supportsReasoningEffort(agent, "medium"), true);
  }
});

test("state machine navigates main screen and enters agent selection", () => {
  const availability = { codex: true, claude: true, pi: false, dsh: false };
  let state = createInitialPickerState(
    {
      DEFAULT: "codex:gpt-5.6-terra:medium",
      light: "codex:gpt-5.6-luna:medium",
    },
    availability,
    "ru",
  );

  assert.equal(state.view, "main");
  assert.equal(state.cursor, 0);

  // Press down twice
  state = nextState(state, { name: "down" });
  assert.equal(state.cursor, 1);

  state = nextState(state, { name: "down" });
  assert.equal(state.cursor, 2);

  // Press enter on standard tier (cursor=2) -> should open agent view
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "agent");
  assert.equal(state.editingBinding, "standard");
});

test("state machine allows selecting 'inherit' which clears the binding", () => {
  const availability = { codex: true, claude: true, pi: true, dsh: true };
  let state = createInitialPickerState(
    {
      light: "codex:gpt-5.6-luna:medium",
      standard: "codex:gpt-5.6-terra:medium",
    },
    availability,
    "ru",
  );

  // Move to 'light' (index 1) and press enter
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "agent");
  assert.equal(state.editingBinding, "light");

  // In agent view, cursor 0 is '— наследовать —'
  assert.equal(state.cursor, 0);
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "main");
  assert.equal(state.bindings.light, "");
});

test("state machine navigates agent -> curated model -> reasoning -> main", () => {
  const availability = { codex: true, claude: true, pi: true, dsh: true };
  let state = createInitialPickerState({}, availability, "en");

  // Enter DEFAULT binding
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "agent");

  // Select codex (cursor 0: DEFAULT has no "inherit" entry)
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "model");
  assert.equal(state.selectedAgent, "codex");

  // In codex model list: 0: gpt-5.6-luna, 1: gpt-5.6-terra, 2: gpt-5.6-sol, 3: custom
  state = nextState(state, { name: "down" }); // cursor 1: gpt-5.6-terra
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "reasoning");
  assert.equal(state.selectedModel, "gpt-5.6-terra");

  // In reasoning list: 0: low, 1: medium, 2: high, ...
  state = nextState(state, { name: "down" }); // cursor 1: medium
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "main");
  assert.equal(state.bindings.DEFAULT, "codex:gpt-5.6-terra:medium");
});

test("manual model input validates reasoning and shows error without exiting on invalid input", () => {
  const availability = { codex: true, claude: true, pi: true, dsh: true };
  let state = createInitialPickerState({}, availability, "en");

  // Open deep binding (cursor 3)
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "return" });
  assert.equal(state.editingBinding, "deep");

  // Select pi (cursor 3 in agent menu: 0: inherit, 1: codex, 2: claude, 3: pi, 4: dsh)
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "return" });
  // For pi without preloaded models, it transitions directly to manual_model with explanation
  assert.equal(state.view, "manual_model");
  assert.equal(state.selectedAgent, "pi");
  assert.equal(state.inputBuffer, "");

  // Type empty and submit
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "manual_model");
  assert.ok(state.errorMessage);

  // Type 'openai/gpt-5:ultra' (ultra is not supported by pi)
  for (const ch of "openai/gpt-5:ultra") {
    state = nextState(state, { sequence: ch });
  }
  assert.equal(state.inputBuffer, "openai/gpt-5:ultra");
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "manual_model");
  assert.match(state.errorMessage ?? "", /ultra/u);

  // Fix by backspacing 'ultra' and typing 'high'
  for (let i = 0; i < 5; i++) {
    state = nextState(state, { name: "backspace" });
  }
  for (const ch of "high") {
    state = nextState(state, { sequence: ch });
  }
  assert.equal(state.inputBuffer, "openai/gpt-5:high");

  state = nextState(state, { name: "return" });
  assert.equal(state.view, "main");
  assert.equal(state.bindings.deep, "pi:openai/gpt-5:high");
});

test("Esc in sub-picker returns to main without changing binding; Esc in main cancels", () => {
  const availability = { codex: true, claude: true, pi: true, dsh: true };
  let state = createInitialPickerState(
    { DEFAULT: "codex:original:low" },
    availability,
    "en",
  );

  // Enter agent picker on DEFAULT
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "agent");

  // Press Esc -> should return to main, DEFAULT unchanged
  state = nextState(state, { name: "escape" });
  assert.equal(state.view, "main");
  assert.equal(state.bindings.DEFAULT, "codex:original:low");

  // Press Esc on main screen -> should cancel
  const result = handlePickerKey(state, { name: "escape" });
  assert.equal(result.type, "cancel");
});

test("stepwise Esc navigates reasoning -> model -> agent -> main", () => {
  const availability = { codex: true, claude: true, pi: true, dsh: true };
  let state: PickerState = {
    ...createInitialPickerState(
      { light: "pi:openai/gpt-5:medium" },
      availability,
      "en",
    ),
    modelsByAgent: { pi: ["openai/gpt-5", "openai/gpt-5-mini"] },
  };

  // Select light tier (index 1)
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "agent");

  // Select Pi (index 3 in agent menu: 0 inherit, 1 codex, 2 claude, 3 pi, 4 dsh)
  for (let i = 0; i < 3; i++) {
    state = nextState(state, { name: "down" });
  }
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "model");

  // Select first model (openai/gpt-5) -> reasoning view
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "reasoning");

  // Esc from reasoning -> returns to model view
  state = nextState(state, { name: "escape" });
  assert.equal(state.view, "model");

  // Esc from model view -> returns to agent view
  state = nextState(state, { name: "escape" });
  assert.equal(state.view, "agent");

  // Esc from agent view -> returns to main view
  state = nextState(state, { name: "escape" });
  assert.equal(state.view, "main");
  assert.equal(state.bindings.light, "pi:openai/gpt-5:medium");
});

test("selecting Done on main screen returns done with final bindings", () => {
  const availability = { codex: true, claude: true, pi: true, dsh: true };
  let state = createInitialPickerState(
    { DEFAULT: "codex:gpt-5.6-terra:medium" },
    availability,
    "en",
  );

  // Move to the Done item, one row past the last binding
  for (let i = 0; i < BINDING_KEYS.length; i++) {
    state = nextState(state, { name: "down" });
  }
  assert.equal(state.cursor, BINDING_KEYS.length);

  const result = handlePickerKey(state, { name: "return" });
  assert.equal(result.type, "done");
  if (result.type === "done") {
    assert.equal(result.bindings.DEFAULT, "codex:gpt-5.6-terra:medium");
  }
});

test("applyBindingsToConfig sets model keys and synchronizes reasoning effort keys", () => {
  const bindings: ModelBindings = {
    DEFAULT: "codex:gpt-5.6-terra:low",
    light: "codex:gpt-5.6-luna:low",
    standard: "codex:gpt-5.6-terra:medium",
    deep: "codex:gpt-5.6-sol:high",
    merger: "codex:gpt-5.6-terra:xhigh",
    reviewer: "",
    verifier: "",
  };

  const updated = applyBindingsToConfig(DEFAULT_CONFIG, bindings);
  assert.equal(updated.DEFAULT_MODEL, "codex:gpt-5.6-terra:low");
  assert.equal(updated.LIGHT_MODEL, "codex:gpt-5.6-luna:low");
  assert.equal(updated.STANDARD_MODEL, "codex:gpt-5.6-terra:medium");
  assert.equal(updated.DEEP_MODEL, "codex:gpt-5.6-sol:high");
  assert.equal(updated.MERGER_MODEL, "codex:gpt-5.6-terra:xhigh");
  assert.equal(updated.REVIEWER_MODEL, "");

  // standard has reasoning medium -> REASONING_EFFORT is medium
  assert.equal(updated.REASONING_EFFORT, "medium");
  // merger has explicit reasoning xhigh -> MERGER_REASONING_EFFORT is xhigh
  assert.equal(updated.MERGER_REASONING_EFFORT, "xhigh");
  // reviewer is empty -> inherits standard's reasoning (medium)
  assert.equal(updated.REVIEWER_REASONING_EFFORT, "medium");
});

test("applyBindingsToConfig synchronizes reasoning to DEFAULT when standard is empty", () => {
  const bindings: ModelBindings = {
    DEFAULT: "codex:gpt-5.6-terra:high",
    light: "",
    standard: "",
    deep: "",
    merger: "",
    reviewer: "",
    verifier: "",
  };

  const updated = applyBindingsToConfig(DEFAULT_CONFIG, bindings);
  assert.equal(updated.REASONING_EFFORT, "high");
  assert.equal(updated.MERGER_REASONING_EFFORT, "high");
  assert.equal(updated.REVIEWER_REASONING_EFFORT, "high");
});

test("renderPickerView renders main screen and sub-screens", () => {
  const availability = { codex: true, claude: true, pi: false, dsh: false };
  let state = createInitialPickerState(
    {
      DEFAULT: "codex:gpt-5.6-terra:medium",
      light: "",
      standard: "codex:gpt-5.6-terra:medium",
      deep: "codex:gpt-5.6-sol:high",
      merger: "",
      reviewer: "",
    },
    availability,
    "ru",
  );

  const mainRu = renderPickerView(state);
  assert.match(mainRu, /Привязки моделей LFI/u);
  assert.match(mainRu, /> DEFAULT\s+codex:gpt-5\.6-terra:medium/u);
  assert.match(mainRu, /light\s+\(наследует DEFAULT\) codex:gpt-5\.6-terra:medium/u);
  assert.match(mainRu, /— готово —/u);

  // Enter agent view
  state = nextState(state, { name: "return" });
  const agentRu = renderPickerView(state);
  assert.match(agentRu, /> codex \(доступен\)/u);
  assert.match(agentRu, /claude \(доступен\)/u);
  assert.match(agentRu, /pi \(не найден\)/u);

  // Select codex (cursor 0) -> model view
  state = nextState(state, { name: "return" });
  const modelRu = renderPickerView(state);
  assert.match(modelRu, /gpt-5\.6-luna/u);
  assert.match(modelRu, /своя модель…/u);
});

test("all six bindings can be edited including merger and reviewer", () => {
  const availability = { codex: true, claude: true, pi: true, dsh: true };
  let state = createInitialPickerState({}, availability, "en");

  // Edit merger (cursor 4)
  for (let i = 0; i < 4; i++) {
    state = nextState(state, { name: "down" });
  }
  assert.equal(state.cursor, 4);
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "agent");
  assert.equal(state.editingBinding, "merger");

  // Select claude (cursor 2) -> first curated model (cursor 0) -> high (cursor 2)
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "model");
  assert.equal(state.selectedAgent, "claude");

  state = nextState(state, { name: "return" });
  assert.equal(state.view, "reasoning");
  const firstClaudeModel = getCuratedModels("claude")[0];
  assert.equal(state.selectedModel, firstClaudeModel);

  state = nextState(state, { name: "down" }); // medium
  state = nextState(state, { name: "down" }); // high
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "main");
  assert.equal(state.bindings.merger, `claude:${firstClaudeModel}:high`);

  // Edit reviewer (cursor 5)
  state = nextState(state, { name: "down" });
  assert.equal(state.cursor, 5);
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "agent");
  assert.equal(state.editingBinding, "reviewer");

  // Select codex -> gpt-5.6-sol -> max
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "model");

  state = nextState(state, { name: "down" }); // terra
  state = nextState(state, { name: "down" }); // sol
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "reasoning");

  state = nextState(state, { name: "down" }); // medium
  state = nextState(state, { name: "down" }); // high
  state = nextState(state, { name: "down" }); // xhigh
  state = nextState(state, { name: "down" }); // max
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "main");
  assert.equal(state.bindings.reviewer, "codex:gpt-5.6-sol:max");
});

test("runModelBindingPicker preloads the pi catalog once when it opens", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  (input as any).isTTY = true;
  (input as any).setRawMode = () => {};

  let piFetchCount = 0;
  const mockRunner = async (cmd: string, args: readonly string[]) => {
    if (cmd === "pi" && args[0] === "--list-models") {
      piFetchCount++;
      return {
        exitCode: 0,
        stdout: "provider model context max-out thinking images\nantigravity test-model 100K 10K yes yes\n",
        stderr: "",
      };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };

  const promise = runModelBindingPicker({
    initialBindings: {},
    language: "en",
    availability: { codex: true, claude: true, pi: true, dsh: true },
    commandRunner: mockRunner as any,
    input: input as any,
    output: output as any,
  });

  // The catalog loads while the user is still on the bindings screen.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(piFetchCount, 1);

  // Main screen: at cursor 0 (DEFAULT), press Enter to edit
  input.emit("keypress", "", { name: "return" });

  // Agent screen: move down to pi (cursor 2) and select it.
  for (let i = 0; i < 2; i++) {
    input.emit("keypress", "", { name: "down" });
  }
  input.emit("keypress", "", { name: "return" });
  await new Promise((resolve) => setTimeout(resolve, 20));

  // Selecting pi reuses the preloaded catalog instead of fetching again.
  assert.equal(piFetchCount, 1);

  // Model view: cursor 0 is antigravity/test-model. Select it!
  input.emit("keypress", "", { name: "return" });

  // Reasoning view: cursor 0 is low. Select it!
  input.emit("keypress", "", { name: "return" });

  // Back on main screen: cursor is 0 (DEFAULT).
  // Move to Done (one row past the last binding) and press return.
  for (let i = 0; i < BINDING_KEYS.length; i++) {
    input.emit("keypress", "", { name: "down" });
  }
  input.emit("keypress", "", { name: "return" });

  const result = await settledBindings(promise);
  assert.ok(result);
  assert.equal(result.DEFAULT, "pi:antigravity/test-model:low");
});

test("a preloaded catalog is adopted without running any command", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  (input as any).isTTY = true;
  (input as any).setRawMode = () => {};

  let runnerCalls = 0;
  const mockRunner = async () => {
    runnerCalls++;
    return { exitCode: 0, stdout: "", stderr: "" };
  };

  const promise = runModelBindingPicker({
    initialBindings: {},
    language: "en",
    availability: { codex: true, claude: true, pi: true, dsh: true },
    commandRunner: mockRunner as any,
    preloadedModels: Promise.resolve({
      models: { pi: ["antigravity/preloaded-model"] },
      errors: {},
    }),
    input: input as any,
    output: output as any,
  });

  await new Promise((resolve) => setTimeout(resolve, 10));
  input.emit("keypress", "", { name: "return" });
  for (let i = 0; i < 2; i++) input.emit("keypress", "", { name: "down" });
  input.emit("keypress", "", { name: "return" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  input.emit("keypress", "", { name: "return" }); // model
  input.emit("keypress", "", { name: "return" }); // reasoning
  for (let i = 0; i < BINDING_KEYS.length; i++) input.emit("keypress", "", { name: "down" });
  input.emit("keypress", "", { name: "return" });

  const result = await settledBindings(promise);
  assert.equal(result?.DEFAULT, "pi:antigravity/preloaded-model:low");
  assert.equal(runnerCalls, 0);
});

test("state machine navigates dsh -> preset -> route -> curated model -> reasoning -> main", () => {
  const availability = { codex: true, claude: true, pi: true, dsh: true };
  let state = createInitialPickerState({}, availability, "en");

  // Enter DEFAULT binding
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "agent");

  // Select dsh (cursor 3: DEFAULT has no "inherit" entry — 0: codex, 1: claude, 2: pi, 3: dsh)
  for (let i = 0; i < 3; i++) {
    state = nextState(state, { name: "down" });
  }
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "preset");
  assert.equal(state.selectedAgent, "dsh");

  // In preset list: 0: standard, 1: minimal, 2: code, 3: cordis, 4: custom preset…
  // Select standard (cursor 0)
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "route");
  assert.equal(state.selectedPreset, "standard");

  // In route list: 0: deepseek-official, 1: opencode-go, 2: custom…
  // Select deepseek-official (cursor 0)
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "model");
  assert.equal(state.selectedRoute, "deepseek-official");

  // In dsh model list for deepseek-official: 0: deepseek-v4-pro, 1: deepseek-v4-flash, 2: custom model…
  // Select deepseek-v4-pro (cursor 0)
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "reasoning");
  assert.equal(state.selectedModel, "standard/deepseek-official/deepseek-v4-pro");

  // In reasoning list: 0: low, 1: medium, 2: high, 3: xhigh, 4: max
  state = nextState(state, { name: "down" }); // medium
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "main");
  assert.equal(
    state.bindings.DEFAULT,
    "dsh:standard/deepseek-official/deepseek-v4-pro:medium",
  );
});

test("state machine supports minimal preset and opencode-go dynamic models with live search", () => {
  const availability = { codex: true, claude: true, pi: true, dsh: true };
  let state = createInitialPickerState({}, availability, "ru");
  state.modelsByAgent = {
    opencodeGo: ["deepseek-v4-flash", "deepseek-v4-pro", "glm-5.1", "kimi-k3", "qwen3.7-max"],
  };

  // Enter standard binding (cursor 2)
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "agent");

  // Select dsh (cursor 4)
  for (let i = 0; i < 4; i++) {
    state = nextState(state, { name: "down" });
  }
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "preset");

  // Select minimal preset (cursor 1 in preset menu)
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "route");
  assert.equal(state.selectedPreset, "minimal");

  // Select opencode-go (cursor 1 in route menu)
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "model");
  assert.equal(state.selectedRoute, "opencode-go");

  // Search for kimi
  for (const ch of "kimi") {
    state = nextState(state, { sequence: ch });
  }
  assert.equal(state.modelFilter, "kimi");
  const visible = renderPickerView(state);
  assert.match(visible, /> kimi-k3/u);

  // Select kimi-k3 (cursor 0)
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "reasoning");
  assert.equal(state.selectedModel, "minimal/opencode-go/kimi-k3");

  // Screen offers all 5 reasoning levels and allows selecting 'high'
  state = nextState(state, { name: "down" }); // medium
  state = nextState(state, { name: "down" }); // high
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "main");
  assert.equal(state.bindings.standard, "dsh:minimal/opencode-go/kimi-k3:high");
});

test("state machine supports custom preset, custom route, and custom model with manual input", () => {
  const availability = { codex: true, claude: true, pi: true, dsh: true };
  let state = createInitialPickerState({}, availability, "en");

  // Enter deep binding (cursor 3)
  for (let i = 0; i < 3; i++) {
    state = nextState(state, { name: "down" });
  }
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "agent");

  // Select dsh
  for (let i = 0; i < 4; i++) {
    state = nextState(state, { name: "down" });
  }
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "preset");

  // Move to custom preset (cursor 4: 0..3 presets, 4: custom preset…)
  for (let i = 0; i < 4; i++) {
    state = nextState(state, { name: "down" });
  }
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "manual_preset");

  // Submit empty -> error
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "manual_preset");
  assert.ok(state.errorMessage);

  // Type custom preset: 'my-agent'
  for (const ch of "my-agent") {
    state = nextState(state, { sequence: ch });
  }
  assert.equal(state.inputBuffer, "my-agent");
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "route");
  assert.equal(state.selectedPreset, "my-agent");

  // Move to custom route (cursor 2: 0: deepseek-official, 1: opencode-go, 2: custom…)
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "manual_route");

  // Type custom route: 'custom-zen'
  for (const ch of "custom-zen") {
    state = nextState(state, { sequence: ch });
  }
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "model");
  assert.equal(state.selectedRoute, "custom-zen");

  // For custom route, curated model list is empty, item 0 is 'custom model…'
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "manual_model");

  // Type model name 'deepseek-chat:high'
  for (const ch of "deepseek-chat:high") {
    state = nextState(state, { sequence: ch });
  }
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "main");
  assert.equal(state.bindings.deep, "dsh:my-agent/custom-zen/deepseek-chat:high");
});

test("custom model input under dsh with selected preset and route prepends them when omitted", () => {
  const availability = { codex: true, claude: true, pi: true, dsh: true };
  let state = createInitialPickerState({}, availability, "en");

  // Edit light (cursor 1)
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "return" });

  // Select dsh -> standard -> deepseek-official
  for (let i = 0; i < 4; i++) {
    state = nextState(state, { name: "down" });
  }
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "preset");
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "route");
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "model");

  // Select custom model… (cursor 2)
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "manual_model");

  // Type 'my-custom-v4' without route or reasoning
  for (const ch of "my-custom-v4") {
    state = nextState(state, { sequence: ch });
  }
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "reasoning");
  assert.equal(state.selectedModel, "standard/deepseek-official/my-custom-v4");

  // Select high (cursor 2: low, medium, high)
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "down" });
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "main");
  assert.equal(state.bindings.light, "dsh:standard/deepseek-official/my-custom-v4:high");
});

test("Esc stepwise in dsh returns through reasoning -> model -> route -> preset -> agent -> main", () => {
  const availability = { codex: true, claude: true, pi: true, dsh: true };
  let state = createInitialPickerState(
    { DEFAULT: "dsh:standard/deepseek-official/deepseek-v4-pro:medium" },
    availability,
    "en",
  );

  // Enter agent -> dsh -> preset -> route view
  state = nextState(state, { name: "return" });
  for (let i = 0; i < 3; i++) {
    state = nextState(state, { name: "down" });
  }
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "preset");
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "route");

  // Esc from route view -> back to preset -> back to agent -> back to main
  state = nextState(state, { name: "escape" });
  assert.equal(state.view, "preset");
  state = nextState(state, { name: "escape" });
  assert.equal(state.view, "agent");
  state = nextState(state, { name: "escape" });
  assert.equal(state.view, "main");
  assert.equal(state.bindings.DEFAULT, "dsh:standard/deepseek-official/deepseek-v4-pro:medium");
});

test("renderPickerView renders dsh preset, route, and manual views in English and Russian", () => {
  const availability = { codex: true, claude: true, pi: true, dsh: true };
  let state = createInitialPickerState({}, availability, "en");

  // Enter agent -> dsh -> preset view
  state = nextState(state, { name: "return" });
  for (let i = 0; i < 3; i++) {
    state = nextState(state, { name: "down" });
  }
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "preset");

  const presetEn = renderPickerView(state);
  assert.match(presetEn, /Select dsh preset for DEFAULT/u);
  assert.match(presetEn, /> standard/u);
  assert.match(presetEn, /  minimal/u);
  assert.match(presetEn, /  code/u);
  assert.match(presetEn, /  cordis/u);
  assert.match(presetEn, /  custom preset…/u);

  state.language = "ru";
  const presetRu = renderPickerView(state);
  assert.match(presetRu, /Выберите пресет dsh для DEFAULT/u);
  assert.match(presetRu, /свой пресет…/u);

  // Enter route view
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "route");

  const routeRu = renderPickerView(state);
  assert.match(routeRu, /Выберите маршрут dsh для DEFAULT/u);
  assert.match(routeRu, /свой…/u);

  state.language = "en";
  const routeEn = renderPickerView(state);
  assert.match(routeEn, /Select dsh route for DEFAULT/u);
  assert.match(routeEn, /> deepseek-official/u);
  assert.match(routeEn, /  opencode-go/u);
  assert.match(routeEn, /  custom…/u);
});

test("runModelBindingPicker falls back to manual model input with explanation when pi command fails", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  (input as any).isTTY = true;
  (input as any).setRawMode = () => {};

  const mockRunner = async () => {
    throw new Error("pi not found");
  };

  const promise = runModelBindingPicker({
    initialBindings: {},
    language: "en",
    availability: { codex: true, claude: true, pi: false, dsh: false },
    commandRunner: mockRunner as any,
    input: input as any,
    output: output as any,
  });

  // Edit DEFAULT
  input.emit("keypress", "", { name: "return" });

  // Move to pi (cursor 2: DEFAULT has no "inherit" entry) and press enter
  input.emit("keypress", "", { name: "down" });
  input.emit("keypress", "", { name: "down" });
  input.emit("keypress", "", { name: "return" });
  await new Promise((resolve) => setTimeout(resolve, 20));

  // Now on manual_model screen with error explanation!
  // Type custom model "openai/custom-gpt:high"
  for (const ch of "openai/custom-gpt:high") {
    input.emit("keypress", ch, { sequence: ch });
  }
  input.emit("keypress", "", { name: "return" });

  // Done
  for (let i = 0; i < BINDING_KEYS.length; i++) {
    input.emit("keypress", "", { name: "down" });
  }
  input.emit("keypress", "", { name: "return" });

  const result = await settledBindings(promise);
  assert.ok(result);
  assert.equal(result.DEFAULT, "pi:openai/custom-gpt:high");
});


test("initializeProject with yes=true bypasses screen and does not ask preset question", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-init-yes-"));
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(
    join(bin, "gh"),
    `#!/bin/sh
printf '%s\n' '{"nameWithOwner":"acme/widgets","defaultBranchRef":{"name":"main"}}'
`,
  );
  await chmod(join(bin, "gh"), 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath}`;

  try {
    await runCommand("git", ["init", "-b", "main"], { cwd: root });
    await writeFile(join(root, "package.json"), JSON.stringify({ scripts: {} }));

    const result = await initializeProject({
      cwd: root,
      language: "en",
      yes: true,
    });
    assert.equal(result, "created");
  } finally {
    process.env.PATH = previousPath;
  }

  const config = parseEnvConfig(
    await readFile(join(root, ".lfi", "config.env"), "utf8"),
  );
  assert.equal(config.DEFAULT_MODEL, "");
  assert.equal(config.LIGHT_MODEL, "");
  assert.equal(config.STANDARD_MODEL, "");
  assert.equal(config.DEEP_MODEL, "");
  assert.equal(config.REASONING_EFFORT, "medium");
});

const piModelState = (models: readonly string[], language: "en" | "ru" = "ru"): PickerState => {
  let state = createInitialPickerState(
    {},
    { codex: true, claude: true, pi: true, dsh: false },
    language,
  );
  state = nextState(state, { name: "return" }); // DEFAULT -> agent view
  state = { ...state, modelsByAgent: { pi: models } };
  for (let i = 0; i < 2; i++) state = nextState(state, { name: "down" }); // pi
  return nextState(state, { name: "return" }); // -> model view
};

const piModels = [
  "antigravity/claude-opus-4-6",
  "antigravity/gemini-3.1-pro",
  "antigravity/gemini-3.5-flash",
  "openai-codex/gpt-5.6-luna",
  "opencode-go/kimi-k2.7-code",
  "opencode-go/minimax-m3",
];

test("typing in the model view filters the catalog, including typos", () => {
  let state = piModelState(piModels);
  assert.equal(state.view, "model");
  assert.equal(state.modelFilter, undefined);

  for (const ch of "gemni") state = nextState(state, { sequence: ch });
  assert.equal(state.modelFilter, "gemni");
  const rendered = renderPickerView(state);
  assert.match(rendered, /Поиск: gemni/u);
  assert.match(rendered, /2\/6/u);
  assert.match(rendered, /gemini-3\.1-pro/u);
  assert.doesNotMatch(rendered, /kimi/u);
  assert.match(rendered, /своя модель…/u);
});

test("backspace shortens the search and Enter picks the filtered model", () => {
  let state = piModelState(piModels);
  for (const ch of "kimix") state = nextState(state, { sequence: ch });
  assert.equal(renderPickerView(state).includes("kimi-k2.7-code"), true);
  state = nextState(state, { name: "backspace" });
  assert.equal(state.modelFilter, "kimi");
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "reasoning");
  assert.equal(state.selectedModel, "opencode-go/kimi-k2.7-code");
});

test("a search with no matches still offers the custom-model entry", () => {
  let state = piModelState(piModels);
  for (const ch of "zzzqqq") state = nextState(state, { sequence: ch });
  const rendered = renderPickerView(state);
  assert.match(rendered, /совпадений нет/u);
  assert.match(rendered, /> своя модель…/u);
  state = nextState(state, { name: "return" });
  assert.equal(state.view, "manual_model");
  assert.equal(state.inputBuffer, "zzzqqq");
});

test("Esc clears an active search before leaving the model view", () => {
  let state = piModelState(piModels);
  for (const ch of "gpt") state = nextState(state, { sequence: ch });
  state = nextState(state, { name: "escape" });
  assert.equal(state.view, "model");
  assert.equal(state.modelFilter, undefined);
  state = nextState(state, { name: "escape" });
  assert.equal(state.view, "agent");
  state = nextState(state, { name: "escape" });
  assert.equal(state.view, "main");
});

test("the model list stays inside a viewport for large catalogs", () => {
  const many = Array.from({ length: 40 }, (_, i) => `provider/model-${i}`);
  let state = piModelState(many, "en");
  const rendered = renderPickerView(state);
  assert.match(rendered, /Search: /u);
  assert.match(rendered, /\(40\/40\)/u);
  assert.match(rendered, /…more below/u);
  assert.doesNotMatch(rendered, /…more above/u);
  assert.equal(rendered.split("\n").length <= 20, true);

  for (let i = 0; i < 30; i++) state = nextState(state, { name: "down" });
  const scrolled = renderPickerView(state);
  assert.match(scrolled, /…more above/u);
  assert.match(scrolled, /> provider\/model-30/u);
});

test("re-entering the model view starts with an empty search", () => {
  let state = piModelState(piModels);
  for (const ch of "kimi") state = nextState(state, { sequence: ch });
  state = nextState(state, { name: "escape" }); // clear search
  state = nextState(state, { name: "escape" }); // back to agent
  state = nextState(state, { name: "escape" }); // back to main
  state = nextState(state, { name: "return" });
  for (let i = 0; i < 2; i++) state = nextState(state, { name: "down" });
  state = nextState(state, { name: "return" });
  assert.equal(state.modelFilter, undefined);
});

test("the picker can bind any model from the Antigravity catalog", async () => {
  const availability = { codex: false, claude: false, pi: false, dsh: false, agy: true };
  const catalog = await prefetchAgentModels({
    availability,
    runner: async (command, args) => {
      assert.equal(command, "agy");
      assert.deepEqual(args, ["models"]);
      return {
        exitCode: 0,
        stdout: "gemini-4-neon-low\tGemini 4 Neon (Low)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n",
        stderr: "",
      };
    },
  });
  let state: PickerState = { ...createInitialPickerState({}, availability), modelsByAgent: catalog.models };
  const press = (name: string) => {
    state = nextState(state, { name });
  };
  press("return");
  press("up");
  press("return");
  assert.match(renderPickerView(state), /gemini-4-neon-low/u);
  assert.match(renderPickerView(state), /claude-opus-5-5-high/u);
  press("down");
  press("return");
  press("return");
  assert.equal(state.bindings.DEFAULT, "agy:claude-opus-5-5-high:high");
});

test("Esc cancels an Antigravity selection while its catalog is loading", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let rendered = "";
  output.on("data", (chunk: Buffer) => { rendered += chunk.toString(); });
  let finishCatalog: (catalog: AgentModelCatalog) => void = () => {};
  const catalog = new Promise<AgentModelCatalog>((resolve) => { finishCatalog = resolve; });
  const picker = runModelBindingPicker({
    initialBindings: {},
    language: "en",
    availability: { agy: true },
    preloadedModels: catalog,
    input,
    output,
  });
  const press = (name: string) => input.emit("keypress", "", { name });
  press("return");
  press("up");
  press("return");
  press("escape");
  finishCatalog({ models: { agy: ["gemini-4-neon-low"] }, errors: {} });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const visibleScreen = rendered.slice(rendered.lastIndexOf("\x1b[0J") + 4);
  input.emit("keypress", "", { name: "c", ctrl: true });
  assert.equal(await settledBindings(picker), null);
  assert.match(visibleScreen, /^LFI model bindings/u);
});

test("prefetchAgentModels returns the pi catalog and never rejects", async () => {
  const okRunner = async () => ({
    exitCode: 0,
    stdout: "provider model context\nantigravity test-model 100K\n",
    stderr: "",
  });
  const okCatalog = await prefetchAgentModels({ runner: okRunner as any });
  assert.deepEqual(okCatalog.models.pi, ["antigravity/test-model"]);
  assert.deepEqual(okCatalog.errors, {});

  const failingRunner = async () => {
    throw new Error("pi not installed");
  };
  const failed = await prefetchAgentModels({
    runner: failingRunner as any,
    language: "ru",
  });
  assert.deepEqual(failed.models.pi, []);
  assert.match(failed.errors.pi ?? "", /CLI pi не найден/u);
});

test("the picker uses the Codex catalog to bind integration and review models", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let rendered = "";
  output.on("data", (chunk: Buffer) => { rendered += chunk.toString(); });
  const calls: string[][] = [];
  const picker = runModelBindingPicker({
    initialBindings: {},
    language: "en",
    availability: { codex: true, pi: false, dsh: false },
    commandRunner: async (command, args) => {
      calls.push([command, ...args]);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ models: [
          { slug: "gpt-6.2-sol", visibility: "list" },
          { slug: "gpt-6.2-sol", visibility: "list" },
          { slug: "hidden-model", visibility: "hide" },
        ] }),
        stderr: "",
      };
    },
    input,
    output,
  });
  const press = (name: string) => input.emit("keypress", "", { name });
  for (let i = 0; i < BINDING_KEYS.indexOf("merger"); i++) press("down");
  for (const _binding of ["merger", "reviewer"]) {
    press("return");
    press("down"); // Codex, below the inherited option.
    press("return");
    await new Promise<void>((resolve) => setImmediate(resolve));
    press("return"); // First model from the installed catalog.
    press("down");
    press("down");
    press("return"); // high
    press("down");
  }
  press("down"); // Skip verifier.
  press("return");

  const bindings = await settledBindings(picker);
  assert.equal(bindings?.merger, "codex:gpt-6.2-sol:high");
  assert.equal(bindings?.reviewer, "codex:gpt-6.2-sol:high");
  assert.deepEqual(calls, [["codex", "debug", "models", "--bundled"]]);
  assert.match(rendered, /codex \(1 models\)/u);
  assert.doesNotMatch(rendered, /hidden-model/u);
});

test("the Codex picker falls back when the installed CLI cannot supply a catalog", async () => {
  for (const [exitCode, stdout] of [[1, ""], [0, "not JSON"], [0, '{"models":[]}']] as const) {
    const catalog = await prefetchAgentModels({
      availability: { codex: true, pi: false, dsh: false },
      runner: async () => ({ exitCode, stdout, stderr: "" }),
    });
    assert.deepEqual(catalog, { models: {}, errors: {} });
    assert.deepEqual(getCuratedModels("codex", catalog.models), getCuratedModels("codex"));
  }
});

test("prefetchAgentModels skips catalog commands when their CLIs are absent", async () => {
  let calls = 0;
  const runner = async () => {
    calls++;
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  const catalog = await prefetchAgentModels({
    availability: { codex: false, pi: false, dsh: false },
    runner: runner as any,
  });
  assert.deepEqual(catalog, { models: {}, errors: {} });
  assert.equal(calls, 0);
});

test("the agent view reports catalog loading and then the model count", () => {
  const availability = { codex: true, claude: true, pi: true, dsh: false };
  let state = createInitialPickerState({}, availability, "ru");
  state = nextState(state, { name: "return" });

  const loading = renderPickerView({ ...state, catalogLoading: true });
  assert.match(loading, /pi \(загружаем каталог…\)/u);

  const loaded = renderPickerView({
    ...state,
    catalogLoading: false,
    modelsByAgent: { pi: ["a/one", "a/two"] },
  });
  assert.match(loaded, /pi \(моделей: 2\)/u);
  assert.match(loaded, /codex \(доступен\)/u);

  const english = renderPickerView({
    ...state,
    language: "en",
    modelsByAgent: { pi: ["a/one", "a/two"] },
  });
  assert.match(english, /pi \(2 models\)/u);
});

test("curated catalogs name current model generations, not retired ones", () => {
  for (const agent of ["codex", "claude"] as const) {
    const models = getCuratedModels(agent);
    assert.equal(models.length > 0, true);
    assert.deepEqual(
      models.filter((model) => /^claude-3|^gpt-4/u.test(model)),
      [],
      `${agent} still offers a retired model`,
    );
  }
});
