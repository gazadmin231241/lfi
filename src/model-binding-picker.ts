import * as readline from "node:readline";

import {
  agentProviders as AGENTS,
  isAgentProvider,
  supportsReasoningEffort,
  type AgentProvider,
} from "./agent-provider.js";
import {
  isReasoningEffort,
  parseAgentModel,
  type LfiConfig,
  type ReasoningEffort,
} from "./config.js";
import { fuzzyFilter } from "./fuzzy.js";
import { type Language, localize } from "./i18n.js";
import { jsonRecord, stringField } from "./json-fields.js";
import { runCommand, type CommandOptions, type CommandResult } from "./process.js";

export const DEFAULT_PI_MODELS_TIMEOUT_MS = 20_000;
export const DEFAULT_OPENCODE_MODELS_TIMEOUT_MS = 10_000;

export const parseOpenCodeModelList = (output: string): string[] => {
  const clean = output.replace(/\u001b\[[0-9;]*[a-zA-Z]/gu, "");
  const lines = clean.split(/\r?\n/);
  const models: string[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("opencode-go/")) {
      models.push(line.slice("opencode-go/".length));
    }
  }
  return Array.from(new Set(models));
};

export interface FetchOpenCodeModelsOptions {
  timeoutMs?: number | undefined;
  runner?: (
    (
      command: string,
      args: readonly string[],
      options?: CommandOptions,
    ) => Promise<CommandResult>
  ) | undefined;
  language?: Language | undefined;
  signal?: AbortSignal | undefined;
}

export interface FetchOpenCodeModelsResult {
  ok: boolean;
  models: string[];
  error?: string;
}

export const fetchOpenCodeModels = async (
  options: FetchOpenCodeModelsOptions = {},
): Promise<FetchOpenCodeModelsResult> => {
  const runner = options.runner ?? runCommand;
  const timeoutMs = options.timeoutMs ?? DEFAULT_OPENCODE_MODELS_TIMEOUT_MS;
  const language = options.language ?? "en";

  try {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = options.signal
      ? AbortSignal.any([timeoutSignal, options.signal])
      : timeoutSignal;
    const result = await runner("opencode", ["models"], {
      signal: combinedSignal,
    });

    if (combinedSignal.aborted) {
      return {
        ok: false,
        models: [],
        error: localize(
          language,
          "opencode models timed out; enter model manually.",
          "Превышен тайм-аут opencode models; введите модель вручную.",
        ),
      };
    }

    if (result.exitCode !== 0) {
      return {
        ok: false,
        models: [],
        error: localize(
          language,
          `opencode models exited with code ${result.exitCode}; enter model manually.`,
          `Команда opencode models завершилась с кодом ${result.exitCode}; введите модель вручную.`,
        ),
      };
    }

    const models = parseOpenCodeModelList(result.stdout);
    return {
      ok: true,
      models,
    };
  } catch (err) {
    if (
      typeof err === "object" &&
      err !== null &&
      ("name" in err || "code" in err) &&
      ((err as { name?: string }).name === "AbortError" ||
        (err as { code?: string }).code === "ABORT_ERR")
    ) {
      return {
        ok: false,
        models: [],
        error: localize(
          language,
          "opencode models timed out; enter model manually.",
          "Превышен тайм-аут opencode models; введите модель вручную.",
        ),
      };
    }
    return {
      ok: false,
      models: [],
      error: localize(
        language,
        "opencode CLI is not found on host; enter model manually.",
        "CLI opencode не найден на хосте; введите модель вручную.",
      ),
    };
  }
};

export const parsePiModelList = (output: string): string[] => {
  const clean = output.replace(/\u001b\[[0-9;]*[a-zA-Z]/gu, "");
  const lines = clean.split(/\r?\n/);
  const headerIndex = lines.findIndex((line) => {
    const tokens = line.trim().split(/\s+/);
    return (
      tokens.length >= 2 &&
      tokens[0]?.toLowerCase() === "provider" &&
      tokens[1]?.toLowerCase() === "model"
    );
  });

  if (headerIndex === -1) {
    return [];
  }

  const models: string[] = [];
  for (let i = headerIndex + 1; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;
    if (line.startsWith("-") || line.startsWith("=")) continue;
    const tokens = line.split(/\s+/);
    if (tokens.length >= 2) {
      const provider = tokens[0];
      const model = tokens[1];
      if (provider && model) {
        models.push(`${provider}/${model}`);
      }
    }
  }

  return Array.from(new Set(models));
};

export interface FetchPiModelsOptions {
  timeoutMs?: number | undefined;
  runner?: (
    (
      command: string,
      args: readonly string[],
      options?: CommandOptions,
    ) => Promise<CommandResult>
  ) | undefined;
  language?: Language | undefined;
  signal?: AbortSignal | undefined;
}

export interface FetchPiModelsResult {
  ok: boolean;
  models: string[];
  error?: string;
}

export const fetchPiModels = async (
  options: FetchPiModelsOptions = {},
): Promise<FetchPiModelsResult> => {
  const runner = options.runner ?? runCommand;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PI_MODELS_TIMEOUT_MS;
  const language = options.language ?? "en";

  try {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = options.signal
      ? AbortSignal.any([timeoutSignal, options.signal])
      : timeoutSignal;
    let result: CommandResult;
    result = await runner("pi", ["--list-models"], {
      signal: combinedSignal,
    });

    if (combinedSignal.aborted) {
      return {
        ok: false,
        models: [],
        error: localize(
          language,
          "pi --list-models timed out; enter model manually.",
          "Превышен тайм-аут pi --list-models; введите модель вручную.",
        ),
      };
    }

    if (result.exitCode !== 0) {
      return {
        ok: false,
        models: [],
        error: localize(
          language,
          `pi --list-models exited with code ${result.exitCode}; enter model manually.`,
          `Команда pi --list-models завершилась с кодом ${result.exitCode}; введите модель вручную.`,
        ),
      };
    }

    const models = parsePiModelList(result.stdout);
    if (models.length === 0) {
      return {
        ok: false,
        models: [],
        error: localize(
          language,
          "No models found in pi output; enter model manually.",
          "Каталог моделей pi пуст или не распознан; введите модель вручную.",
        ),
      };
    }

    return {
      ok: true,
      models,
    };
  } catch (err) {
    if (
      typeof err === "object" &&
      err !== null &&
      ("name" in err || "code" in err) &&
      ((err as { name?: string }).name === "AbortError" ||
        (err as { code?: string }).code === "ABORT_ERR")
    ) {
      return {
        ok: false,
        models: [],
        error: localize(
          language,
          "pi --list-models timed out; enter model manually.",
          "Превышен тайм-аут pi --list-models; введите модель вручную.",
        ),
      };
    }
    return {
      ok: false,
      models: [],
      error: localize(
        language,
        "pi CLI is not found on host; enter model manually.",
        "CLI pi не найден на хосте; введите модель вручную.",
      ),
    };
  }
};

export interface AgentModelCatalog {
  models: Partial<Record<AgentProvider, readonly string[]>> & {
    opencodeGo?: readonly string[];
  };
  errors: Partial<Record<AgentProvider, string>> & {
    opencodeGo?: string;
  };
}

export interface PrefetchModelsOptions extends FetchPiModelsOptions {
  availability?: Partial<Record<AgentProvider, boolean>> | undefined;
}

// Read the installed binary's picker catalog without refreshing it over the network.
const loadCodexModels = async (options: PrefetchModelsOptions): Promise<string[]> => {
  const timeout = AbortSignal.timeout(5_000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  try {
    const result = await (options.runner ?? runCommand)(
      "codex",
      ["debug", "models", "--bundled"],
      { signal },
    );
    if (result.exitCode !== 0 || signal.aborted) return [];

    const models = jsonRecord(JSON.parse(result.stdout))?.models;
    if (!Array.isArray(models)) return [];
    const slugs = new Set<string>();
    for (const entry of models) {
      const model = jsonRecord(entry);
      if (model?.visibility !== "list") continue;
      const slug = stringField(model, "slug");
      if (slug) slugs.add(slug);
    }
    return [...slugs];
  } catch {
    return [];
  }
};

const agyCatalogError = (language: Language): string => localize(
  language,
  "Could not load agy models; enter the model manually.",
  "Не удалось загрузить каталог agy. Введите модель вручную.",
);

const loadAgyModels = async (options: PrefetchModelsOptions): Promise<string[]> => {
  const timeout = AbortSignal.timeout(10_000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  const result = await (options.runner ?? runCommand)("agy", ["models"], { signal })
    .catch(() => undefined);
  if (!result || result.exitCode !== 0 || signal.aborted) return [];
  // `agy models` writes one tab-separated slug and display name per line.
  const slugs = new Set<string>();
  for (const line of result.stdout.split(/\r?\n/u)) {
    const [slug, name] = line.split("\t", 2);
    if (slug && name && /^[\w.-]+$/u.test(slug)) slugs.add(slug);
  }
  return [...slugs];
};

/**
 * Loads model catalogs from Codex, pi, agy, and opencode for the picker.
 * Codex uses its curated list if the installed CLI can't provide a catalog.
 * Never rejects. Providers that report a failure surface it in `errors`.
 */
export const prefetchAgentModels = async (
  options: PrefetchModelsOptions = {},
): Promise<AgentModelCatalog> => {
  const availability = options.availability;
  const catalog: AgentModelCatalog = { models: {}, errors: {} };

  const tasks: Promise<void>[] = [];

  if (availability?.codex !== false) {
    tasks.push((async () => {
      const models = await loadCodexModels(options);
      if (models.length > 0) catalog.models.codex = models;
    })());
  }

  if (!availability || availability.pi !== false) {
    tasks.push((async () => {
      const { availability: _ignored, ...fetchOptions } = options;
      const result = await fetchPiModels(fetchOptions);
      catalog.models.pi = result.models;
      if (!result.ok && result.error) catalog.errors.pi = result.error;
    })());
  }

  if (!availability || availability.dsh !== false) {
    tasks.push((async () => {
      const result = await fetchOpenCodeModels({
        runner: options.runner,
        language: options.language,
        signal: options.signal,
      });
      if (result.ok && result.models.length > 0) {
        catalog.models.opencodeGo = result.models;
      } else if (!result.ok && result.error) {
        catalog.errors.opencodeGo = result.error;
      }
    })());
  }

  if (availability?.agy) {
    tasks.push((async () => {
      const models = await loadAgyModels(options);
      catalog.models.agy = models;
      if (models.length === 0) catalog.errors.agy = agyCatalogError(options.language ?? "en");
    })());
  }

  await Promise.all(tasks);
  return catalog;
};

export type BindingKey =
  | "DEFAULT"
  | "light"
  | "standard"
  | "deep"
  | "merger"
  | "reviewer"
  | "verifier";

export const BINDING_KEYS: readonly BindingKey[] = [
  "DEFAULT",
  "light",
  "standard",
  "deep",
  "merger",
  "reviewer",
  "verifier",
] as const;

export type ModelBindings = Record<BindingKey, string>;

export interface ResolvedBinding {
  // "task" marks a binding that follows whatever model the task itself runs on.
  inheritedFrom: BindingKey | "task" | null;
  resolved: string;
}

export const resolveBindingInheritance = (
  bindings: ModelBindings,
  key: BindingKey,
  language: Language = "en",
): ResolvedBinding => {
  const explicit = bindings[key];
  if (explicit) {
    return { inheritedFrom: null, resolved: explicit };
  }

  if (key === "DEFAULT") {
    return { inheritedFrom: null, resolved: "codex::medium" };
  }

  if (key === "reviewer") {
    return {
      inheritedFrom: "task",
      resolved: localize(language, "same as task worker", "та же, что у задачи"),
    };
  }

  // Verification only re-checks findings review already stated, so it follows
  // the reviewer unless a project points it at a cheaper model of its own.
  if (key === "verifier") {
    const reviewerExplicit = bindings.reviewer;
    if (reviewerExplicit) {
      return { inheritedFrom: "reviewer", resolved: reviewerExplicit };
    }
    return {
      inheritedFrom: "reviewer",
      resolved: localize(language, "same as task worker", "та же, что у задачи"),
    };
  }

  if (key === "merger") {
    const standardExplicit = bindings.standard;
    if (standardExplicit) {
      return { inheritedFrom: "standard", resolved: standardExplicit };
    }
    const parent = resolveBindingInheritance(bindings, "DEFAULT", language);
    return { inheritedFrom: "standard", resolved: parent.resolved };
  }

  // light, standard, deep inherit from DEFAULT
  const parent = resolveBindingInheritance(bindings, "DEFAULT", language);
  return { inheritedFrom: "DEFAULT", resolved: parent.resolved };
};

export const getInheritOptionLabel = (
  key: BindingKey,
  bindings: ModelBindings,
  language: Language,
): string => {
  if (key === "reviewer") {
    return localize(
      language,
      "— Same model that worked on the task —",
      "— Та же модель, что выполняла задачу —",
    );
  }
  if (key === "verifier") {
    const reviewerModel = resolveBindingInheritance(
      bindings,
      "reviewer",
      language,
    ).resolved;
    return localize(
      language,
      `— Same as reviewer (${reviewerModel}) —`,
      `— Как у ревьюера (${reviewerModel}) —`,
    );
  }
  if (key === "merger") {
    const parentKey = bindings.standard ? "standard" : "DEFAULT";
    const parentModel = resolveBindingInheritance(bindings, parentKey, language).resolved;
    return localize(
      language,
      `— Same as ${parentKey} (${parentModel}) —`,
      `— Как в ${parentKey} (${parentModel}) —`,
    );
  }
  const defaultModel = resolveBindingInheritance(bindings, "DEFAULT", language).resolved;
  return localize(
    language,
    `— Base DEFAULT (${defaultModel}) —`,
    `— Базовая DEFAULT (${defaultModel}) —`,
  );
};

export const formatBindingLine = (
  key: BindingKey,
  bindings: ModelBindings,
  language: Language,
  isSelected: boolean,
): string => {
  const prefix = isSelected ? "> " : "  ";
  const paddedKey = key.padEnd(10, " ");
  const resolved = resolveBindingInheritance(bindings, key, language);
  if (resolved.inheritedFrom) {
    const inheritLabel = resolved.inheritedFrom === "task"
      ? localize(language, "same as task model", "модель задачи")
      : localize(
          language,
          `inherits ${resolved.inheritedFrom}`,
          `наследует ${resolved.inheritedFrom}`,
        );
    return `${prefix}${paddedKey}(${inheritLabel}) ${resolved.resolved}`;
  }
  return `${prefix}${paddedKey}${resolved.resolved}`;
};

export const DSH_PRESETS: readonly string[] = [
  "standard",
  "minimal",
  "code",
  "cordis",
] as const;

export const formatDshPresetHint = (preset: string, language: Language): string => {
  switch (preset) {
    case "standard":
      return localize(
        language,
        "full agent: bash, fs, web, skills, subagents",
        "полный агент: bash, файлы, веб, скиллы, субагенты",
      );
    case "minimal":
      return localize(
        language,
        "bash + str_replace_editor, no skills",
        "bash + str_replace_editor, без скиллов",
      );
    case "code":
      return localize(
        language,
        "Code Mode: multi-step TypeScript scripts",
        "Code Mode: TypeScript-скрипты для действий",
      );
    case "cordis":
      return localize(
        language,
        "preset authoring & self-modification",
        "создание и редактирование пресетов",
      );
    default:
      return "";
  }
};

export const DSH_ROUTES: readonly string[] = [
  "deepseek-official",
  "opencode-go",
] as const;

export const getCuratedRoutes = (agent: AgentProvider): readonly string[] =>
  agent === "dsh" ? DSH_ROUTES : [];

/**
 * Fallback catalogs when a CLI catalog is unavailable. Aliases are listed
 * ahead of full IDs because they keep pointing at the current release.
 */
const curatedModelsByAgent: Record<AgentProvider, readonly string[]> = {
  codex: [
    "gpt-5.6-luna",
    "gpt-5.6-terra",
    "gpt-5.6-sol",
    "gpt-5.5",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.3-codex-spark",
  ],
  claude: [
    "opus",
    "sonnet",
    "fable",
    "haiku",
    "claude-opus-5-5",
    "claude-opus-5",
    "claude-sonnet-5",
    "claude-fable-5",
    "claude-haiku-4-5-20251001",
  ],
  pi: [],
  dsh: [],
  agy: [],
};

const dshCuratedModelsByRoute: Record<string, readonly string[]> = {
  "deepseek-official": ["deepseek-v4-pro", "deepseek-v4-flash"],
  "opencode-go": [
    "deepseek-v4-pro",
    "deepseek-v4-flash",
    "glm-5.1",
    "kimi-k3",
    "qwen3.7-max",
  ],
};

export const getCuratedModels = (
  agent: AgentProvider | undefined,
  routeOrModels?: string | (Partial<Record<AgentProvider, readonly string[]>> & { opencodeGo?: readonly string[] }),
  modelsByAgent?: Partial<Record<AgentProvider, readonly string[]>> & { opencodeGo?: readonly string[] },
): readonly string[] => {
  if (!agent) return [];
  const models = typeof routeOrModels === "object" ? routeOrModels : modelsByAgent;
  const route = typeof routeOrModels === "string" ? routeOrModels : undefined;

  if (agent === "dsh") {
    if (route === "opencode-go" && models?.opencodeGo && models.opencodeGo.length > 0) {
      return models.opencodeGo;
    }
    if (route && dshCuratedModelsByRoute[route]) {
      return dshCuratedModelsByRoute[route];
    }
    return [];
  }
  if (models?.[agent]) {
    return models[agent]!;
  }
  return curatedModelsByAgent[agent] ?? [];
};

export const MAX_VISIBLE_MODELS = 12;

/**
 * Models shown in the "model" view: the curated/discovered catalog narrowed by
 * the typed search query (partial and misspelled input both match).
 */
export const getVisibleModels = (state: PickerState): readonly string[] => {
  const curated = getCuratedModels(
    state.selectedAgent,
    state.selectedRoute,
    state.modelsByAgent,
  );
  const query = state.modelFilter ?? "";
  return query ? fuzzyFilter(curated, query) : curated;
};

/**
 * Window of list indices to render so a long catalog stays inside the screen.
 * The custom-model entry sits at index `total`, always rendered separately.
 */
export const modelViewport = (
  total: number,
  cursor: number,
  size: number = MAX_VISIBLE_MODELS,
): { start: number; end: number } => {
  if (total <= size) return { start: 0, end: total };
  const half = Math.floor(size / 2);
  const start = Math.min(Math.max(cursor - half, 0), total - size);
  return { start, end: start + size };
};

const allReasoningEfforts: readonly ReasoningEffort[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
];

export const getAvailableReasoning = (
  agent: AgentProvider,
): readonly ReasoningEffort[] =>
  allReasoningEfforts.filter((effort) => supportsReasoningEffort(agent, effort));

const initialReasoningIndex = (agent: AgentProvider | undefined, model: string): number => {
  if (agent !== "agy") return 0;
  const suffix = model.split("-").at(-1) ?? "";
  return isReasoningEffort(suffix) ? Math.max(0, getAvailableReasoning(agent).indexOf(suffix)) : 0;
};

export type PickerView =
  | "main"
  | "agent"
  | "preset"
  | "manual_preset"
  | "route"
  | "manual_route"
  | "model"
  | "manual_model"
  | "reasoning";

export interface PickerKeyInput {
  name?: string | undefined;
  sequence?: string | undefined;
  ctrl?: boolean | undefined;
}

export interface PickerState {
  view: PickerView;
  cursor: number;
  bindings: ModelBindings;
  availability: Partial<Record<AgentProvider, boolean>>;
  language: Language;
  editingBinding?: BindingKey | undefined;
  selectedAgent?: AgentProvider | undefined;
  selectedPreset?: string | undefined;
  selectedRoute?: string | undefined;
  selectedModel?: string | undefined;
  inputBuffer?: string | undefined;
  errorMessage?: string | undefined;
  modelsByAgent?: (Partial<Record<AgentProvider, readonly string[]>> & { opencodeGo?: readonly string[] }) | undefined;
  modelFilter?: string | undefined;
  catalogLoading?: boolean | undefined;
}

export type PickerKeyResult =
  | { type: "continue"; state: PickerState }
  | { type: "done"; bindings: ModelBindings }
  | { type: "cancel" };

const loadsModelCatalog = (agent: AgentProvider): boolean =>
  agent === "codex" || agent === "pi" || agent === "dsh" || agent === "agy";

export const applyBindingsToConfig = (
  config: LfiConfig,
  bindings: ModelBindings,
): LfiConfig => {
  const parseReasoning = (
    value: string | undefined,
  ): ReasoningEffort | undefined => {
    if (!value) return undefined;
    try {
      return parseAgentModel(value).reasoning;
    } catch {
      return undefined;
    }
  };

  const defaultReasoning =
    parseReasoning(bindings.DEFAULT) ?? config.REASONING_EFFORT ?? "medium";
  const standardReasoning =
    parseReasoning(bindings.standard) ?? defaultReasoning;
  const mergerReasoning =
    parseReasoning(bindings.merger) ?? standardReasoning;
  const reviewerReasoning =
    parseReasoning(bindings.reviewer) ?? standardReasoning;
  const verifierReasoning =
    parseReasoning(bindings.verifier) ?? reviewerReasoning;

  return {
    ...config,
    DEFAULT_MODEL: bindings.DEFAULT,
    LIGHT_MODEL: bindings.light,
    STANDARD_MODEL: bindings.standard,
    DEEP_MODEL: bindings.deep,
    MERGER_MODEL: bindings.merger,
    REVIEWER_MODEL: bindings.reviewer,
    VERIFIER_MODEL: bindings.verifier,
    REASONING_EFFORT: standardReasoning,
    MERGER_REASONING_EFFORT: mergerReasoning,
    REVIEWER_REASONING_EFFORT: reviewerReasoning,
    VERIFIER_REASONING_EFFORT: verifierReasoning,
  };
};

export const createInitialPickerState = (
  initialBindings: Partial<ModelBindings>,
  availability: Partial<Record<AgentProvider, boolean>>,
  language: Language = "en",
): PickerState => ({
  view: "main",
  cursor: 0,
  bindings: {
    DEFAULT: initialBindings.DEFAULT ?? "",
    light: initialBindings.light ?? "",
    standard: initialBindings.standard ?? "",
    deep: initialBindings.deep ?? "",
    merger: initialBindings.merger ?? "",
    reviewer: initialBindings.reviewer ?? "",
    verifier: initialBindings.verifier ?? "",
  },
  availability,
  language,
});

export const handlePickerKey = (
  state: PickerState,
  key: PickerKeyInput,
): PickerKeyResult => {
  if (key.ctrl && key.name === "c") {
    return { type: "cancel" };
  }

  switch (state.view) {
    case "main": {
      // One row per binding, plus a trailing "done" row.
      const maxIndex = BINDING_KEYS.length;
      if (key.name === "up") {
        return {
          type: "continue",
          state: {
            ...state,
            cursor: state.cursor > 0 ? state.cursor - 1 : maxIndex,
          },
        };
      }
      if (key.name === "down") {
        return {
          type: "continue",
          state: {
            ...state,
            cursor: state.cursor < maxIndex ? state.cursor + 1 : 0,
          },
        };
      }
      if (key.name === "return" || key.name === "enter") {
        if (state.cursor === BINDING_KEYS.length) {
          return { type: "done", bindings: { ...state.bindings } };
        }
        const editingBinding = BINDING_KEYS[state.cursor];
        return {
          type: "continue",
          state: {
            ...state,
            view: "agent",
            cursor: 0,
            editingBinding,
            selectedAgent: undefined,
            selectedRoute: undefined,
            selectedModel: undefined,
            inputBuffer: undefined,
            errorMessage: undefined,
          },
        };
      }
      if (key.name === "escape" || key.sequence === "q") {
        return { type: "cancel" };
      }
      return { type: "continue", state };
    }

    case "agent": {
      const editingKey = state.editingBinding ?? "DEFAULT";
      const hasInherit = editingKey !== "DEFAULT";
      const maxIndex = hasInherit ? AGENTS.length : AGENTS.length - 1;
      if (key.name === "up") {
        return {
          type: "continue",
          state: {
            ...state,
            cursor: state.cursor > 0 ? state.cursor - 1 : maxIndex,
          },
        };
      }
      if (key.name === "down") {
        return {
          type: "continue",
          state: {
            ...state,
            cursor: state.cursor < maxIndex ? state.cursor + 1 : 0,
          },
        };
      }
      if (key.name === "return" || key.name === "enter") {
        if (hasInherit && state.cursor === 0) {
          // Inherit -> clear binding
          const bindingIndex = BINDING_KEYS.indexOf(editingKey);
          return {
            type: "continue",
            state: {
              ...state,
              view: "main",
              cursor: bindingIndex >= 0 ? bindingIndex : 0,
              bindings: {
                ...state.bindings,
                [editingKey]: "",
              },
              editingBinding: undefined,
            },
          };
        }
        const selectedAgent = hasInherit
          ? AGENTS[state.cursor - 1]
          : AGENTS[state.cursor];
        if (selectedAgent === "dsh") {
          return {
            type: "continue",
            state: {
              ...state,
              view: "preset",
              cursor: 0,
              selectedAgent,
              selectedPreset: undefined,
              selectedRoute: undefined,
            },
          };
        }
        const models = getCuratedModels(selectedAgent, undefined, state.modelsByAgent);
        if ((selectedAgent === "pi" || selectedAgent === "agy") && models.length === 0) {
          return {
            type: "continue",
            state: {
              ...state,
              view: "manual_model",
              cursor: 0,
              selectedAgent,
              selectedRoute: undefined,
              inputBuffer: "",
              errorMessage: selectedAgent === "agy"
                ? agyCatalogError(state.language)
                : state.errorMessage ??
                localize(
                  state.language,
                  "pi CLI is not found on host; enter model manually.",
                  "CLI pi не найден на хосте; введите модель вручную.",
                ),
            },
          };
        }
        return {
          type: "continue",
          state: {
            ...state,
            view: "model",
            modelFilter: undefined,
            cursor: 0,
            selectedAgent,
            selectedRoute: undefined,
            errorMessage: undefined,
          },
        };
      }
      if (key.name === "escape") {
        const bindingIndex = BINDING_KEYS.indexOf(editingKey);
        return {
          type: "continue",
          state: {
            ...state,
            view: "main",
            cursor: bindingIndex >= 0 ? bindingIndex : 0,
            editingBinding: undefined,
            selectedAgent: undefined,
            selectedPreset: undefined,
            selectedRoute: undefined,
          },
        };
      }
      return { type: "continue", state };
    }

    case "preset": {
      const editingKey = state.editingBinding ?? "DEFAULT";
      const maxIndex = DSH_PRESETS.length; // 0..3: standard, minimal, code, cordis, 4: custom
      if (key.name === "up") {
        return {
          type: "continue",
          state: {
            ...state,
            cursor: state.cursor > 0 ? state.cursor - 1 : maxIndex,
          },
        };
      }
      if (key.name === "down") {
        return {
          type: "continue",
          state: {
            ...state,
            cursor: state.cursor < maxIndex ? state.cursor + 1 : 0,
          },
        };
      }
      if (key.name === "return" || key.name === "enter") {
        if (state.cursor === DSH_PRESETS.length) {
          return {
            type: "continue",
            state: {
              ...state,
              view: "manual_preset",
              cursor: 0,
              inputBuffer: "",
              errorMessage: undefined,
            },
          };
        }
        const selectedPreset = DSH_PRESETS[state.cursor];
        return {
          type: "continue",
          state: {
            ...state,
            view: "route",
            cursor: 0,
            selectedPreset,
            selectedRoute: undefined,
          },
        };
      }
      if (key.name === "escape") {
        const agentIndex = editingKey === "DEFAULT"
          ? AGENTS.indexOf("dsh")
          : AGENTS.indexOf("dsh") + 1;
        return {
          type: "continue",
          state: {
            ...state,
            view: "agent",
            cursor: agentIndex >= 0 ? agentIndex : 0,
            selectedAgent: undefined,
            selectedPreset: undefined,
            selectedRoute: undefined,
          },
        };
      }
      return { type: "continue", state };
    }

    case "manual_preset": {
      if (key.name === "escape") {
        return {
          type: "continue",
          state: {
            ...state,
            view: "preset",
            cursor: DSH_PRESETS.length,
            inputBuffer: undefined,
            errorMessage: undefined,
          },
        };
      }
      if (key.name === "backspace") {
        const current = state.inputBuffer ?? "";
        return {
          type: "continue",
          state: {
            ...state,
            inputBuffer: current.slice(0, -1),
            errorMessage: undefined,
          },
        };
      }
      if (key.name === "return" || key.name === "enter") {
        const input = (state.inputBuffer ?? "").trim();
        if (!input) {
          return {
            type: "continue",
            state: {
              ...state,
              errorMessage: localize(
                state.language,
                "Preset name cannot be empty.",
                "Имя пресета не может быть пустым.",
              ),
            },
          };
        }
        return {
          type: "continue",
          state: {
            ...state,
            view: "route",
            cursor: 0,
            selectedPreset: input,
            inputBuffer: undefined,
            errorMessage: undefined,
          },
        };
      }
      if (key.sequence && key.sequence.length === 1 && !key.ctrl) {
        return {
          type: "continue",
          state: {
            ...state,
            inputBuffer: (state.inputBuffer ?? "") + key.sequence,
            errorMessage: undefined,
          },
        };
      }
      return { type: "continue", state };
    }

    case "route": {
      const editingKey = state.editingBinding ?? "DEFAULT";
      const maxIndex = DSH_ROUTES.length; // 0..DSH_ROUTES.length - 1: routes, DSH_ROUTES.length: custom
      if (key.name === "up") {
        return {
          type: "continue",
          state: {
            ...state,
            cursor: state.cursor > 0 ? state.cursor - 1 : maxIndex,
          },
        };
      }
      if (key.name === "down") {
        return {
          type: "continue",
          state: {
            ...state,
            cursor: state.cursor < maxIndex ? state.cursor + 1 : 0,
          },
        };
      }
      if (key.name === "return" || key.name === "enter") {
        if (state.cursor === DSH_ROUTES.length) {
          // Custom route
          return {
            type: "continue",
            state: {
              ...state,
              view: "manual_route",
              cursor: 0,
              inputBuffer: "",
              errorMessage: undefined,
            },
          };
        }
        const selectedRoute = DSH_ROUTES[state.cursor];
        return {
          type: "continue",
          state: {
            ...state,
            view: "model",
            modelFilter: undefined,
            cursor: 0,
            selectedRoute,
          },
        };
      }
      if (key.name === "escape") {
        const presetIndex = state.selectedPreset
          ? (DSH_PRESETS as readonly string[]).indexOf(state.selectedPreset)
          : 0;
        return {
          type: "continue",
          state: {
            ...state,
            view: "preset",
            cursor: presetIndex >= 0 ? presetIndex : DSH_PRESETS.length,
            selectedRoute: undefined,
          },
        };
      }
      return { type: "continue", state };
    }

    case "manual_route": {
      const editingKey = state.editingBinding ?? "DEFAULT";
      if (key.name === "escape") {
        return {
          type: "continue",
          state: {
            ...state,
            view: "route",
            cursor: DSH_ROUTES.length,
            inputBuffer: undefined,
            errorMessage: undefined,
          },
        };
      }
      if (key.name === "backspace") {
        const current = state.inputBuffer ?? "";
        return {
          type: "continue",
          state: {
            ...state,
            inputBuffer: current.slice(0, -1),
            errorMessage: undefined,
          },
        };
      }
      if (key.name === "return" || key.name === "enter") {
        const input = (state.inputBuffer ?? "").trim();
        if (!input) {
          return {
            type: "continue",
            state: {
              ...state,
              errorMessage: localize(
                state.language,
                "Route cannot be empty.",
                "Маршрут не может быть пустым.",
              ),
            },
          };
        }
        return {
          type: "continue",
          state: {
            ...state,
            view: "model",
            modelFilter: undefined,
            cursor: 0,
            selectedRoute: input,
            inputBuffer: undefined,
            errorMessage: undefined,
          },
        };
      }
      if (key.sequence && key.sequence.length === 1 && !key.ctrl) {
        return {
          type: "continue",
          state: {
            ...state,
            inputBuffer: (state.inputBuffer ?? "") + key.sequence,
            errorMessage: undefined,
          },
        };
      }
      return { type: "continue", state };
    }

    case "model": {
      const agent = state.selectedAgent ?? "codex";
      const editingKey = state.editingBinding ?? "DEFAULT";
      const curated = getVisibleModels(state);
      const maxIndex = curated.length; // 0..curated.length - 1: curated, curated.length: custom
      if (key.name === "up") {
        return {
          type: "continue",
          state: {
            ...state,
            cursor: state.cursor > 0 ? state.cursor - 1 : maxIndex,
          },
        };
      }
      if (key.name === "down") {
        return {
          type: "continue",
          state: {
            ...state,
            cursor: state.cursor < maxIndex ? state.cursor + 1 : 0,
          },
        };
      }
      if (key.name === "return" || key.name === "enter") {
        if (state.cursor === curated.length) {
          // Custom model: carry the typed search over as a starting point.
          return {
            type: "continue",
            state: {
              ...state,
              view: "manual_model",
              cursor: 0,
              inputBuffer: state.modelFilter ?? "",
              modelFilter: undefined,
              errorMessage: undefined,
            },
          };
        }
        const modelName = curated[state.cursor] ?? "";
        const selectedModel =
          agent === "dsh" && state.selectedRoute
            ? `${state.selectedPreset ?? "standard"}/${state.selectedRoute}/${modelName}`
            : agent === "dsh"
              ? `${state.selectedPreset ?? "standard"}/${modelName}`
              : modelName;
        return {
          type: "continue",
          state: {
            ...state,
            view: "reasoning",
            cursor: initialReasoningIndex(agent, selectedModel),
            selectedModel,
          },
        };
      }
      if (key.name === "escape") {
        // First Esc clears an active search, a second one leaves the view.
        if (state.modelFilter) {
          return {
            type: "continue",
            state: { ...state, modelFilter: undefined, cursor: 0 },
          };
        }
        if (agent === "dsh") {
          const routeIndex = state.selectedRoute
            ? (DSH_ROUTES as readonly string[]).indexOf(state.selectedRoute)
            : 0;
          return {
            type: "continue",
            state: {
              ...state,
              view: "route",
              cursor: routeIndex >= 0 ? routeIndex : DSH_ROUTES.length,
              selectedRoute: undefined,
              modelFilter: undefined,
            },
          };
        }
        const agentIndex = editingKey === "DEFAULT"
          ? AGENTS.indexOf(agent)
          : AGENTS.indexOf(agent) + 1;
        return {
          type: "continue",
          state: {
            ...state,
            view: "agent",
            cursor: agentIndex >= 0 ? agentIndex : 0,
            selectedAgent: undefined,
            selectedRoute: undefined,
            modelFilter: undefined,
          },
        };
      }
      if (key.name === "backspace") {
        const query = (state.modelFilter ?? "").slice(0, -1);
        return {
          type: "continue",
          state: { ...state, modelFilter: query || undefined, cursor: 0 },
        };
      }
      if (
        key.sequence &&
        key.sequence.length === 1 &&
        !key.ctrl &&
        key.sequence >= " "
      ) {
        return {
          type: "continue",
          state: {
            ...state,
            modelFilter: (state.modelFilter ?? "") + key.sequence,
            cursor: 0,
          },
        };
      }
      return { type: "continue", state };
    }

    case "manual_model": {
      const agent = state.selectedAgent ?? "codex";
      const editingKey = state.editingBinding ?? "DEFAULT";
      if (key.name === "escape") {
        const curated = getCuratedModels(agent, state.selectedRoute, state.modelsByAgent);
        if (curated.length > 0) {
          return {
            type: "continue",
            state: {
              ...state,
              view: "model",
              cursor: curated.length,
              inputBuffer: undefined,
              errorMessage: undefined,
            },
          };
        }
        if (agent === "dsh") {
          const routeIndex = state.selectedRoute
            ? (DSH_ROUTES as readonly string[]).indexOf(state.selectedRoute)
            : 0;
          return {
            type: "continue",
            state: {
              ...state,
              view: "route",
              cursor: routeIndex >= 0 ? routeIndex : DSH_ROUTES.length,
              selectedRoute: undefined,
              inputBuffer: undefined,
              errorMessage: undefined,
            },
          };
        }
        const agentIndex = editingKey === "DEFAULT"
          ? AGENTS.indexOf(agent)
          : AGENTS.indexOf(agent) + 1;
        return {
          type: "continue",
          state: {
            ...state,
            view: "agent",
            cursor: agentIndex >= 0 ? agentIndex : 0,
            selectedAgent: undefined,
            selectedRoute: undefined,
            inputBuffer: undefined,
            errorMessage: undefined,
          },
        };
      }
      if (key.name === "backspace") {
        const current = state.inputBuffer ?? "";
        return {
          type: "continue",
          state: {
            ...state,
            inputBuffer: current.slice(0, -1),
            errorMessage: undefined,
          },
        };
      }
      if (key.name === "return" || key.name === "enter") {
        const input = (state.inputBuffer ?? "").trim();
        if (!input) {
          return {
            type: "continue",
            state: {
              ...state,
              errorMessage: localize(
                state.language,
                "Model cannot be empty.",
                "Модель не может быть пустой.",
              ),
            },
          };
        }
        try {
          let candidate: string;
          if (agent === "dsh") {
            if (input.startsWith("dsh:")) {
              candidate = input;
            } else if (input.includes("/")) {
              candidate = `dsh:${input}`;
            } else if (state.selectedPreset && state.selectedRoute) {
              candidate = `dsh:${state.selectedPreset}/${state.selectedRoute}/${input}`;
            } else if (state.selectedPreset) {
              candidate = `dsh:${state.selectedPreset}/${input}`;
            } else if (state.selectedRoute) {
              candidate = `dsh:standard/${state.selectedRoute}/${input}`;
            } else {
              candidate = `dsh:${input}`;
            }
          } else if (input.includes(":") && isAgentProvider(input.slice(0, input.indexOf(":")))) {
            candidate = input;
          } else {
            candidate = `${agent}:${input}`;
          }
          const parsed = parseAgentModel(candidate);
          if (!supportsReasoningEffort(parsed.agent, parsed.reasoning)) {
            return {
              type: "continue",
              state: {
                ...state,
                errorMessage: localize(
                  state.language,
                  `Agent ${parsed.agent} cannot honour reasoning=${parsed.reasoning}.`,
                  `Агент ${parsed.agent} не поддерживает reasoning=${parsed.reasoning}.`,
                ),
              },
            };
          }
          const lastColon = input.lastIndexOf(":");
          const possibleReasoning =
            lastColon >= 0 ? input.slice(lastColon + 1) : "";
          if (isReasoningEffort(possibleReasoning)) {
            const bindingIndex = BINDING_KEYS.indexOf(editingKey);
            return {
              type: "continue",
              state: {
                ...state,
                view: "main",
                cursor: bindingIndex >= 0 ? bindingIndex : 0,
                bindings: {
                  ...state.bindings,
                  [editingKey]: `${parsed.agent}:${parsed.model}:${parsed.reasoning}`,
                },
                editingBinding: undefined,
                selectedAgent: undefined,
                selectedRoute: undefined,
                inputBuffer: undefined,
                errorMessage: undefined,
              },
            };
          }
          return {
            type: "continue",
            state: {
              ...state,
              view: "reasoning",
              cursor: initialReasoningIndex(parsed.agent, parsed.model),
              selectedAgent: parsed.agent,
              selectedModel: parsed.model,
              inputBuffer: undefined,
              errorMessage: undefined,
            },
          };
        } catch (err) {
          return {
            type: "continue",
            state: {
              ...state,
              errorMessage: err instanceof Error ? err.message : String(err),
            },
          };
        }
      }
      if (key.sequence && key.sequence.length === 1 && !key.ctrl) {
        return {
          type: "continue",
          state: {
            ...state,
            inputBuffer: (state.inputBuffer ?? "") + key.sequence,
            errorMessage: undefined,
          },
        };
      }
      return { type: "continue", state };
    }

    case "reasoning": {
      const agent = state.selectedAgent ?? "codex";
      const model = state.selectedModel ?? "";
      const editingKey = state.editingBinding ?? "DEFAULT";
      const available = getAvailableReasoning(agent);
      const maxIndex = available.length - 1;
      if (key.name === "up") {
        return {
          type: "continue",
          state: {
            ...state,
            cursor: state.cursor > 0 ? state.cursor - 1 : maxIndex,
          },
        };
      }
      if (key.name === "down") {
        return {
          type: "continue",
          state: {
            ...state,
            cursor: state.cursor < maxIndex ? state.cursor + 1 : 0,
          },
        };
      }
      if (key.name === "return" || key.name === "enter") {
        const reasoning = available[state.cursor] ?? "medium";
        const bindingIndex = BINDING_KEYS.indexOf(editingKey);
        return {
          type: "continue",
          state: {
            ...state,
            view: "main",
            cursor: bindingIndex >= 0 ? bindingIndex : 0,
            bindings: {
              ...state.bindings,
              [editingKey]: `${agent}:${model}:${reasoning}`,
            },
            editingBinding: undefined,
            selectedAgent: undefined,
            selectedRoute: undefined,
            selectedModel: undefined,
          },
        };
      }
      if (key.name === "escape") {
        const curated = getCuratedModels(agent, state.selectedRoute, state.modelsByAgent);
        if (curated.length === 0) {
          return {
            type: "continue",
            state: {
              ...state,
              view: "manual_model",
              cursor: 0,
              inputBuffer: model,
              selectedModel: undefined,
            },
          };
        }
        let modelName = model;
        if (agent === "dsh") {
          const prefix = state.selectedRoute
            ? `${state.selectedPreset ?? "standard"}/${state.selectedRoute}/`
            : `${state.selectedPreset ?? "standard"}/`;
          if (model.startsWith(prefix)) {
            modelName = model.slice(prefix.length);
          } else if (state.selectedRoute && model.startsWith(`${state.selectedRoute}/`)) {
            modelName = model.slice(state.selectedRoute.length + 1);
          }
        }
        const modelIndex = curated.indexOf(modelName);
        return {
          type: "continue",
          state: {
            ...state,
            view: "model",
            cursor: modelIndex >= 0 ? modelIndex : 0,
            selectedModel: undefined,
          },
        };
      }
      return { type: "continue", state };
    }
  }
};

export const renderPickerView = (state: PickerState): string => {
  const lines: string[] = [];
  const lang = state.language;

  switch (state.view) {
    case "main": {
      lines.push(
        localize(
          lang,
          "LFI model bindings (Enter to edit, Esc to cancel):",
          "Привязки моделей LFI (Enter — редактировать, Esc — отмена):",
        ),
      );
      lines.push("");
      BINDING_KEYS.forEach((key, index) => {
        lines.push(
          formatBindingLine(key, state.bindings, lang, state.cursor === index),
        );
      });
      lines.push(
        state.cursor === BINDING_KEYS.length
          ? `> ${localize(lang, "— done —", "— готово —")}`
          : `  ${localize(lang, "— done —", "— готово —")}`,
      );
      break;
    }

    case "agent": {
      const editingKey = state.editingBinding ?? "DEFAULT";
      const hasInherit = editingKey !== "DEFAULT";
      lines.push(
        localize(
          lang,
          `Select agent for ${editingKey} (Enter to select, Esc to go back):`,
          `Выберите агента для ${editingKey} (Enter — выбрать, Esc — назад):`,
        ),
      );
      lines.push("");
      if (hasInherit) {
        const inheritPrefix = state.cursor === 0 ? "> " : "  ";
        lines.push(
          `${inheritPrefix}${getInheritOptionLabel(editingKey, state.bindings, lang)}`,
        );
      }
      AGENTS.forEach((agent, index) => {
        const itemIndex = hasInherit ? index + 1 : index;
        const isSelected = state.cursor === itemIndex;
        const prefix = isSelected ? "> " : "  ";
        const available = state.availability[agent] ?? false;
        const catalog = state.modelsByAgent?.[agent === "dsh" ? "opencodeGo" : agent];
        const status = !available
          ? localize(lang, "not found", "не найден")
          : state.catalogLoading && loadsModelCatalog(agent)
            ? localize(lang, "loading catalog…", "загружаем каталог…")
            : catalog && catalog.length > 0
              ? localize(
                  lang,
                  `${catalog.length} models`,
                  `моделей: ${catalog.length}`,
                )
              : localize(lang, "available", "доступен");
        lines.push(`${prefix}${agent} (${status})`);
      });
      break;
    }

    case "preset": {
      lines.push(
        localize(
          lang,
          `Select dsh preset for ${state.editingBinding} (Enter to select, Esc to go back):`,
          `Выберите пресет dsh для ${state.editingBinding} (Enter — выбрать, Esc — назад):`,
        ),
      );
      lines.push("");
      DSH_PRESETS.forEach((preset, index) => {
        const isSelected = state.cursor === index;
        const prefix = isSelected ? "> " : "  ";
        const hint = formatDshPresetHint(preset, lang);
        lines.push(`${prefix}${preset} (${hint})`);
      });
      const customPrefix = state.cursor === DSH_PRESETS.length ? "> " : "  ";
      lines.push(
        `${customPrefix}${localize(lang, "custom preset…", "свой пресет…")}`,
      );
      break;
    }

    case "manual_preset": {
      lines.push(
        localize(
          lang,
          `Enter preset name for dsh (${state.editingBinding}):`,
          `Введите имя пресета для dsh (${state.editingBinding}):`,
        ),
      );
      lines.push("");
      lines.push(`> ${state.inputBuffer ?? ""}`);
      if (state.errorMessage) {
        lines.push(`  ${state.errorMessage}`);
      }
      break;
    }

    case "route": {
      lines.push(
        localize(
          lang,
          `Select dsh route for ${state.editingBinding} (Enter to select, Esc to go back):`,
          `Выберите маршрут dsh для ${state.editingBinding} (Enter — выбрать, Esc — назад):`,
        ),
      );
      lines.push("");
      DSH_ROUTES.forEach((route, index) => {
        const isSelected = state.cursor === index;
        const prefix = isSelected ? "> " : "  ";
        lines.push(`${prefix}${route}`);
      });
      const customPrefix = state.cursor === DSH_ROUTES.length ? "> " : "  ";
      lines.push(
        `${customPrefix}${localize(lang, "custom…", "свой…")}`,
      );
      break;
    }

    case "manual_route": {
      lines.push(
        localize(
          lang,
          `Enter harness route for dsh (${state.editingBinding}):`,
          `Введите маршрут для dsh (${state.editingBinding}):`,
        ),
      );
      lines.push("");
      lines.push(`> ${state.inputBuffer ?? ""}`);
      if (state.errorMessage) {
        lines.push(`  ${state.errorMessage}`);
      }
      break;
    }

    case "model": {
      const agent = state.selectedAgent ?? "codex";
      lines.push(
        localize(
          lang,
          `Select ${agent} model for ${state.editingBinding} (type to search, Enter to select, Esc to go back):`,
          `Выберите модель ${agent} для ${state.editingBinding} (набирайте для поиска, Enter — выбрать, Esc — назад):`,
        ),
      );
      const total = getCuratedModels(
        agent,
        state.selectedRoute,
        state.modelsByAgent,
      ).length;
      const curated = getVisibleModels(state);
      const query = state.modelFilter ?? "";
      lines.push(
        `${localize(lang, "Search", "Поиск")}: ${query}\u2588  (${curated.length}/${total})`,
      );
      lines.push("");
      if (curated.length === 0 && query) {
        lines.push(
          `  ${localize(lang, "no matches", "совпадений нет")}`,
        );
      }
      const { start, end } = modelViewport(curated.length, state.cursor);
      if (start > 0) lines.push(`  ${localize(lang, "…more above", "…выше ещё")}`);
      curated.slice(start, end).forEach((model, offset) => {
        const index = start + offset;
        const isSelected = state.cursor === index;
        const prefix = isSelected ? "> " : "  ";
        lines.push(`${prefix}${model}`);
      });
      if (end < curated.length) {
        lines.push(`  ${localize(lang, "…more below", "…ниже ещё")}`);
      }
      const customPrefix = state.cursor === curated.length ? "> " : "  ";
      lines.push(
        `${customPrefix}${localize(lang, "custom model…", "своя модель…")}`,
      );
      break;
    }

    case "manual_model": {
      const agent = state.selectedAgent ?? "codex";
      lines.push(
        localize(
          lang,
          `Enter model for ${agent} (${state.editingBinding}):`,
          `Введите модель для ${agent} (${state.editingBinding}):`,
        ),
      );
      lines.push("");
      lines.push(`> ${state.inputBuffer ?? ""}`);
      if (state.errorMessage) {
        lines.push(`  ${state.errorMessage}`);
      }
      break;
    }

    case "reasoning": {
      const agent = state.selectedAgent ?? "codex";
      const model = state.selectedModel ?? "";
      lines.push(
        localize(
          lang,
          `Select reasoning effort for ${agent}:${model} (Enter to select, Esc to go back):`,
          `Выберите уровень рассуждений для ${agent}:${model} (Enter — выбрать, Esc — назад):`,
        ),
      );
      lines.push("");
      const available = getAvailableReasoning(agent);
      available.forEach((effort, index) => {
        const isSelected = state.cursor === index;
        const prefix = isSelected ? "> " : "  ";
        lines.push(`${prefix}${effort}`);
      });
      break;
    }
  }

  return lines.join("\n");
};

export const checkHostAgentAvailability = async (): Promise<
  Record<AgentProvider, boolean>
> => {
  const entries = await Promise.all(
    AGENTS.map(async (agent) => {
      const ok = await runCommand("which", [agent])
        .then((res) => res.exitCode === 0)
        .catch(() => false);
      return [agent, ok] as const;
    }),
  );
  return Object.fromEntries(entries) as Record<AgentProvider, boolean>;
};

export interface RunPickerOptions {
  initialBindings: Partial<ModelBindings>;
  language: Language;
  availability?: Partial<Record<AgentProvider, boolean>> | undefined;
  commandRunner?: (
    (
      command: string,
      args: readonly string[],
      options?: CommandOptions,
    ) => Promise<CommandResult>
  ) | undefined;
  piTimeoutMs?: number | undefined;
  /**
   * Catalogs fetched before the picker opened, so the model list is ready by
   * the time the user reaches it. When omitted the picker starts its own fetch
   * as soon as it opens.
   */
  preloadedModels?: Promise<AgentModelCatalog> | AgentModelCatalog | undefined;
  input?: (NodeJS.ReadableStream & Partial<Pick<NodeJS.ReadStream, "isTTY" | "setRawMode" | "ref">>) | undefined;
  output?: Pick<NodeJS.WriteStream, "write"> | undefined;
}

export const runModelBindingPicker = async (
  options: RunPickerOptions,
): Promise<ModelBindings | null> => {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const availability =
    options.availability ?? (await checkHostAgentAvailability());
  let state = createInitialPickerState(
    options.initialBindings,
    availability,
    options.language,
  );
  // Start (or adopt) the catalog fetch immediately, so models are loading while
  // the user is still on the bindings screen.
  const catalogPromise = Promise.resolve(
    options.preloadedModels ??
      prefetchAgentModels({
        availability,
        runner: options.commandRunner,
        timeoutMs: options.piTimeoutMs,
        language: options.language,
      }),
  );
  state = { ...state, catalogLoading: true };

  return new Promise<ModelBindings | null>((resolve) => {
    let previousLineCount = 0;

    const render = (currentState: PickerState) => {
      const text = renderPickerView(currentState);
      const lines = text.split("\n");
      if (previousLineCount > 0) {
        output.write(`\x1b[${previousLineCount}A\x1b[0J`);
      }
      output.write(`${text}\n`);
      previousLineCount = lines.length;
    };

    let finished = false;
    const applyCatalog = (catalog: AgentModelCatalog) => {
      state = {
        ...state,
        modelsByAgent: { ...catalog.models, ...state.modelsByAgent },
        catalogLoading: false,
        errorMessage: state.errorMessage ?? catalog.errors.pi ?? catalog.errors.opencodeGo,
      };
    };

    const cleanup = () => {
      if (input.isTTY && typeof input.setRawMode === "function") {
        input.setRawMode(false);
      }
      input.removeListener("keypress", onKeypress);
      // `pause()` alone already lets the process exit once the menu is the only
      // thing holding stdin. `unref()` would go further and detach the handle
      // for good, so a later readline prompt (`lfi init` asks for log retention
      // right after this menu) prints its question and then the event loop
      // drains, killing the process mid-prompt.
      if (typeof input.pause === "function") {
        input.pause();
      }
      output.write("\x1b[?25h"); // show cursor
      if (previousLineCount > 0) {
        output.write(`\x1b[${previousLineCount}A\x1b[0J`);
      }
    };

    let keypressVersion = 0;
    const onKeypress = async (_ch: string | undefined, key: readline.Key) => {
      const version = ++keypressVersion;
      if (
        state.view === "agent" &&
        (key.name === "return" || key.name === "enter")
      ) {
        const editingKey = state.editingBinding ?? "DEFAULT";
        const hasInherit = editingKey !== "DEFAULT";
        const selectedIndex = hasInherit ? state.cursor - 1 : state.cursor;
        if (selectedIndex >= 0) {
          const agent = AGENTS[selectedIndex];
          if (agent && loadsModelCatalog(agent) && state.catalogLoading) {
            // Wait for the fetch already in flight rather than starting another.
            const catalog = await catalogPromise;
            if (finished || version !== keypressVersion) return;
            applyCatalog(catalog);
          }
        }
      }

      const result = handlePickerKey(state, {
        name: key.name,
        sequence: key.sequence,
        ctrl: key.ctrl,
      });
      if (result.type === "continue") {
        state = result.state;
        render(state);
      } else if (result.type === "done") {
        finished = true;
        cleanup();
        resolve(result.bindings);
      } else if (result.type === "cancel") {
        finished = true;
        cleanup();
        resolve(null);
      }
    };

    readline.emitKeypressEvents(input);
    if (input.isTTY && typeof input.setRawMode === "function") {
      input.setRawMode(true);
    }
    if (typeof input.ref === "function") {
      input.ref();
    }
    input.resume();
    output.write("\x1b[?25l"); // hide cursor
    input.on("keypress", onKeypress);
    render(state);

    void catalogPromise.then((catalog) => {
      if (finished) return;
      applyCatalog(catalog);
      render(state);
    });
  });
};
