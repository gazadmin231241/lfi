import { readFile, writeFile } from "node:fs/promises";

import {
  defaultAgentProvider,
  isAgentProvider,
  supportsReasoningEffort,
  type AgentProvider,
} from "./agent-provider.js";
import type { ExecutionTier } from "./execution-tier.js";
import type { Language } from "./i18n.js";
import type { IsolationProvider } from "./isolation-provider.js";

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max" | "ultra";

/**
 * How deep the review cycle goes for `light` tier tasks. `full` keeps the
 * review, remediation, and verification cycle every tier gets; `advisory`
 * reviews but never remediates, keeping blocking findings as advisory notes;
 * `off` skips the review stage for those tasks altogether.
 */
export type LightTierReview = "full" | "advisory" | "off";
export interface AgentModel {
  agent: AgentProvider;
  model: string;
  reasoning: ReasoningEffort;
}

export interface LfiConfig {
  DEFAULT_MODEL: string;
  LIGHT_MODEL: string;
  STANDARD_MODEL: string;
  DEEP_MODEL: string;
  REASONING_EFFORT: ReasoningEffort;
  MERGER_MODEL: string;
  MERGER_REASONING_EFFORT: ReasoningEffort;
  REVIEWER_MODEL: string;
  REVIEWER_REASONING_EFFORT: ReasoningEffort;
  VERIFIER_MODEL: string;
  VERIFIER_REASONING_EFFORT: ReasoningEffort;
  REVIEW_ENABLED: boolean;
  MAX_REMEDIATION_ROUNDS: number;
  LIGHT_TIER_REVIEW: LightTierReview;
  VALIDATION_RETRY_COUNT: number;
  VALIDATION_REPAIR_ATTEMPTS: number;
  MAX_PARALLEL: number;
  MAX_STAGES: number;
  LOG_RETENTION_DAYS: number;
  LOG_MAX_FILE_MB: number;
  TRACKER_ARCHIVE_DAYS: number;
  IDLE_TIMEOUT_MINUTES: number;
  BASE_BRANCH: string;
  VALIDATE_COMMAND: string;
  TASK_VALIDATE_COMMAND: string;
  WORKTREE_SETUP_COMMAND: string;
  ISOLATION_PROVIDER: IsolationProvider;
  EXCLUDED_TOOLS: readonly string[];
}

export const DEFAULT_CONFIG: LfiConfig = {
  DEFAULT_MODEL: "",
  LIGHT_MODEL: "",
  STANDARD_MODEL: "",
  DEEP_MODEL: "",
  REASONING_EFFORT: "medium",
  MERGER_MODEL: "",
  MERGER_REASONING_EFFORT: "medium",
  REVIEWER_MODEL: "",
  REVIEWER_REASONING_EFFORT: "medium",
  VERIFIER_MODEL: "",
  VERIFIER_REASONING_EFFORT: "medium",
  REVIEW_ENABLED: true,
  MAX_REMEDIATION_ROUNDS: 1,
  LIGHT_TIER_REVIEW: "full",
  VALIDATION_RETRY_COUNT: 1,
  VALIDATION_REPAIR_ATTEMPTS: 2,
  MAX_PARALLEL: 3,
  MAX_STAGES: 10,
  LOG_RETENTION_DAYS: 3,
  LOG_MAX_FILE_MB: 5,
  TRACKER_ARCHIVE_DAYS: 0,
  IDLE_TIMEOUT_MINUTES: 15,
  BASE_BRANCH: "main",
  VALIDATE_COMMAND: "",
  TASK_VALIDATE_COMMAND: "",
  WORKTREE_SETUP_COMMAND: "",
  ISOLATION_PROVIDER: "local",
  EXCLUDED_TOOLS: [],
};

/**
 * The byte budget one log file may reach. Configured in megabytes because that
 * is the unit a person reasons about; every caller wants bytes, so the
 * conversion lives here rather than at each call site. Zero keeps every run.
 */
export const logFileByteLimit = (config: LfiConfig): number =>
  config.LOG_MAX_FILE_MB * 1024 * 1024;

/** Reads a comma-separated tool denylist, dropping blanks and duplicates. */
export const parseExcludedTools = (value: string): readonly string[] => [
  ...new Set(value.split(",").map((tool) => tool.trim()).filter(Boolean)),
];

const configComments = {
  en: {
    models: "Agent and model routing",
    modelHelp: "Format: <cli>:<model>:<reasoning>, for example codex:gpt-5.6-luna:medium",
    execution: "Execution",
    project: "Project commands",
    isolation: "Isolation",
    descriptions: {
      BASE_BRANCH: "branch where results land",
      VALIDATE_COMMAND: "verifies code before merging; empty skips validation",
      TASK_VALIDATE_COMMAND:
        "per-task gate; empty falls back to VALIDATE_COMMAND; {{BASE_REF}} and {{HEAD}} are substituted",
      WORKTREE_SETUP_COMMAND: "prepares each worktree",
      DEFAULT_MODEL: "model used when a tier is left empty",
      LIGHT_MODEL: "model for light work",
      STANDARD_MODEL: "model for standard work",
      DEEP_MODEL: "model for deep work",
      MERGER_MODEL: "model for integration and conflicts",
      REVIEWER_MODEL: "model for review, and for verification when VERIFIER_MODEL is empty",
      VERIFIER_MODEL: "model for verification; empty inherits REVIEWER_MODEL",
      REVIEW_ENABLED: "runs review, remediation, and verification",
      MAX_REMEDIATION_ROUNDS: "maximum remediation rounds after blocking review findings",
      LIGHT_TIER_REVIEW:
        "review depth for Tier: light tasks; full keeps the whole cycle, advisory reviews without remediating, off skips review",
      VALIDATION_RETRY_COUNT: "retries after a failed validation command",
      VALIDATION_REPAIR_ATTEMPTS: "model repair attempts after validation retries fail",
      MAX_PARALLEL: "tasks that may run at once",
      MAX_STAGES: "maximum stages per run",
      LOG_RETENTION_DAYS: "days to keep logs",
      LOG_MAX_FILE_MB: "megabytes a single log file may reach before its oldest runs are dropped; zero keeps every run",
      TRACKER_ARCHIVE_DAYS:
        "days an untouched closed tracker document waits before moving into .scratch/archive; zero keeps everything in place",
      IDLE_TIMEOUT_MINUTES: "silent minutes before an agent is treated as stuck",
      EXCLUDED_TOOLS: "comma-separated tools withheld from agents; honoured by pi, claude and dsh only",
      ISOLATION_PROVIDER:
        "local sandboxes execution, with bubblewrap on Linux and Seatbelt on macOS; none requires a disposable environment",
    },
  },
  ru: {
    models: "Маршрутизация агентов и моделей",
    modelHelp: "Формат: <cli>:<модель>:<reasoning>, например codex:gpt-5.6-luna:medium",
    execution: "Выполнение",
    project: "Команды проекта",
    isolation: "Изоляция",
    descriptions: {
      BASE_BRANCH: "ветка, в которую попадают результаты",
      VALIDATE_COMMAND: "проверяет код перед слиянием; пустое значение отключает проверку",
      TASK_VALIDATE_COMMAND:
        "проверка после задачи; пустое значение берёт VALIDATE_COMMAND; подставляются {{BASE_REF}} и {{HEAD}}",
      WORKTREE_SETUP_COMMAND: "подготавливает каждое рабочее дерево",
      DEFAULT_MODEL: "модель для уровней с пустым значением",
      LIGHT_MODEL: "модель для лёгкой работы",
      STANDARD_MODEL: "модель для стандартной работы",
      DEEP_MODEL: "модель для сложной работы",
      MERGER_MODEL: "модель для интеграции и конфликтов",
      REVIEWER_MODEL: "модель для ревью, а также для верификации при пустом VERIFIER_MODEL",
      VERIFIER_MODEL: "модель для верификации; пустое значение наследует REVIEWER_MODEL",
      REVIEW_ENABLED: "запускает ревью, исправление и верификацию",
      MAX_REMEDIATION_ROUNDS: "максимум раундов исправления после блокирующих замечаний ревью",
      LIGHT_TIER_REVIEW:
        "глубина ревью для задач уровня light; full сохраняет весь цикл, advisory проводит ревью без исправления, off пропускает ревью",
      VALIDATION_RETRY_COUNT: "число повторов после ошибки команды проверки",
      VALIDATION_REPAIR_ATTEMPTS: "число модельных ремонтов после неудачных повторов проверки",
      MAX_PARALLEL: "число одновременно выполняемых задач",
      MAX_STAGES: "максимум этапов за запуск",
      LOG_RETENTION_DAYS: "число дней хранения журналов",
      LOG_MAX_FILE_MB: "мегабайты, до которых растёт один файл журнала, прежде чем самые старые запуски отбрасываются; ноль хранит все запуски",
      TRACKER_ARCHIVE_DAYS:
        "дни, которые нетронутый закрытый документ трекера ждёт до переезда в .scratch/archive; ноль оставляет всё на месте",
      IDLE_TIMEOUT_MINUTES: "минуты молчания до признания агента зависшим",
      EXCLUDED_TOOLS: "инструменты через запятую, недоступные агентам; учитывают только pi, claude и dsh",
      ISOLATION_PROVIDER:
        "local изолирует выполнение: bubblewrap на Linux, Seatbelt на macOS; none требует одноразовой среды",
    },
  },
} as const;

const envLines = (
  config: LfiConfig,
  descriptions: Readonly<Partial<Record<keyof LfiConfig, string>>>,
  keys: readonly (keyof LfiConfig)[],
): string[] => keys.map((key) => `${key}=${String(config[key])} # ${descriptions[key]}`);

const formatAgentModel = (
  value: string,
  fallbackReasoning: ReasoningEffort,
): string => {
  if (!value) return "";
  const target = parseAgentModel(value, fallbackReasoning);
  return `${target.agent}:${target.model}:${target.reasoning}`;
};

export const serializeEnvConfig = (
  config: LfiConfig,
  language: Language = "en",
): string => {
  const comments = configComments[language];
  return [
    `# ${comments.project}`,
    ...envLines(config, comments.descriptions, [
      "BASE_BRANCH",
      "VALIDATE_COMMAND",
      "TASK_VALIDATE_COMMAND",
      "WORKTREE_SETUP_COMMAND",
    ]),
    "",
    `# ${comments.models}`,
    `# ${comments.modelHelp}`,
    `DEFAULT_MODEL=${formatAgentModel(config.DEFAULT_MODEL, config.REASONING_EFFORT)} # ${comments.descriptions.DEFAULT_MODEL}`,
    `LIGHT_MODEL=${formatAgentModel(config.LIGHT_MODEL, config.REASONING_EFFORT)} # ${comments.descriptions.LIGHT_MODEL}`,
    `STANDARD_MODEL=${formatAgentModel(config.STANDARD_MODEL, config.REASONING_EFFORT)} # ${comments.descriptions.STANDARD_MODEL}`,
    `DEEP_MODEL=${formatAgentModel(config.DEEP_MODEL, config.REASONING_EFFORT)} # ${comments.descriptions.DEEP_MODEL}`,
    `MERGER_MODEL=${formatAgentModel(config.MERGER_MODEL, config.MERGER_REASONING_EFFORT)} # ${comments.descriptions.MERGER_MODEL}`,
    `REVIEWER_MODEL=${formatAgentModel(config.REVIEWER_MODEL, config.REVIEWER_REASONING_EFFORT)} # ${comments.descriptions.REVIEWER_MODEL}`,
    `VERIFIER_MODEL=${formatAgentModel(config.VERIFIER_MODEL, config.VERIFIER_REASONING_EFFORT)} # ${comments.descriptions.VERIFIER_MODEL}`,
    "",
    `# ${comments.execution}`,
    ...envLines(config, comments.descriptions, [
      "MAX_PARALLEL",
      "MAX_STAGES",
      "REVIEW_ENABLED",
      "MAX_REMEDIATION_ROUNDS",
      "LIGHT_TIER_REVIEW",
      "VALIDATION_RETRY_COUNT",
      "VALIDATION_REPAIR_ATTEMPTS",
      "LOG_RETENTION_DAYS",
      "LOG_MAX_FILE_MB",
      "TRACKER_ARCHIVE_DAYS",
      "IDLE_TIMEOUT_MINUTES",
      "EXCLUDED_TOOLS",
    ]),
    "",
    `# ${comments.isolation}`,
    ...envLines(config, comments.descriptions, ["ISOLATION_PROVIDER"]),
    "",
  ].join("\n");
};

export const parseEnvConfig = (source: string): LfiConfig => {
  const result: LfiConfig = { ...DEFAULT_CONFIG };
  const canonicalKeys = new Set<string>();
  const aliases: Partial<Record<"CODEX_MODEL" | "CODEX_REASONING_EFFORT", string>> = {};
  let serializedWorkerReasoning: ReasoningEffort | undefined;
  let serializedMergerReasoning: ReasoningEffort | undefined;
  let serializedReviewerReasoning: ReasoningEffort | undefined;
  let serializedVerifierReasoning: ReasoningEffort | undefined;
  for (const rawLine of source.split(/\r?\n/u)) {
    const trimmedLine = rawLine.trim();
    if (!trimmedLine || trimmedLine.startsWith("#")) continue;
    const separator = rawLine.indexOf("=");
    if (separator < 0) continue;
    const key = rawLine.slice(0, separator).trim();
    const value = rawLine.slice(separator + 1).replace(/\s+#.*$/u, "").trimEnd();
    switch (key) {
      case "DEFAULT_MODEL":
      case "LIGHT_MODEL":
      case "STANDARD_MODEL":
      case "DEEP_MODEL":
      case "MERGER_MODEL":
      case "REVIEWER_MODEL":
      case "VERIFIER_MODEL": {
        const reasoningSeparator = value.lastIndexOf(":");
        const possibleReasoning = reasoningSeparator < 0
          ? ""
          : value.slice(reasoningSeparator + 1);
        if (isReasoningEffort(possibleReasoning)) {
          result[key] = value;
          if (key === "MERGER_MODEL") serializedMergerReasoning = possibleReasoning;
          else if (key === "REVIEWER_MODEL") serializedReviewerReasoning = possibleReasoning;
          else if (key === "VERIFIER_MODEL") serializedVerifierReasoning = possibleReasoning;
          else serializedWorkerReasoning = possibleReasoning;
        } else result[key] = value;
        canonicalKeys.add(key);
        break;
      }
      case "BASE_BRANCH":
      case "VALIDATE_COMMAND":
      case "TASK_VALIDATE_COMMAND":
      case "WORKTREE_SETUP_COMMAND":
        result[key] = value;
        canonicalKeys.add(key);
        break;
      case "EXCLUDED_TOOLS":
        result.EXCLUDED_TOOLS = parseExcludedTools(value);
        canonicalKeys.add(key);
        break;
      case "REVIEW_ENABLED":
        if (value === "true") result.REVIEW_ENABLED = true;
        else if (value === "false") result.REVIEW_ENABLED = false;
        else {
          throw new Error(
            `REVIEW_ENABLED must be true or false / должен иметь значение true или false: ${value}`,
          );
        }
        break;
      case "REASONING_EFFORT":
      case "MERGER_REASONING_EFFORT":
      case "REVIEWER_REASONING_EFFORT":
      case "VERIFIER_REASONING_EFFORT":
        if (isReasoningEffort(value)) result[key] = value;
        else {
          throw new Error(
            `${key} has an unsupported value / содержит неподдерживаемое значение: ${value}`,
          );
        }
        canonicalKeys.add(key);
        break;
      case "LIGHT_TIER_REVIEW":
        if (isLightTierReview(value)) result[key] = value;
        else {
          throw new Error(
            `LIGHT_TIER_REVIEW must be full, advisory, or off / должен иметь значение full, advisory или off: ${value}`,
          );
        }
        canonicalKeys.add(key);
        break;
      case "ISOLATION_PROVIDER":
        if (isIsolationProvider(value)) result[key] = value;
        else {
          throw new Error(
            `${key} must be local or none / должен иметь значение local или none: ${value}`,
          );
        }
        break;
      case "CODEX_MODEL":
      case "CODEX_REASONING_EFFORT":
        aliases[key] = value;
        break;
      case "MAX_PARALLEL":
      case "MAX_STAGES":
      case "MAX_REMEDIATION_ROUNDS":
      case "VALIDATION_RETRY_COUNT":
      case "VALIDATION_REPAIR_ATTEMPTS":
      case "LOG_RETENTION_DAYS":
      case "LOG_MAX_FILE_MB":
      case "TRACKER_ARCHIVE_DAYS":
      case "IDLE_TIMEOUT_MINUTES":
        result[key] = Number(value);
        break;
      default:
        break;
    }
  }
  if (!canonicalKeys.has("DEFAULT_MODEL") && aliases.CODEX_MODEL !== undefined) {
    result.DEFAULT_MODEL = aliases.CODEX_MODEL;
  }
  if (!canonicalKeys.has("REASONING_EFFORT") && aliases.CODEX_REASONING_EFFORT !== undefined) {
    if (!isReasoningEffort(aliases.CODEX_REASONING_EFFORT)) {
      throw new Error(
        `CODEX_REASONING_EFFORT has an unsupported value / содержит неподдерживаемое значение: ${aliases.CODEX_REASONING_EFFORT}`,
      );
    }
    result.REASONING_EFFORT = aliases.CODEX_REASONING_EFFORT;
  }
  if (!canonicalKeys.has("REASONING_EFFORT") && serializedWorkerReasoning !== undefined) {
    result.REASONING_EFFORT = serializedWorkerReasoning;
  }
  if (!canonicalKeys.has("MERGER_REASONING_EFFORT") && serializedMergerReasoning !== undefined) {
    result.MERGER_REASONING_EFFORT = serializedMergerReasoning;
  }
  if (!canonicalKeys.has("REVIEWER_REASONING_EFFORT") && serializedReviewerReasoning !== undefined) {
    result.REVIEWER_REASONING_EFFORT = serializedReviewerReasoning;
  }
  if (!canonicalKeys.has("VERIFIER_REASONING_EFFORT") && serializedVerifierReasoning !== undefined) {
    result.VERIFIER_REASONING_EFFORT = serializedVerifierReasoning;
  }
  return validateConfig(result);
};

const reasoningEfforts = new Set<ReasoningEffort>([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

export const isReasoningEffort = (value: string): value is ReasoningEffort =>
  value === "low" ||
  value === "medium" ||
  value === "high" ||
  value === "xhigh" ||
  value === "max" ||
  value === "ultra";

export const parseAgentModel = (
  value: string,
  fallbackReasoning: ReasoningEffort = "medium",
): AgentModel => {
  const separator = value.indexOf(":");
  const agent = separator < 0 ? defaultAgentProvider : value.slice(0, separator);
  if (!isAgentProvider(agent)) {
    throw new Error(
      `Unknown agent in model value ${value} / Неизвестный агент в значении модели ${value}.`,
    );
  }
  const rawModel = separator < 0 ? value : value.slice(separator + 1);
  const reasoningSeparator = separator < 0 ? -1 : rawModel.lastIndexOf(":");
  const possibleReasoning = reasoningSeparator < 0
    ? ""
    : rawModel.slice(reasoningSeparator + 1);
  const reasoning = isReasoningEffort(possibleReasoning)
    ? possibleReasoning
    : fallbackReasoning;
  return {
    agent,
    model: isReasoningEffort(possibleReasoning)
      ? rawModel.slice(0, reasoningSeparator)
      : rawModel,
    reasoning,
  };
};

export const agentModelKey = ({ agent, model }: Pick<AgentModel, "agent" | "model">): string =>
  `${agent}\0${model}`;

export const isLightTierReview = (
  value: string,
): value is LightTierReview =>
  value === "full" || value === "advisory" || value === "off";

/**
 * The review depth one task gets. Only `light` tier work may be lightened, so
 * every other tier keeps the full cycle whatever `LIGHT_TIER_REVIEW` says.
 */
export const reviewDepthForTier = (
  config: LfiConfig,
  tier: ExecutionTier,
): LightTierReview => tier === "light" ? config.LIGHT_TIER_REVIEW : "full";

export const isIsolationProvider = (
  value: string,
): value is IsolationProvider => value === "local" || value === "none";

export const resolveWorkerModel = (
  config: LfiConfig,
  tier: ExecutionTier,
): AgentModel => {
  const modelByTier: Record<ExecutionTier, string> = {
    light: config.LIGHT_MODEL,
    standard: config.STANDARD_MODEL,
    deep: config.DEEP_MODEL,
  };
  return parseAgentModel(
    modelByTier[tier] || config.DEFAULT_MODEL,
    config.REASONING_EFFORT,
  );
};

export const resolveIntegrationModel = (config: LfiConfig): AgentModel =>
  parseAgentModel(
    config.MERGER_MODEL || config.STANDARD_MODEL || config.DEFAULT_MODEL,
    config.MERGER_REASONING_EFFORT,
  );

export const resolveReviewerModel = (
  config: LfiConfig,
  fallbackTier: ExecutionTier = "standard",
): AgentModel => {
  if (config.REVIEWER_MODEL) {
    return parseAgentModel(config.REVIEWER_MODEL, config.REVIEWER_REASONING_EFFORT);
  }
  return resolveWorkerModel(config, fallbackTier);
};

/**
 * The command that gates a single task. Projects whose full validation is
 * expensive can point `TASK_VALIDATE_COMMAND` at a cheaper range-aware check;
 * an empty value keeps the per-task gate on `VALIDATE_COMMAND`.
 */
export const taskValidateCommand = (config: LfiConfig): string =>
  config.TASK_VALIDATE_COMMAND || config.VALIDATE_COMMAND;

/**
 * Expands the placeholders a project command may carry. `{{BASE_REF}}` is the
 * ref the task branched from and `{{HEAD}}` the commit under validation, so a
 * gate can restrict itself to the range the task actually changed. A command
 * without placeholders is returned unchanged.
 */
export const renderCommandTemplate = (
  command: string,
  range: { baseRef: string; head: string },
): string =>
  command
    .replaceAll("{{BASE_REF}}", range.baseRef)
    .replaceAll("{{HEAD}}", range.head);

/**
 * Verification only asks whether each stated finding was resolved, so it can
 * run on a cheaper model than review itself. Unset, it stays on the reviewer.
 */
export const resolveVerifierModel = (
  config: LfiConfig,
  fallbackTier: ExecutionTier = "standard",
): AgentModel => {
  if (config.VERIFIER_MODEL) {
    return parseAgentModel(config.VERIFIER_MODEL, config.VERIFIER_REASONING_EFFORT);
  }
  return resolveReviewerModel(config, fallbackTier);
};

export const configuredAgents = (config: LfiConfig): ReadonlySet<AgentProvider> =>
  new Set([
    resolveWorkerModel(config, "light").agent,
    resolveWorkerModel(config, "standard").agent,
    resolveWorkerModel(config, "deep").agent,
    resolveIntegrationModel(config).agent,
    resolveReviewerModel(config).agent,
    resolveVerifierModel(config).agent,
  ]);

export const validateConfig = (config: LfiConfig): LfiConfig => {
  for (const key of ["MAX_PARALLEL", "MAX_STAGES"] as const) {
    if (!Number.isSafeInteger(config[key]) || config[key] < 1) {
      throw new Error(
        `${key} must be a positive integer / должен быть положительным целым числом.`,
      );
    }
  }
  if (typeof config.REVIEW_ENABLED !== "boolean") {
    throw new Error(
      "REVIEW_ENABLED must be true or false / должен иметь значение true или false.",
    );
  }
  if (
    !Number.isSafeInteger(config.MAX_REMEDIATION_ROUNDS) ||
    config.MAX_REMEDIATION_ROUNDS < 0
  ) {
    throw new Error(
      "MAX_REMEDIATION_ROUNDS must be zero or greater / должен быть не меньше нуля.",
    );
  }
  for (
    const key of [
      "VALIDATION_RETRY_COUNT",
      "VALIDATION_REPAIR_ATTEMPTS",
    ] as const
  ) {
    if (!Number.isSafeInteger(config[key]) || config[key] < 0) {
      throw new Error(
        `${key} must be zero or greater / должен быть не меньше нуля.`,
      );
    }
  }
  if (
    !Number.isFinite(config.LOG_RETENTION_DAYS) ||
    config.LOG_RETENTION_DAYS < 0
  ) {
    throw new Error(
      "LOG_RETENTION_DAYS must be zero or greater / должен быть не меньше нуля.",
    );
  }
  if (!Number.isFinite(config.LOG_MAX_FILE_MB) || config.LOG_MAX_FILE_MB < 0) {
    throw new Error(
      "LOG_MAX_FILE_MB must be zero or greater / должен быть не меньше нуля.",
    );
  }
  if (
    !Number.isFinite(config.TRACKER_ARCHIVE_DAYS) ||
    config.TRACKER_ARCHIVE_DAYS < 0
  ) {
    throw new Error(
      "TRACKER_ARCHIVE_DAYS must be zero or greater / должен быть не меньше нуля.",
    );
  }
  if (
    !Number.isFinite(config.IDLE_TIMEOUT_MINUTES) ||
    config.IDLE_TIMEOUT_MINUTES <= 0
  ) {
    throw new Error(
      "IDLE_TIMEOUT_MINUTES must be greater than zero / должен быть больше нуля.",
    );
  }
  if (
    !reasoningEfforts.has(config.REASONING_EFFORT) ||
    !reasoningEfforts.has(config.MERGER_REASONING_EFFORT)
    || !reasoningEfforts.has(config.REVIEWER_REASONING_EFFORT)
    || !reasoningEfforts.has(config.VERIFIER_REASONING_EFFORT)
  ) {
    throw new Error(
      "Reasoning effort must be low, medium, high, xhigh, max, or ultra / уровень рассуждений должен быть одним из перечисленных значений.",
    );
  }
  for (const tier of ["light", "standard", "deep"] as const) {
    const target = resolveWorkerModel(config, tier);
    if (!supportsReasoningEffort(target.agent, target.reasoning)) {
      throw new Error(
        `Agent ${target.agent} cannot honour reasoning=${target.reasoning} for ${tier} / Агент ${target.agent} не поддерживает reasoning=${target.reasoning} для ${tier}.`,
      );
    }
  }
  const merger = resolveIntegrationModel(config);
  if (!supportsReasoningEffort(merger.agent, merger.reasoning)) {
    throw new Error(
      `Agent ${merger.agent} cannot honour reasoning=${merger.reasoning} for merger / Агент ${merger.agent} не поддерживает reasoning=${merger.reasoning} для merger.`,
    );
  }
  const reviewer = resolveReviewerModel(config);
  if (!supportsReasoningEffort(reviewer.agent, reviewer.reasoning)) {
    throw new Error(
      `Agent ${reviewer.agent} cannot honour reasoning=${reviewer.reasoning} for reviewer / Агент ${reviewer.agent} не поддерживает reasoning=${reviewer.reasoning} для reviewer.`,
    );
  }
  const verifier = resolveVerifierModel(config);
  if (!supportsReasoningEffort(verifier.agent, verifier.reasoning)) {
    throw new Error(
      `Agent ${verifier.agent} cannot honour reasoning=${verifier.reasoning} for verifier / Агент ${verifier.agent} не поддерживает reasoning=${verifier.reasoning} для verifier.`,
    );
  }
  if (!isLightTierReview(config.LIGHT_TIER_REVIEW)) {
    throw new Error(
      "LIGHT_TIER_REVIEW must be full, advisory, or off / должен иметь значение full, advisory или off.",
    );
  }
  if (!isIsolationProvider(config.ISOLATION_PROVIDER)) {
    throw new Error(
      "ISOLATION_PROVIDER must be local or none / должен иметь значение local или none.",
    );
  }
  return config;
};

export const loadConfig = async (path: string): Promise<LfiConfig> =>
  validateConfig(parseEnvConfig(await readFile(path, "utf8")));

export const saveConfig = async (
  path: string,
  config: LfiConfig,
  language: Language = "en",
): Promise<void> =>
  writeFile(path, serializeEnvConfig(validateConfig(config), language), { flag: "wx" });

export const updateConfig = async (
  path: string,
  config: LfiConfig,
  language: Language = "en",
): Promise<void> =>
  writeFile(path, serializeEnvConfig(validateConfig(config), language));
