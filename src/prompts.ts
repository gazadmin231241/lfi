import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { join } from "node:path";

import {
  completionBlockClose,
  completionBlockOpen,
} from "./completion-result.js";
import {
  expandSkillPlaceholders,
  skillPlaceholder,
  type AgentProvider,
} from "./agent-provider.js";
import type { Language } from "./i18n.js";
import type { WorkItem } from "./runner-types.js";
import { inlineSkillPlaceholders } from "./skills.js";

const completionContractCopy: Record<Language, string> = {
  en: `End your final response with this LFI completion block, using exactly these tags and a JSON object with exactly the two fields shown:
${completionBlockOpen}
{"status":"completed","summary":"Briefly describe the completed work."}
${completionBlockClose}
Use status "incomplete" and explain what remains in the summary when the task is not fully complete.`,
  ru: `Заверши финальный ответ этим блоком завершения LFI, используя в точности эти теги и JSON-объект ровно с двумя показанными полями:
${completionBlockOpen}
{"status":"completed","summary":"Кратко опиши выполненную работу."}
${completionBlockClose}
Если задача завершена не полностью, используй статус "incomplete" и объясни в summary, что осталось сделать.`,
};

export const defaultTaskPrompt = (language: "en" | "ru"): string =>
  language === "ru"
    ? `${skillPlaceholder("tdd")} — веди реализацию этим циклом, где возможно.

Приступай к реализации: {{TASK_ID}}

Документ задачи: {{ISSUE_URL}}

Реализуй задачу.

Поправки к скиллам для автономного запуска (пользователя в сессии нет, вопросы задавать некому):
- Швы (seams) для тестов определи самостоятельно из текста задачи и спеки и считай их согласованными; предпочитай публичные интерфейсы критических путей.
- Не проводи code review и не вызывай skill code-review: независимое ревью — отдельный этап пайплайна после завершения задачи.

Запускай только узкие проверки затронутого модуля и точечные тестовые файлы; не запускай проверки уровня всего репозитория (полный прогон тестов, общий линт, общий тайпчек) — их после ревью выполняет LFI.

Рабочая директория не сохраняется между вызовами инструментов: указывай пути от корня worktree или начинай команду с явного \`cd\`.

Все необходимые локальные изменения в рамках задачи заранее разрешены. Работай только в текущем worktree. Production deploy и SSH запрещены.
`
    : `${skillPlaceholder("tdd")} — drive the implementation with this loop where possible.

Start implementing: {{TASK_ID}}

Task document: {{ISSUE_URL}}

Implement the task.

Skill adjustments for this autonomous run (no user is present in the session, so there is no one to ask):
- Choose the test seams yourself from the task text and spec and treat them as agreed; prefer public interfaces on critical paths.
- Do not perform a code review and do not invoke the code-review skill: an independent review runs as a separate pipeline phase after the task completes.

Run only narrow checks scoped to the affected module and focused test files; do not run repository-wide checks (the full test suite, full lint, full typecheck) — LFI runs those after review.

The working directory does not persist between tool calls: use paths relative to the worktree root, or start each command with an explicit \`cd\`.

All local changes required by the task are pre-approved. Work only in the current worktree. Production deploy and SSH are forbidden.
`;

/**
 * Line endings are normalized to LF before hashing. A stock template saved by
 * a Windows editor may come back as CRLF; without normalizing, the same text
 * would hash differently depending on the user's OS and `lfi init` would
 * treat an untouched stock file as a custom one. Hashing (rather than the
 * old verbatim-string storage) makes this a one-line policy instead of a
 * per-literal concern.
 */
const normalizeLineEndings = (text: string): string => text.replace(/\r\n/gu, "\n");

/**
 * Fingerprint used to recognise a stock prompt template without storing its
 * full text. Exported so the hash of a prompt version being superseded can be
 * computed once — e.g. `node -e 'import("./dist/prompts.js").then(({hashPromptText}) => console.log(hashPromptText(`...`)))'`
 * — and pasted into the matching `legacyDefault*PromptHashes` set below.
 *
 * Procedure for editing a stock prompt's wording (defaultTaskPrompt,
 * defaultReviewPrompt, defaultReReviewPrompt, or defaultMergePrompt):
 * 1. Before changing the text, compute hashPromptText(<text about to be
 *    replaced>).
 * 2. Add that hash to the matching legacyDefault*PromptHashes set below.
 * 3. Only then change the wording.
 * Skipping steps 1-2 means `lfi init` stops recognising the old version as
 * stock and starts treating users who still have it as having customised
 * their template — it will be left alone instead of silently upgraded.
 */
export const hashPromptText = (text: string): string =>
  createHash("sha256").update(normalizeLineEndings(text), "utf8").digest("hex");

/** True when `text` hashes to one of `hashes` (built-in defaults or recorded legacy versions). */
export const isKnownStockPromptText = (
  hashes: ReadonlySet<string>,
  text: string,
): boolean => hashes.has(hashPromptText(text));

/**
 * Hashes of superseded stock task prompts. Repeated init must recognise them
 * as unmodified defaults so it can upgrade them to the current text instead
 * of treating them as user customisations. See hashPromptText for the
 * procedure to add an entry here.
 */
export const legacyDefaultTaskPromptHashes: ReadonlySet<string> = new Set([
  "bddc404b84f7cc95bb770373e9ff44d9337e4230d34b75dc9fb777ebc82d953c",
  "44ae0645da9b8ceb333db0a56dcde20c0519378943dc3dc4ad9eb028bcc84861",
  "9bb6a30d657966ace9d8f1c5807fab6e9703cdfbce4ca7f64f641f964f196b44",
  "ceecead4ff8478190d5cdd2ea442ca286f092fd38a71ca47a4ce3bce9bf94f35",
  "f8c29dc01ca0fb4e8bfe29be5a645d14351724163a0ebd76c6d9e57ed93a859a",
  "e9f0614a59a265310d3c26b0b197bde135c7afae7686d8b004eef4edc8105bde",
  "406ec81ec8ab0e6403f35586930031e8f30874063e38bd284c0772e5ce6c429c",
  "7830871389b69baf3ccae640a5d08655d2c0f2111289336694462a933e03ad98",
]);

export type PromptPhase =
  | "task"
  | "review"
  | "remediation"
  | "re-review"
  | "merge";

export interface ResolvedPromptTemplate {
  content: string;
  source:
    | { kind: "custom"; path: string }
    | { kind: "legacy"; path: string }
    | { kind: "built-in" };
}

export type PromptTemplates = Record<PromptPhase, ResolvedPromptTemplate>;

const promptPhases = [
  "task",
  "review",
  "remediation",
  "re-review",
  "merge",
] as const satisfies readonly PromptPhase[];

export const defaultReviewPrompt = (language: Language): string =>
  language === "ru"
    ? `${skillPlaceholder("code-review")} — проверяй diff относительно указанного base ref по этому скиллу.

Проведи независимое ревью уже зафиксированных изменений в текущем worktree.

Base ref: {{BASE_REF}}

Задача: {{TASK_ID}}
Документ задачи: {{ISSUE_URL}}
Итог реализации (summary исполнителя): {{TASK_SUMMARY}}

Прочитай документ задачи и применимые файлы AGENTS.md до начала ревью. Оценивай каждое замечание по его оси: "standards" — изменение нарушает применимые AGENTS.md или конвенции окружающего кода; "spec" — изменение не делает того, что требует его задача.

Не требуй украшательств: предпочитай замечания, которые снижают сложность или исправляют реальные дефекты, и не проси хитроумности, спекулятивной общности или стилистических правок, которым не следует окружающий код.
`
    : `${skillPlaceholder("code-review")} — review the diff against the specified base ref with this skill.

Review the committed changes in the current worktree independently.

Base ref: {{BASE_REF}}

Task: {{TASK_ID}}
Task document: {{ISSUE_URL}}
Implementer's summary: {{TASK_SUMMARY}}

Read the task document and the applicable AGENTS.md files before reviewing. Judge each finding on its axis: "standards" means the change violates the applicable AGENTS.md files or the conventions of the surrounding code; "spec" means the change does not do what its task asks.

Do not demand embellishments: prefer findings that reduce complexity or fix real defects, and do not ask for cleverness, speculative generality, or style changes the surrounding code does not follow.
`;

/**
 * Hashes of superseded stock review prompts. The skill placeholder used to
 * sit mid-text, where pi leaves it unexpanded, so repeated init must
 * recognise them and upgrade them to the current text.
 */
export const legacyDefaultReviewPromptHashes: ReadonlySet<string> = new Set([
  "41a431b275440ab21a0558479152358f4e14a44800c2f42e1e8a2cc43c7ecac4",
  "58b21c62f87a39a05e138aa555badb096559e9f05fc127b31c5c208837d8acf7",
  "55d5c5096a2ec5bb2e793b05e660ea21018aef2a2f22b6ab4f8ac0226713fb5f",
  "cb5f488e557e67549718dfbe737817e18a3a0446a215ecd3121ee1c34f60ec8f",
]);

export const defaultRemediationPrompt = (language: Language): string =>
  language === "ru"
    ? `Исправь блокирующие замечания независимого ревью в текущем worktree.

Задача: {{TASK_ID}}
Документ задачи: {{ISSUE_URL}}
Итог реализации (summary исполнителя): {{TASK_SUMMARY}}

Замечания ниже переданы дословно:
{{FINDINGS}}
`
    : `Remediate the blocking findings from an independent review in the current worktree.

Task: {{TASK_ID}}
Task document: {{ISSUE_URL}}
Implementer's summary: {{TASK_SUMMARY}}

The findings below are passed verbatim:
{{FINDINGS}}
`;

/**
 * Hashes of superseded stock remediation prompts. remediation.md had no
 * legacy set before task B1 added the task-context placeholders — see
 * hashPromptText for the procedure to keep this current going forward.
 */
export const legacyDefaultRemediationPromptHashes: ReadonlySet<string> = new Set([
  "aa8182de190bb992f5d862fdc249de57cd2a7f8b79a63ab34a733f8ad17aceed",
  "4f43e91d13ae65c3504b1131d14a60c1c4a25c4ecacbe06ada511c505c87a97e",
]);

export const defaultReReviewPrompt = (language: Language): string =>
  language === "ru"
    ? `Проверь, устранено ли каждое исходное блокирующее замечание в зафиксированном исправлении. Не ищи новые проблемы и не расширяй проверку.

Base ref: {{BASE_REF}}

Задача: {{TASK_ID}}
Документ задачи: {{ISSUE_URL}}
Итог реализации (summary исполнителя): {{TASK_SUMMARY}}
`
    : `Verify whether the committed remediation resolved each original blocking finding. Do not search for new problems or broaden the verification.

Base ref: {{BASE_REF}}

Task: {{TASK_ID}}
Task document: {{ISSUE_URL}}
Implementer's summary: {{TASK_SUMMARY}}
`;

export const legacyDefaultReReviewPromptHashes: ReadonlySet<string> = new Set([
  "55707873047aaa2856adbdd012958e17db47c32008a54114dbc98adf025d0b15",
  "77082ee126a91d5b2a472ab86a662b76b48be1529af28d16f9e8a4b34373f457",
  "fc054864a5d61b979b6c8387301b6fe58db47a809c93cfd2acf906023a49b042",
  "41f9a7d2763104944f0268fb8efe800d0943f8d2c0d0be89ee19a0cd27e23f3f",
]);

export const defaultMergePrompt = (language: Language): string =>
  language === "ru"
    ? `${skillPlaceholder("resolving-merge-conflicts")} — разрешай конфликты по этому скиллу, когда выполняется merge.

Разреши текущую проблему интеграции в этом worktree. Сохрани оба
намерения, запусти проверку и никогда не прерывай merge, не выполняй deploy,
не используй SSH, не делай force-push и не затрагивай production.

Контекст:
{{INTEGRATION_CONTEXT}}
{{ALLOWED_PATHS}}`
    : `${skillPlaceholder("resolving-merge-conflicts")} — resolve the conflicts with this skill when a merge is in progress.

Resolve the current integration problem in this worktree. Preserve both
intents, run validation, and never abort the merge, deploy, use SSH, force-push,
or touch production.

Context:
{{INTEGRATION_CONTEXT}}
{{ALLOWED_PATHS}}`;

/**
 * Hashes of superseded stock merge prompts, kept for the same reason as the
 * review ones.
 */
export const legacyDefaultMergePromptHashes: ReadonlySet<string> = new Set([
  "e18087f62b6a652e484f60e9f21f632b6e01b98414fe6eb8874ae85ba3ecd922",
  "62ce49c481668bf0b80e306ee3b38b65b6a08350a3ffedf80784abbb30c85e07",
]);

/**
 * Per-phase "is this file an untouched stock template" hash sets: the
 * current en/ru defaults plus every recorded legacy version. `lfi init`
 * (writeDefaultPromptTemplates) uses these to tell an unmodified stock file
 * apart from a user's own text — see hashPromptText for how to keep a set
 * current when a stock prompt's wording changes.
 */
export const stockTaskPromptHashes: ReadonlySet<string> = new Set([
  hashPromptText(defaultTaskPrompt("en")),
  hashPromptText(defaultTaskPrompt("ru")),
  ...legacyDefaultTaskPromptHashes,
]);

export const stockReviewPromptHashes: ReadonlySet<string> = new Set([
  hashPromptText(defaultReviewPrompt("en")),
  hashPromptText(defaultReviewPrompt("ru")),
  ...legacyDefaultReviewPromptHashes,
]);

export const stockRemediationPromptHashes: ReadonlySet<string> = new Set([
  hashPromptText(defaultRemediationPrompt("en")),
  hashPromptText(defaultRemediationPrompt("ru")),
  ...legacyDefaultRemediationPromptHashes,
]);

export const stockReReviewPromptHashes: ReadonlySet<string> = new Set([
  hashPromptText(defaultReReviewPrompt("en")),
  hashPromptText(defaultReReviewPrompt("ru")),
  ...legacyDefaultReReviewPromptHashes,
]);

export const stockMergePromptHashes: ReadonlySet<string> = new Set([
  hashPromptText(defaultMergePrompt("en")),
  hashPromptText(defaultMergePrompt("ru")),
  ...legacyDefaultMergePromptHashes,
]);

const defaultPromptTemplates = (language: Language): Record<PromptPhase, string> => ({
  task: defaultTaskPrompt(language),
  review: defaultReviewPrompt(language),
  remediation: defaultRemediationPrompt(language),
  "re-review": defaultReReviewPrompt(language),
  merge: defaultMergePrompt(language),
});

const phaseFileNames: Record<PromptPhase, string> = {
  task: "task.md",
  review: "review.md",
  remediation: "remediation.md",
  "re-review": "re-review.md",
  merge: "merge.md",
};

const readOptionalFile = async (path: string): Promise<string | undefined> => {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT"
    ) return undefined;
    throw error;
  }
};

export const loadPromptTemplates = async (
  lfiRoot: string,
  language: Language,
): Promise<PromptTemplates> => {
  const defaults = defaultPromptTemplates(language);
  const resolvePhase = async (phase: PromptPhase): Promise<ResolvedPromptTemplate> => {
    const relativePath = join(".lfi", "prompts", phaseFileNames[phase]);
    const custom = await readOptionalFile(join(lfiRoot, "prompts", phaseFileNames[phase]));
    if (custom !== undefined) {
      return {
        content: custom,
        source: { kind: "custom", path: relativePath },
      };
    }
    if (phase === "task") {
      const legacy = await readOptionalFile(join(lfiRoot, "task-prompt.md"));
      if (legacy !== undefined) {
        return {
          content: legacy,
          source: { kind: "legacy", path: join(".lfi", "task-prompt.md") },
        };
      }
    }
    return {
      content: defaults[phase],
      source: { kind: "built-in" },
    };
  };
  const [task, review, remediation, reReview, merge] = await Promise.all([
    resolvePhase("task"),
    resolvePhase("review"),
    resolvePhase("remediation"),
    resolvePhase("re-review"),
    resolvePhase("merge"),
  ]);
  return { task, review, remediation, "re-review": reReview, merge };
};

const directSkillReference = /\$([A-Za-z0-9][A-Za-z0-9-]*)/gu;

const templatePlaceholder = /\{\{([^{}]*)\}\}/gu;

const taskContextPlaceholders = ["TASK_ID", "ISSUE_URL", "TASK_SUMMARY"] as const;

const phasePlaceholders: Record<PromptPhase, ReadonlySet<string>> = {
  task: new Set(["ISSUE_URL", "ISSUE_NUMBER", "ISSUE_TITLE", "TASK_ID"]),
  review: new Set(["BASE_REF", "FINDINGS_FILE", ...taskContextPlaceholders]),
  remediation: new Set(["FINDINGS", ...taskContextPlaceholders]),
  "re-review": new Set(["BASE_REF", "FINDINGS_FILE", "FINDINGS", ...taskContextPlaceholders]),
  merge: new Set(["INTEGRATION_CONTEXT", "ALLOWED_PATHS"]),
};

/**
 * Task identity LFI already knows by the time it runs the review,
 * remediation, and re-review phases — passed through so those stages don't
 * have to rediscover the task by searching the repo. Every field is
 * optional: callers that have not been wired to supply it yet (see
 * attempt-work.ts) can omit the whole object, and the corresponding
 * placeholders render as an empty string instead of failing.
 */
export interface PromptTaskContext {
  taskId?: string;
  issueUrl?: string;
  taskSummary?: string;
}

const taskContextReplacements = (
  taskContext: PromptTaskContext | undefined,
): Record<string, string> => ({
  TASK_ID: taskContext?.taskId ?? "",
  ISSUE_URL: taskContext?.issueUrl ?? "",
  TASK_SUMMARY: taskContext?.taskSummary ?? "",
});

const skillPlaceholderName = (placeholder: string): string | undefined =>
  /^SKILL:([A-Za-z0-9][A-Za-z0-9-]*)$/u.exec(placeholder)?.[1];

const templateSourcePath = (template: ResolvedPromptTemplate): string =>
  template.source.kind === "built-in" ? "built-in default" : template.source.path;

export const validatePromptTemplates = (
  templates: PromptTemplates,
  installedSkills: ReadonlySet<string>,
  language: Language = "en",
): void => {
  for (const phase of promptPhases) {
    const template = templates[phase];
    const sourcePath = templateSourcePath(template);
    if (template.source.kind !== "built-in" && template.content.trim().length === 0) {
      throw new Error(
        language === "ru"
          ? `Шаблон prompt ${sourcePath} пуст.`
          : `Prompt template ${sourcePath} is empty.`,
      );
    }
    for (const match of template.content.matchAll(templatePlaceholder)) {
      const placeholder = match[1] ?? "";
      const skill = skillPlaceholderName(placeholder);
      if (skill !== undefined) {
        // Rendering reads the skill body from disk, so an uninstalled name has
        // to fail here, before a run starts, rather than mid-phase.
        if (installedSkills.has(skill)) continue;
        throw new Error(
          language === "ru"
            ? `Шаблон prompt ${sourcePath} ссылается на неустановленный skill {{${placeholder}}}. Установите навыки командой \`lfi init\`.`
            : `Prompt template ${sourcePath} references uninstalled skill {{${placeholder}}}. Install the skills with \`lfi init\`.`,
        );
      }
      if (phasePlaceholders[phase].has(placeholder)) continue;
      throw new Error(
        language === "ru"
          ? `Шаблон prompt ${sourcePath} содержит неизвестный placeholder {{${placeholder}}} для фазы ${phase}.`
          : `Prompt template ${sourcePath} contains unknown placeholder {{${placeholder}}} for the ${phase} phase.`,
      );
    }
    assertNoDirectInstalledSkillReference(
      template.content,
      installedSkills,
      language,
    );
  }
};

export const assertNoDirectInstalledSkillReference = (
  template: string,
  installedSkills: ReadonlySet<string>,
  language: Language = "en",
): void => {
  for (const match of template.matchAll(directSkillReference)) {
    const skill = match[1];
    if (!skill || !installedSkills.has(skill)) continue;
    const placeholder = skillPlaceholder(skill);
    throw new Error(
      language === "ru"
        ? `Шаблон prompt напрямую ссылается на установленный skill $${skill}. Используйте вместо него ${placeholder}.`
        : `Prompt template directly references installed skill $${skill}. Use ${placeholder} instead.`,
    );
  }
};

/**
 * Absolute paths the worker needs to keep straight. Under local isolation the
 * main checkout is mounted read-only and only the task worktree is writable;
 * an agent that `cd`s into the main checkout sees EROFS and tends to conclude
 * that the whole filesystem went read-only instead of noticing the wrong
 * path. Spelling both paths out in the constraints removes the guesswork.
 */
export interface WorkerWorkspace {
  worktreePath: string;
  repoRoot: string;
}

export const renderWorkerPrompt = (
  template: string,
  task: WorkItem,
  agent: AgentProvider,
  language: Language = "en",
  skillRoot?: string,
  workspace?: WorkerWorkspace,
): string => {
  const identifier = task.id;
  const constraints = workerConstraints(identifier, agent, language, workspace);
  const taskHeading = language === "ru" ? "Задача" : "Task";
  const constraintsHeading =
    language === "ru" ? "Ограничения LFI" : "LFI constraints";
  return `${inlineSkillPlaceholders(template
  .replaceAll("{{ISSUE_URL}}", task.sourcePath)
  .replaceAll("{{ISSUE_NUMBER}}", String(task.number))
  .replaceAll("{{ISSUE_TITLE}}", task.title)
  .replaceAll("{{TASK_ID}}", identifier), language, skillRoot)}

# ${taskHeading}

${task.body}

# ${constraintsHeading}

${constraints}
`;
};

const renderEditableTemplate = (
  template: string,
  replacements: Readonly<Record<string, string>>,
  language: Language,
  skillRoot?: string,
): string => {
  let rendered = template;
  for (const [placeholder, value] of Object.entries(replacements)) {
    rendered = rendered.replaceAll(`{{${placeholder}}}`, value);
  }
  return inlineSkillPlaceholders(rendered, language, skillRoot).trimEnd();
};

const reviewProtocol = (
  findingsPath: string,
  language: Language,
): string => language === "ru"
  ? `Не сообщай LFI замечания в свободной форме: единственный канал замечаний — указанный JSON-файл.

Findings file: ${findingsPath}

До завершения запиши в Findings file JSON-массив. Каждый элемент должен быть объектом с тремя обязательными полями: "axis" ("standards" или "spec"), "severity" ("blocking" или "advisory") и строковым "description"; он также может содержать строковое поле "failureScenario". Для блокирующего замечания обязательно непустое поле "failureScenario" с конкретным входом или состоянием и неверным поведением, к которому оно приводит. Для совещательного замечания "failureScenario" не обязательно. Если замечаний нет, запиши []. Не изменяй worktree и не создавай commit.

${completionContractCopy.ru}`
  : `Do not report findings to LFI in prose: the findings file is the only findings channel.

Findings file: ${findingsPath}

Before completing, write a JSON array to the Findings file. Every item must be an object with three required fields: "axis" ("standards" or "spec"), "severity" ("blocking" or "advisory"), and a string "description"; it may also contain a string "failureScenario". A blocking finding must provide a non-empty "failureScenario" with a concrete input or state and the incorrect behavior it causes. An advisory finding does not require a "failureScenario". Write [] when there are no findings. Do not modify the worktree or create a commit.

${completionContractCopy.en}`;

const verificationProtocol = (
  verdictsPath: string,
  originalFindings: string,
  language: Language,
): string => language === "ru"
  ? `Не сообщай LFI вердикты в свободной форме: единственный канал вердиктов — указанный JSON-файл.

Verdicts file: ${verdictsPath}

Исходные замечания (дословно):
${originalFindings}

До завершения запиши в Verdicts file JSON-массив с одной записью на каждое исходное замечание, в том же порядке. Каждая запись должна быть объектом ровно с двумя полями: "verdict" ("resolved" или "unresolved") и строковым "rationale", объясняющим вердикт. Не добавляй новые замечания. Неблокирующие наблюдения можно указать в summary блока завершения LFI: они попадут в журнал запуска и не влияют на вердикты или приёмку. Не изменяй worktree и не создавай commit.

${completionContractCopy.ru}`
  : `Do not report verdicts to LFI in prose: the verdicts file is the only verdict channel.

Verdicts file: ${verdictsPath}

Original findings (verbatim):
${originalFindings}

Before completing, write a JSON array to the Verdicts file with one item for each original finding, in the same order. Every item must be an object with exactly two fields: "verdict" ("resolved" or "unresolved") and a string "rationale" explaining the verdict. Do not add new findings. You may put non-blocking observations in the LFI completion block summary: they are recorded in the run log and do not affect verdicts or acceptance. Do not modify the worktree or create a commit.

${completionContractCopy.en}`;

/**
 * What every phase renderer below shares. Named fields rather than a tail of
 * positional arguments: with the task context added, review took seven
 * interchangeable strings, and a transposed pair renders a plausible-looking
 * prompt instead of failing.
 */
interface PhasePromptOptions {
  /** Which CLI runs the phase; the rendered text does not depend on it. */
  agent: AgentProvider;
  language?: Language;
  /** The user's own template for the phase; defaults to the stock one. */
  template?: string;
  skillRoot?: string;
  /** Task identity LFI already knows, so the phase need not rediscover it. */
  taskContext?: PromptTaskContext;
}

export interface ReviewPromptOptions extends PhasePromptOptions {
  baseRef: string;
  /** Absolute path the reviewer writes its findings to. */
  findingsPath: string;
}

export interface RemediationPromptOptions extends Omit<PhasePromptOptions, "agent"> {
  /** The blocking findings, passed to the worker verbatim. */
  findings: string;
  agent?: AgentProvider;
}

export interface ReReviewPromptOptions extends PhasePromptOptions {
  baseRef: string;
  /** Absolute path the verifier writes its verdicts to. */
  verdictsPath: string;
  /** The findings being verified, in their original order. */
  originalFindings: string;
}

export const reviewPrompt = ({
  baseRef,
  findingsPath,
  language = "en",
  template = defaultReviewPrompt(language),
  skillRoot,
  taskContext,
}: ReviewPromptOptions): string => {
  if (!isAbsolute(findingsPath)) {
    throw new Error("The review findings file path must be absolute.");
  }
  return `${renderEditableTemplate(template, {
    BASE_REF: baseRef,
    FINDINGS_FILE: findingsPath,
    ...taskContextReplacements(taskContext),
  }, language, skillRoot)}

${reviewProtocol(findingsPath, language)}
`;
};

export const remediationPrompt = ({
  findings,
  language = "en",
  template = defaultRemediationPrompt(language),
  skillRoot,
  taskContext,
}: RemediationPromptOptions): string => {
  const protocol = language === "ru"
    ? `Не добавляй изменения в индекс и не создавай commit: LFI зафиксирует исправления перед верификацией.

${completionContractCopy.ru}`
    : `Do not stage or commit the remediation: LFI will commit it before verification.

${completionContractCopy.en}`;
  return `${renderEditableTemplate(template, {
    FINDINGS: findings,
    ...taskContextReplacements(taskContext),
  }, language, skillRoot)}

${protocol}
`;
};

export const reReviewPrompt = ({
  baseRef,
  verdictsPath,
  originalFindings,
  language = "en",
  template = defaultReReviewPrompt(language),
  skillRoot,
  taskContext,
}: ReReviewPromptOptions): string => {
  if (!isAbsolute(verdictsPath)) {
    throw new Error("The verification verdicts file path must be absolute.");
  }
  return `${renderEditableTemplate(template, {
    BASE_REF: baseRef,
    FINDINGS_FILE: verdictsPath,
    FINDINGS: originalFindings,
    ...taskContextReplacements(taskContext),
  }, language, skillRoot)}

${verificationProtocol(verdictsPath, originalFindings, language)}
`;
};

interface LocalizedConstraint {
  en: string;
  ru: string;
}

const workerConstraintCopy: readonly LocalizedConstraint[] = [
  {
    en: "Read the applicable AGENTS.md files and use installed user skills.",
    ru: "Прочитай применимые файлы AGENTS.md и используй установленные пользовательские skills.",
  },
  {
    en: "Schema changes, non-destructive migrations, dependencies, lockfile edits, root configuration, and file moves required by this task are pre-approved.",
    ru: "Изменения схемы, неразрушительные миграции, зависимости, lockfile, корневая конфигурация и перемещения файлов, необходимые для этой задачи, заранее разрешены.",
  },
  {
    en: "Never deploy, use production SSH, modify production data, delete database volumes, expose secrets, or force-push.",
    ru: "Никогда не выполняй deploy, не используй production SSH, не изменяй production-данные, не удаляй тома баз данных, не раскрывай секреты и не делай force-push.",
  },
  {
    en: `Use ${skillPlaceholder("tdd")} where appropriate. During implementation, use focused tests and typechecking as feedback.`,
    ru: `Используй ${skillPlaceholder("tdd")}, где это уместно. Во время реализации используй узкие тесты и typecheck как быструю обратную связь.`,
  },
  {
    en: "Do not include secrets, credentials, tokens, prompts containing them, or process environments in logs.",
    ru: "Не включай в логи секреты, учётные данные, токены, содержащие их prompts или окружение процессов.",
  },
  {
    en: "Before reporting that a command is blocked or failed, actually run the command and cite its observed stderr or exit code. Do not infer filesystem restrictions from sandbox descriptions or permission metadata.",
    ru: "Перед сообщением, что команда заблокирована или завершилась ошибкой, фактически выполни команду и приведи наблюдаемый stderr или exit code. Не делай вывод об ограничениях файловой системы из описания sandbox или метаданных разрешений.",
  },
  {
    en: "Do not stage or commit changes yourself. LFI records the final worktree after you report successful completion.",
    ru: "Не добавляй изменения в индекс и не создавай commit самостоятельно. LFI зафиксирует итоговый worktree после сообщения об успешном завершении.",
  },
  {
    en: completionContractCopy.en,
    ru: completionContractCopy.ru,
  },
];

const workspaceConstraint = (
  workspace: WorkerWorkspace,
  language: Language,
): string =>
  language === "ru"
    ? `Рабочий каталог задачи — worktree \`${workspace.worktreePath}\`; это единственное место, куда разрешена запись. Основной checkout \`${workspace.repoRoot}\` доступен только для чтения и не твой: не делай в него \`cd\` и не редактируй пути под ним. Ошибка EROFS означает, что путь указан вне worktree, а не что файловая система сломалась.`
    : `The task working directory is the worktree \`${workspace.worktreePath}\`; it is the only writable location. The main checkout \`${workspace.repoRoot}\` is read-only and off-limits: never \`cd\` into it or edit paths under it. An EROFS error means the path is outside the worktree, not that the filesystem broke.`;

const workerConstraints = (
  identifier: string,
  agent: AgentProvider,
  language: Language,
  workspace?: WorkerWorkspace,
): string =>
  [
    language === "ru"
      ? `Работай только над ${identifier}.`
      : `Work only on ${identifier}.`,
    ...(workspace ? [workspaceConstraint(workspace, language)] : []),
    ...workerConstraintCopy.map((copy) => expandSkillPlaceholders(agent, copy[language])),
  ]
    .map((constraint) => `- ${constraint}`)
    .join("\n");

export interface MergerPromptOptions
  extends Omit<PhasePromptOptions, "taskContext"> {
  /** What the integration model is asked to resolve, in its own words. */
  context: string;
  /** When set, the only paths the merger may touch. */
  allowedPaths?: readonly string[];
}

export const mergerPrompt = ({
  context,
  language = "en",
  allowedPaths,
  template = defaultMergePrompt(language),
  skillRoot,
}: MergerPromptOptions): string => {
  const scope = allowedPaths
    ? language === "ru"
      ? `
Область исправления проверки:
${allowedPaths.map((path) => `- ${path}`).join("\n")}

Не изменяй пути вне этого списка.
`
      : `
Validation repair scope:
${allowedPaths.map((path) => `- ${path}`).join("\n")}

Do not modify paths outside this list.
`
    : "";
  const protocol = language === "ru"
    ? `Не добавляй изменения в индекс и не создавай commit: после успешного завершения это сделает LFI.

${completionContractCopy.ru}`
    : `Do not stage or commit the resolution; LFI records it after you report successful completion.

${completionContractCopy.en}`;
  return `${renderEditableTemplate(template, {
    INTEGRATION_CONTEXT: context,
    ALLOWED_PATHS: scope,
  }, language, skillRoot)}

${protocol}
`;
};
