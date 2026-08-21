import {
  access,
  mkdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";

import {
  DEFAULT_CONFIG,
  isIsolationProvider,
  loadConfig,
  saveConfig,
  serializeEnvConfig,
  updateConfig,
  type LfiConfig,
  type ReasoningEffort,
} from "./config.js";
import { detectCommands } from "./detect.js";
import { gitResult, localRepoInfo } from "./git.js";
import { repoInfo } from "./github.js";
import { runArrowMenu } from "./arrow-menu.js";
import { chooseLanguage, localize, saveLanguage, type Language } from "./i18n.js";
import {
  applyBindingsToConfig,
  checkHostAgentAvailability,
  prefetchAgentModels,
  runModelBindingPicker,
  type AgentModelCatalog,
  type ModelBindings,
} from "./model-binding-picker.js";
import {
  defaultMergePrompt,
  defaultRemediationPrompt,
  defaultReReviewPrompt,
  defaultReviewPrompt,
  defaultTaskPrompt,
  hashPromptText,
  isKnownStockPromptText,
  stockMergePromptHashes,
  stockRemediationPromptHashes,
  stockReReviewPromptHashes,
  stockReviewPromptHashes,
  stockTaskPromptHashes,
} from "./prompts.js";
import { configureLocalTracker } from "./local-setup.js";
import { scaffoldWorkerDockerfile } from "./worker-image.js";

export interface InitOptions {
  cwd: string;
  language: Language;
  model?: string;
  reasoning?: ReasoningEffort;
  retentionDays?: number;
  yes?: boolean;
  advanced?: boolean;
}

const detectRepoInfo = async (
  cwd: string,
): Promise<{ nameWithOwner: string; defaultBranch: string }> => {
  const remotes = await gitResult(cwd, ["remote"]);
  return remotes.exitCode === 0 && remotes.stdout.trim()
    ? repoInfo(cwd)
    : localRepoInfo(cwd);
};

const DEFAULT_PRESET_BINDINGS: ModelBindings = {
  DEFAULT: "codex:gpt-5.6-terra:medium",
  light: "codex:gpt-5.6-luna:medium",
  standard: "codex:gpt-5.6-terra:medium",
  deep: "codex:gpt-5.6-sol:medium",
  merger: "",
  reviewer: "",
  verifier: "",
};

const exists = async (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

const stockPromptHashesByFilename: Record<string, ReadonlySet<string>> = {
  "task.md": stockTaskPromptHashes,
  "review.md": stockReviewPromptHashes,
  "remediation.md": stockRemediationPromptHashes,
  "re-review.md": stockReReviewPromptHashes,
  "merge.md": stockMergePromptHashes,
};

const writeDefaultPromptTemplates = async (
  lfiRoot: string,
  language: Language,
): Promise<boolean> => {
  const promptsDirectory = join(lfiRoot, "prompts");
  await mkdir(promptsDirectory, { recursive: true });
  const templates = [
    ["task.md", defaultTaskPrompt(language)],
    ["review.md", defaultReviewPrompt(language)],
    ["remediation.md", defaultRemediationPrompt(language)],
    ["re-review.md", defaultReReviewPrompt(language)],
    ["merge.md", defaultMergePrompt(language)],
  ] as const;
  const legacyTaskPromptExists = await exists(join(lfiRoot, "task-prompt.md"));
  const results = await Promise.all(templates.map(async ([filename, content]) => {
    const path = join(promptsDirectory, filename);
    if (filename === "task.md" && legacyTaskPromptExists && !(await exists(path))) {
      const legacy = await readFile(join(lfiRoot, "task-prompt.md"), "utf8");
      const isStock = isKnownStockPromptText(stockTaskPromptHashes, legacy);
      if (!isStock) return false;
    }
    if (await exists(path)) {
      const current = await readFile(path, "utf8");
      const stock = stockPromptHashesByFilename[filename];
      if (
        stock === undefined ||
        !isKnownStockPromptText(stock, current) ||
        current === content
      ) return false;
      await writeFile(path, content);
      return true;
    }
    try {
      await writeFile(path, content, { flag: "wx" });
      return true;
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") {
        throw error;
      }
      return false;
    }
  }));
  return results.some(Boolean);
};

const reconcileConfig = async (configPath: string, language: Language): Promise<boolean> => {
  const source = await readFile(configPath, "utf8");
  const present = new Set(
    source.split(/\r?\n/u)
      .map((line) => /^\s*([A-Z_]+)=/u.exec(line)?.[1])
      .filter((key): key is string => key !== undefined),
  );
  const current = await loadConfig(configPath);
  const missing = serializeEnvConfig(current, language)
    .split("\n")
    .filter((line) => {
      const key = /^([A-Z_]+)=/u.exec(line)?.[1];
      return key !== undefined && !present.has(key);
    });
  if (missing.length === 0) return false;
  const heading = language === "ru"
    ? "# Добавлено повторным `lfi init`"
    : "# Added by repeated `lfi init`";
  await writeFile(configPath, `${source.trimEnd()}\n\n${heading}\n${missing.join("\n")}\n`);
  return true;
};

const askRetention = async (language: Language): Promise<number> => {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await input.question(
    language === "ru"
      ? "Сколько дней хранить логи? [3] "
      : "How many days should logs be retained? [3] ",
  );
  input.close();
  const value = Number(answer.trim() || "3");
  return Number.isFinite(value) && value >= 0 ? value : 3;
};

export interface AskAdvancedIo {
  input?: NodeJS.ReadableStream | undefined;
  output?: NodeJS.WritableStream | undefined;
}

/** Sentinel typed by the user to clear an optional value. */
const CLEAR_INPUT = "-";
/** Sentinel typed by the user to stop answering and keep the rest as is. */
const STOP_INPUTS = ["q", "й"];

export const askAdvanced = async (
  config: LfiConfig,
  language: Language,
  io: AskAdvancedIo = {},
): Promise<LfiConfig> => {
  const output = io.output ?? process.stdout;
  const input = createInterface({ input: io.input ?? process.stdin, output });
  const label = (english: string, russian: string) =>
    language === "ru" ? russian : english;
  const say = (text: string) => output.write(`${text}\n`);

  say(
    label(
      "Advanced settings — Enter keeps the current value, \"-\" clears it, \"q\" stops and keeps the rest.",
      "Расширенные настройки — Enter оставляет текущее значение, «-» очищает, «q» прекращает опрос.",
    ),
  );

  let stopped = false;
  /** Returns undefined when the field is skipped or the survey is stopped. */
  const ask = async (
    name: string,
    current: string | number,
  ): Promise<string | undefined> => {
    if (stopped) return undefined;
    const shown = current === "" ? label("not set", "не определена") : String(current);
    const answer = (await input.question(`${name} [${shown}] `)).trim();
    if (STOP_INPUTS.includes(answer.toLowerCase())) {
      stopped = true;
      return undefined;
    }
    if (answer === "") return undefined;
    return answer === CLEAR_INPUT ? "" : answer;
  };

  const askNumber = async (
    name: string,
    current: number,
  ): Promise<number | undefined> => {
    for (;;) {
      const answer = await ask(name, current);
      if (answer === undefined) return undefined;
      const value = Number(answer);
      if (Number.isFinite(value) && value >= 0) return value;
      say(
        label(
          `"${answer}" is not a non-negative number.`,
          `«${answer}» не является неотрицательным числом.`,
        ),
      );
    }
  };

  const askIsolation = async (
    current: LfiConfig["ISOLATION_PROVIDER"],
  ): Promise<LfiConfig["ISOLATION_PROVIDER"] | undefined> => {
    for (;;) {
      const answer = await ask(
        label("Isolation provider (local|none)", "Провайдер изоляции (local|none)"),
        current,
      );
      if (answer === undefined) return undefined;
      if (isIsolationProvider(answer)) return answer;
      say(
        label(
          "Isolation provider must be local or none.",
          "Провайдер изоляции должен иметь значение local или none.",
        ),
      );
    }
  };

  const baseBranch = await ask(
    label("Base branch", "Основная ветка"),
    config.BASE_BRANCH,
  );
  const validateCommand = await ask(
    label("Validation command", "Команда проверки"),
    config.VALIDATE_COMMAND,
  );
  const taskValidateCommand = await ask(
    label(
      "Task validation command (empty: use the validation command)",
      "Команда проверки задачи (пусто — команда проверки)",
    ),
    config.TASK_VALIDATE_COMMAND,
  );
  const worktreeSetupCommand = await ask(
    label("Worktree setup command", "Команда подготовки worktree"),
    config.WORKTREE_SETUP_COMMAND,
  );
  const maxParallel = await askNumber(
    label("Parallel workers", "Параллельных задач"),
    config.MAX_PARALLEL,
  );
  const maxStages = await askNumber(
    label("Maximum stages", "Максимум этапов"),
    config.MAX_STAGES,
  );
  const idleTimeout = await askNumber(
    label("Idle timeout (minutes)", "Тайм-аут бездействия (минуты)"),
    config.IDLE_TIMEOUT_MINUTES,
  );
  const isolationProvider = await askIsolation(config.ISOLATION_PROVIDER);

  input.close();
  return {
    ...config,
    ...(baseBranch === undefined ? {} : { BASE_BRANCH: baseBranch }),
    ...(validateCommand === undefined ? {} : { VALIDATE_COMMAND: validateCommand }),
    ...(taskValidateCommand === undefined
      ? {}
      : { TASK_VALIDATE_COMMAND: taskValidateCommand }),
    ...(worktreeSetupCommand === undefined
      ? {}
      : { WORKTREE_SETUP_COMMAND: worktreeSetupCommand }),
    ...(maxParallel === undefined ? {} : { MAX_PARALLEL: maxParallel }),
    ...(maxStages === undefined ? {} : { MAX_STAGES: maxStages }),
    ...(idleTimeout === undefined ? {} : { IDLE_TIMEOUT_MINUTES: idleTimeout }),
    ...(isolationProvider === undefined
      ? {}
      : { ISOLATION_PROVIDER: isolationProvider }),
  };
};

export type ProjectMenuAction =
  | "models"
  | "language"
  | "advanced"
  | "exit";

interface ProjectMenuOptions {
  cwd: string;
  lfiRoot: string;
  configPath: string;
  language: Language;
  retentionDays?: number;
  advanced: boolean;
}

export const projectMenuOptions = (language: Language) => [
  {
    value: "models" as ProjectMenuAction,
    label: localize(language, "Change models", "Сменить модели"),
  },
  {
    value: "language" as ProjectMenuAction,
    label: localize(language, "Change language", "Сменить язык"),
    hint: `(${language})`,
  },
  {
    value: "advanced" as ProjectMenuAction,
    label: localize(language, "Advanced settings", "Расширенные настройки"),
  },
  {
    value: "exit" as ProjectMenuAction,
    label: localize(language, "Exit", "Выход"),
  },
];

export type AdvancedSettingAction =
  | "baseBranch"
  | "validateCommand"
  | "taskValidateCommand"
  | "worktreeSetupCommand"
  | "maxParallel"
  | "maxStages"
  | "idleTimeout"
  | "isolationProvider"
  | "back";

export const advancedSettingsOptions = (
  config: LfiConfig,
  language: Language,
) => {
  const notSet = localize(language, "not set", "не определена");
  return [
    {
      value: "baseBranch" as AdvancedSettingAction,
      label: localize(language, "Base branch", "Основная ветка"),
      hint: `[${config.BASE_BRANCH || notSet}]`,
    },
    {
      value: "validateCommand" as AdvancedSettingAction,
      label: localize(language, "Validation command", "Команда проверки"),
      hint: `[${config.VALIDATE_COMMAND || notSet}]`,
    },
    {
      value: "taskValidateCommand" as AdvancedSettingAction,
      label: localize(
        language,
        "Task validation command",
        "Команда проверки задачи",
      ),
      hint: `[${config.TASK_VALIDATE_COMMAND || localize(language, "same as validation command", "как команда проверки")}]`,
    },
    {
      value: "worktreeSetupCommand" as AdvancedSettingAction,
      label: localize(
        language,
        "Worktree setup command",
        "Команда подготовки worktree",
      ),
      hint: `[${config.WORKTREE_SETUP_COMMAND || notSet}]`,
    },
    {
      value: "maxParallel" as AdvancedSettingAction,
      label: localize(language, "Parallel workers", "Параллельных задач"),
      hint: `[${config.MAX_PARALLEL}]`,
    },
    {
      value: "maxStages" as AdvancedSettingAction,
      label: localize(language, "Maximum stages", "Максимум этапов"),
      hint: `[${config.MAX_STAGES}]`,
    },
    {
      value: "idleTimeout" as AdvancedSettingAction,
      label: localize(
        language,
        "Idle timeout (minutes)",
        "Тайм-аут бездействия (минуты)",
      ),
      hint: `[${config.IDLE_TIMEOUT_MINUTES}]`,
    },
    {
      value: "isolationProvider" as AdvancedSettingAction,
      label: localize(language, "Isolation provider", "Провайдер изоляции"),
      hint: `[${config.ISOLATION_PROVIDER}]`,
    },
    {
      value: "back" as AdvancedSettingAction,
      label: localize(language, "Back", "Назад"),
    },
  ];
};

interface RunAdvancedSettingsMenuOptions {
  config: LfiConfig;
  configPath: string;
  language: Language;
  io?: AskAdvancedIo | undefined;
}

const promptField = async (
  promptTitle: string,
  current: string | number,
  language: Language,
  io: AskAdvancedIo = {},
): Promise<string | undefined> => {
  const output = io.output ?? process.stdout;
  const input = createInterface({ input: io.input ?? process.stdin, output });
  const notSet = localize(language, "not set", "не определена");
  const shown = current === "" ? notSet : String(current);
  output.write(
    `${localize(
      language,
      'Enter keeps the current value, "-" clears.',
      'Enter оставляет текущее значение, «-» очищает.',
    )}\n`,
  );
  const answer = (await input.question(`${promptTitle} [${shown}] `)).trim();
  input.close();
  if (answer === "") return undefined;
  return answer === CLEAR_INPUT ? "" : answer;
};

const promptNumberField = async (
  promptTitle: string,
  current: number,
  language: Language,
  io: AskAdvancedIo = {},
): Promise<number | undefined> => {
  const output = io.output ?? process.stdout;
  for (;;) {
    const answer = await promptField(promptTitle, current, language, io);
    if (answer === undefined) return undefined;
    const value = Number(answer);
    if (Number.isFinite(value) && value >= 0 && Number.isInteger(value)) {
      return value;
    }
    output.write(
      `${localize(
        language,
        `"${answer}" is not a valid non-negative integer.`,
        `«${answer}» не является неотрицательным целым числом.`,
      )}\n`,
    );
  }
};

export const runAdvancedSettingsMenu = async (
  options: RunAdvancedSettingsMenuOptions,
): Promise<LfiConfig> => {
  let config = options.config;
  const { configPath, language, io } = options;

  let cursor = 0;
  for (;;) {
    const action = await runArrowMenu<AdvancedSettingAction>({
      title: localize(
        language,
        "Advanced settings (Enter to change, Esc to return)",
        "Расширенные настройки (Enter — изменить, Esc — назад)",
      ),
      options: advancedSettingsOptions(config, language),
      initialCursor: cursor,
      ...(io?.input ? { input: io.input as any } : {}),
      ...(io?.output ? { output: io.output as any } : {}),
    });

    if (action === null || action === "back") {
      break;
    }

    if (action === "baseBranch") {
      cursor = 0;
      const next = await promptField(
        localize(language, "Base branch", "Основная ветка"),
        config.BASE_BRANCH,
        language,
        io,
      );
      if (next !== undefined && next !== config.BASE_BRANCH) {
        config = { ...config, BASE_BRANCH: next };
        await updateConfig(configPath, config, language);
      }
    } else if (action === "validateCommand") {
      cursor = 1;
      const next = await promptField(
        localize(language, "Validation command", "Команда проверки"),
        config.VALIDATE_COMMAND,
        language,
        io,
      );
      if (next !== undefined && next !== config.VALIDATE_COMMAND) {
        config = { ...config, VALIDATE_COMMAND: next };
        await updateConfig(configPath, config, language);
      }
    } else if (action === "taskValidateCommand") {
      cursor = 2;
      const next = await promptField(
        localize(
          language,
          "Task validation command",
          "Команда проверки задачи",
        ),
        config.TASK_VALIDATE_COMMAND,
        language,
        io,
      );
      if (next !== undefined && next !== config.TASK_VALIDATE_COMMAND) {
        config = { ...config, TASK_VALIDATE_COMMAND: next };
        await updateConfig(configPath, config, language);
      }
    } else if (action === "worktreeSetupCommand") {
      cursor = 3;
      const next = await promptField(
        localize(
          language,
          "Worktree setup command",
          "Команда подготовки worktree",
        ),
        config.WORKTREE_SETUP_COMMAND,
        language,
        io,
      );
      if (next !== undefined && next !== config.WORKTREE_SETUP_COMMAND) {
        config = { ...config, WORKTREE_SETUP_COMMAND: next };
        await updateConfig(configPath, config, language);
      }
    } else if (action === "maxParallel") {
      cursor = 4;
      const next = await promptNumberField(
        localize(language, "Parallel workers", "Параллельных задач"),
        config.MAX_PARALLEL,
        language,
        io,
      );
      if (next !== undefined && next !== config.MAX_PARALLEL) {
        config = { ...config, MAX_PARALLEL: next };
        await updateConfig(configPath, config, language);
      }
    } else if (action === "maxStages") {
      cursor = 5;
      const next = await promptNumberField(
        localize(language, "Maximum stages", "Максимум этапов"),
        config.MAX_STAGES,
        language,
        io,
      );
      if (next !== undefined && next !== config.MAX_STAGES) {
        config = { ...config, MAX_STAGES: next };
        await updateConfig(configPath, config, language);
      }
    } else if (action === "idleTimeout") {
      cursor = 6;
      const next = await promptNumberField(
        localize(
          language,
          "Idle timeout (minutes)",
          "Тайм-аут бездействия (минуты)",
        ),
        config.IDLE_TIMEOUT_MINUTES,
        language,
        io,
      );
      if (next !== undefined && next !== config.IDLE_TIMEOUT_MINUTES) {
        config = { ...config, IDLE_TIMEOUT_MINUTES: next };
        await updateConfig(configPath, config, language);
      }
    } else if (action === "isolationProvider") {
      cursor = 7;
      const provider = await runArrowMenu<LfiConfig["ISOLATION_PROVIDER"] | "back">({
        title: localize(
          language,
          "Select isolation provider (Enter to select, Esc to return)",
          "Выберите провайдер изоляции (Enter — выбрать, Esc — назад)",
        ),
        options: [
          {
            value: "local",
            label: "local",
            hint: localize(
              language,
              "(sandbox worktree with host toolchain)",
              "(песочница в worktree с системным окружением)",
            ),
          },
          {
            value: "none",
            label: "none",
            hint: localize(
              language,
              "(no boundary confinement)",
              "(без изоляции)",
            ),
          },
          {
            value: "back",
            label: localize(language, "Back", "Назад"),
          },
        ],
        initialCursor: config.ISOLATION_PROVIDER === "none" ? 1 : 0,
        ...(io?.input ? { input: io.input as any } : {}),
        ...(io?.output ? { output: io.output as any } : {}),
      });
      if (provider !== null && provider !== "back" && provider !== config.ISOLATION_PROVIDER) {
        config = { ...config, ISOLATION_PROVIDER: provider };
        await updateConfig(configPath, config, language);
      }
    }
  }

  return config;
};

/**
 * Entry screen for an already initialized project: pick what to change instead
 * of being dropped straight into the model picker.
 */
const runProjectMenu = async (options: ProjectMenuOptions): Promise<void> => {
  let language = options.language;
  let config = await loadConfig(options.configPath);
  if (options.retentionDays !== undefined) {
    config = { ...config, LOG_RETENTION_DAYS: options.retentionDays };
    await updateConfig(options.configPath, config, language);
  }
  if (options.advanced) {
    config = await askAdvanced(config, language);
    await updateConfig(options.configPath, config, language);
  }

  // Warm the model catalogs while the user reads the menu, then reuse the same
  // result for every visit to the model picker in this session.
  const abortController = new AbortController();
  try {
    const availability = await checkHostAgentAvailability();
    let catalog: Promise<AgentModelCatalog> = prefetchAgentModels({
      availability,
      language,
      signal: abortController.signal,
    });

    for (;;) {
      const action = await runArrowMenu<ProjectMenuAction>({
        title: localize(
          language,
          "LFI is already initialized. What do you want to do? (Enter to select, Esc to exit)",
          "LFI уже инициализирован. Что нужно сделать? (Enter — выбрать, Esc — выход)",
        ),
        options: projectMenuOptions(language),
      });
      if (action === null || action === "exit") break;

      if (action === "models") {
        const chosen = await runModelBindingPicker({
          initialBindings: {
            DEFAULT: config.DEFAULT_MODEL,
            light: config.LIGHT_MODEL,
            standard: config.STANDARD_MODEL,
            deep: config.DEEP_MODEL,
            merger: config.MERGER_MODEL,
            reviewer: config.REVIEWER_MODEL,
            verifier: config.VERIFIER_MODEL,
          },
          language,
          availability,
          preloadedModels: catalog,
        });
        if (chosen !== null) {
          config = applyBindingsToConfig(config, chosen);
          await updateConfig(options.configPath, config, language);
          console.log(localize(language, "Models saved.", "Модели сохранены."));
        }
        continue;
      }

      if (action === "language") {
        const next = await chooseLanguage(language);
        if (next !== language) {
          language = next;
          await saveLanguage(language);
          await updateConfig(options.configPath, config, language);
          catalog = prefetchAgentModels({
            availability,
            language,
            signal: abortController.signal,
          });
        }
        console.log(localize(language, `Language: ${language}`, `Язык: ${language}`));
        continue;
      }

      if (action === "advanced") {
        config = await runAdvancedSettingsMenu({
          config,
          configPath: options.configPath,
          language,
        });
        continue;
      }
    }
  } finally {
    abortController.abort();
  }

  await reconcileConfig(options.configPath, language);
  await writeDefaultPromptTemplates(options.lfiRoot, language);
  await configureLocalTracker(options.cwd, language);
};

export const initializeProject = async (
  options: InitOptions,
): Promise<"created" | "exists"> => {
  const lfiRoot = join(options.cwd, ".lfi");
  const configPath = join(lfiRoot, "config.env");
  if (await exists(configPath)) {
    const showMenu = process.stdin.isTTY && !options.yes && options.model === undefined;
    if (showMenu) {
      await runProjectMenu({
        cwd: options.cwd,
        lfiRoot,
        configPath,
        language: options.language,
        ...(options.retentionDays === undefined
          ? {}
          : { retentionDays: options.retentionDays }),
        advanced: options.advanced === true,
      });
      return "exists";
    }

    const reconfigure = options.model !== undefined ||
      options.reasoning !== undefined ||
      options.retentionDays !== undefined ||
      (options.advanced === true && process.stdin.isTTY && !options.yes);
    if (reconfigure) {
      const existing = await loadConfig(configPath);
      let config: LfiConfig = {
        ...existing,
        ...(options.model === undefined
          ? {}
          : {
              DEFAULT_MODEL: options.model,
              LIGHT_MODEL: options.model,
              STANDARD_MODEL: options.model,
              DEEP_MODEL: options.model,
            }),
        ...(options.reasoning === undefined
          ? {}
          : {
              REASONING_EFFORT: options.reasoning,
              MERGER_REASONING_EFFORT: options.reasoning,
              REVIEWER_REASONING_EFFORT: options.reasoning,
              VERIFIER_REASONING_EFFORT: options.reasoning,
            }),
        ...(options.retentionDays === undefined
          ? {}
          : { LOG_RETENTION_DAYS: options.retentionDays }),
      };
      if (options.advanced && process.stdin.isTTY && !options.yes) {
        config = await askAdvanced(config, options.language);
      }
      await updateConfig(configPath, config, options.language);
    }
    await Promise.all([
      writeDefaultPromptTemplates(lfiRoot, options.language),
      reconfigure ? Promise.resolve(false) : reconcileConfig(configPath, options.language),
    ]);
    await configureLocalTracker(options.cwd, options.language);
    return "exists";
  }

  const [repo, commands] = await Promise.all([
    detectRepoInfo(options.cwd),
    detectCommands(options.cwd),
  ]);
  const retentionDays =
    options.retentionDays ??
    (process.stdin.isTTY && !options.yes
      ? await askRetention(options.language)
      : DEFAULT_CONFIG.LOG_RETENTION_DAYS);
  const showPicker =
    process.stdin.isTTY && !options.yes && options.model === undefined;

  let config: LfiConfig;
  if (showPicker) {
    const chosen = await runModelBindingPicker({
      initialBindings: DEFAULT_PRESET_BINDINGS,
      language: options.language,
    });
    if (chosen === null) {
      throw new Error(
        options.language === "ru"
          ? "Инициализация отменена."
          : "Initialization cancelled.",
      );
    }
    config = applyBindingsToConfig(
      {
        ...DEFAULT_CONFIG,
        LOG_RETENTION_DAYS: retentionDays,
        BASE_BRANCH: repo.defaultBranch,
        VALIDATE_COMMAND: commands.validate,
        WORKTREE_SETUP_COMMAND: commands.setup,
      },
      chosen,
    );
    if (options.advanced) {
      config = await askAdvanced(config, options.language);
    }
  } else {
    config = {
      ...DEFAULT_CONFIG,
      DEFAULT_MODEL: options.model ?? DEFAULT_CONFIG.DEFAULT_MODEL,
      LIGHT_MODEL: options.model ?? DEFAULT_CONFIG.LIGHT_MODEL,
      STANDARD_MODEL: options.model ?? DEFAULT_CONFIG.STANDARD_MODEL,
      DEEP_MODEL: options.model ?? DEFAULT_CONFIG.DEEP_MODEL,
      REASONING_EFFORT:
        options.reasoning ?? DEFAULT_CONFIG.REASONING_EFFORT,
      MERGER_REASONING_EFFORT:
        options.reasoning ?? DEFAULT_CONFIG.MERGER_REASONING_EFFORT,
      REVIEWER_REASONING_EFFORT:
        options.reasoning ?? DEFAULT_CONFIG.REVIEWER_REASONING_EFFORT,
      VERIFIER_REASONING_EFFORT:
        options.reasoning ?? DEFAULT_CONFIG.VERIFIER_REASONING_EFFORT,
      LOG_RETENTION_DAYS: retentionDays,
      BASE_BRANCH: repo.defaultBranch,
      VALIDATE_COMMAND: commands.validate,
      WORKTREE_SETUP_COMMAND: commands.setup,
    };
    if (options.advanced && process.stdin.isTTY && !options.yes) {
      config = await askAdvanced(config, options.language);
    }
  }

  console.log(
    options.language === "ru"
      ? [
          `Репозиторий: ${repo.nameWithOwner}`,
          `Ветка: ${config.BASE_BRANCH}`,
          `Модель: ${config.DEFAULT_MODEL || "модель Codex по умолчанию"}`,
          `Маршрутизация: light=${config.LIGHT_MODEL || "fallback"}, standard=${config.STANDARD_MODEL || "fallback"}, deep=${config.DEEP_MODEL || "fallback"}`,
          `Уровень рассуждений: ${config.REASONING_EFFORT}`,
          `Параллельно: ${config.MAX_PARALLEL}`,
          `Этапов: ${config.MAX_STAGES}`,
          `Проверка: ${config.VALIDATE_COMMAND || "не определена"}`,
          `Логи: ${config.LOG_RETENTION_DAYS} дн.`,
        ].join("\n")
      : [
          `Repository: ${repo.nameWithOwner}`,
          `Branch: ${config.BASE_BRANCH}`,
          `Model: ${config.DEFAULT_MODEL || "default Codex model"}`,
          `Routing: light=${config.LIGHT_MODEL || "fallback"}, standard=${config.STANDARD_MODEL || "fallback"}, deep=${config.DEEP_MODEL || "fallback"}`,
          `Reasoning: ${config.REASONING_EFFORT}`,
          `Parallel workers: ${config.MAX_PARALLEL}`,
          `Stages: ${config.MAX_STAGES}`,
          `Validation: ${config.VALIDATE_COMMAND || "not detected"}`,
          `Logs: ${config.LOG_RETENTION_DAYS} day(s)`,
        ].join("\n"),
  );

  if (!options.yes && process.stdin.isTTY) {
    const input = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await input.question(
      options.language === "ru"
        ? "\nСоздать конфигурацию? [Y/n] "
        : "\nCreate configuration? [Y/n] ",
    );
    input.close();
    if (/^n/iu.test(answer.trim())) {
      throw new Error(
        options.language === "ru"
          ? "Инициализация отменена."
          : "Initialization cancelled.",
      );
    }
  }

  await Promise.all([
    mkdir(join(lfiRoot, "logs"), { recursive: true }),
    mkdir(join(lfiRoot, "state"), { recursive: true }),
    mkdir(join(lfiRoot, "worktrees"), { recursive: true }),
  ]);
  await saveConfig(configPath, config, options.language);
  await scaffoldWorkerDockerfile(options.cwd);
  await writeDefaultPromptTemplates(lfiRoot, options.language);
  await configureLocalTracker(options.cwd, options.language);
  return "created";
};
