import { appendFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";

import { runAgent, type AgentRunResult } from "./agent-provider.js";
import {
  completionBlockClose,
  completionBlockOpen,
} from "./completion-result.js";
import { loadConfig, logFileByteLimit, resolveWorkerModel } from "./config.js";
import { git } from "./git.js";
import { localize, type Language } from "./i18n.js";
import { loadLocalTracker } from "./local-tracker.js";
import {
  formatRunLogSection,
  redactSensitiveText,
  type RunLogContext,
} from "./logs.js";
import { runCommand } from "./process.js";
import { selectPlanUnits, type PlanUnit } from "./plan-units.js";
import {
  formatStagePlan,
  formatStagePlanCommand,
  planBlockClose,
  planBlockOpen,
  readStagePlan,
  stagePlanSelection,
  type StagePlan,
} from "./stage-plan-answer.js";
import type { TaskSelection } from "./task-selector.js";

export { selectPlanUnits, type PlanUnit } from "./plan-units.js";
export {
  formatStagePlan,
  formatStagePlanCommand,
  readStagePlan,
  stagePlanSelection,
  type StagePlan,
} from "./stage-plan-answer.js";

const describeUnit = (unit: PlanUnit, language: Language): string => {
  const none = localize(language, "none", "нет");
  const blockers = (ids: readonly string[]): string =>
    ids.length > 0 ? ids.join(", ") : none;
  const lines = [
    `### ${unit.id} — ${unit.slug} (${
      unit.kind === "spec"
        ? localize(language, "specification", "спецификация")
        : localize(language, "task", "задача")
    })`,
    "",
    `${localize(language, "Blocked by units of this plan", "Blocked by на единицы этого плана")}: ${blockers(unit.blockedBy)}`,
  ];
  if (unit.tasks.length > 0) {
    lines.push("", `${localize(language, "Tasks", "Задачи")}:`);
    for (const task of unit.tasks) {
      lines.push(
        `- ${task.id} [${task.status}] ${task.title} — Blocked by: ${blockers(task.blockedBy)}`,
      );
    }
  }
  lines.push("", unit.body.trim());
  return lines.join("\n");
};

/**
 * What the planning agent is told. It decides from the meaning of the texts,
 * reaches for the code only to settle an overlap the texts leave unclear, and
 * answers with a strict plan block beside LFI's usual completion block.
 */
export const stagePlanPrompt = (
  units: readonly PlanUnit[],
  language: Language,
  revision?: { answer: string; violations: readonly string[] },
): string => {
  const example = JSON.stringify({
    stages: [[units[0]?.id ?? "LFI-1"], units.slice(1).map((unit) => unit.id)],
    reasons: Object.fromEntries(units.map((unit) => [unit.id, "…"])),
  });
  const instructions = localize(
    language,
    `You are planning the order in which LFI runs the selected work. Do not implement anything and do not change any file: the repository is a snapshot of HEAD for reading only.

Decide from the meaning of the specifications which unit depends on which — one introduces an entity another relies on, two change the same thing — and what can safely run at the same time. Look into the code only to confirm or refute an overlap the texts leave unclear.

Rules:
- Stages run one after another; units within a stage run in parallel.
- Every unit below appears in exactly one stage; use no other ids and no empty stages.
- A unit never goes into an earlier stage than a unit that blocks it through Blocked by; the same stage is allowed.
- Give every unit one sentence, in English, on why it sits in its stage.

Answer with exactly one block of strict JSON: "stages" lists the stages in execution order, each an array of unit ids; "reasons" maps each unit id to its sentence. For example:
${planBlockOpen}
${example}
${planBlockClose}`,
    `Ты планируешь порядок, в котором LFI выполнит выбранную работу. Ничего не реализуй и не меняй файлы: репозиторий — снимок HEAD только для чтения.

Реши по смыслу спецификаций, что от чего зависит — одна вводит сущность, на которую опирается другая, две меняют одно и то же — и что можно безопасно делать одновременно. В код смотри только чтобы подтвердить или опровергнуть пересечение, когда по текстам неясно.

Правила:
- Этапы выполняются один за другим; единицы внутри этапа — параллельно.
- Каждая единица ниже встречается ровно в одном этапе; других id и пустых этапов нет.
- Единица не может стоять в более раннем этапе, чем единица, блокирующая её через Blocked by; тот же этап допустим.
- Для каждой единицы дай одно предложение на русском о том, почему она в своём этапе.

Ответь ровно одним блоком строгого JSON: "stages" — этапы в порядке выполнения, каждый — массив id единиц; "reasons" сопоставляет каждому id его предложение. Например:
${planBlockOpen}
${example}
${planBlockClose}`,
  );
  const correction = revision
    ? `\n\n${localize(
        language,
        "Your previous answer broke these rules; answer again with a corrected plan:",
        "Предыдущий ответ нарушил эти правила; ответь заново исправленным планом:",
      )}\n${revision.violations.map((violation) => `- ${violation}`).join("\n")}\n\n${localize(language, "Previous answer:", "Предыдущий ответ:")}\n${revision.answer.trim()}`
    : "";
  const completion = localize(
    language,
    `After the plan block, end your final response with this LFI completion block, using exactly these tags:
${completionBlockOpen}
{"status":"completed","summary":"Planned the stages."}
${completionBlockClose}`,
    `После блока плана заверши финальный ответ этим блоком завершения LFI, используя в точности эти теги:
${completionBlockOpen}
{"status":"completed","summary":"Этапы спланированы."}
${completionBlockClose}`,
  );
  return `${instructions}${correction}

## ${localize(language, "Units", "Единицы")}

${units.map((unit) => describeUnit(unit, language)).join("\n\n")}

${completion}
`;
};

export interface StagePlanOptions {
  cwd: string;
  language: Language;
  /** Tracker identifiers as selected; empty for all open work. */
  selectedIds: readonly string[];
  /** Run the plan without asking. */
  yes: boolean;
  /** Whether there is a terminal to ask on. */
  interactive?: boolean;
  confirm?: (question: string) => Promise<boolean>;
  /** Starts an ordinary staged run; the plan never runs work on its own. */
  run: (selection: TaskSelection) => Promise<number>;
  output?: { log: (message: string) => void; error: (message: string) => void };
}

const confirmOnTerminal = async (question: string): Promise<boolean> => {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^(?:y|yes|д|да)$/iu.test((await input.question(question)).trim());
  } finally {
    input.close();
  }
};

class PlanningFailure extends Error {}

/**
 * Adds lines to the plan log. Written right after an agent session they land
 * in that session's section, so `lfi logs plan` shows the session and its
 * outcome together.
 */
const recordPlan = async (
  cwd: string,
  lines: readonly string[],
): Promise<void> => {
  const logsRoot = join(cwd, ".lfi", "logs");
  await mkdir(logsRoot, { recursive: true });
  await appendFile(
    join(logsRoot, "plan.log"),
    redactSensitiveText(`${lines.join("\n")}\n`),
  );
};

const agentFailure = (result: AgentRunResult, language: Language): string =>
  result.providerLimitReached
    ? localize(
        language,
        `Planning agent reached the provider limit${result.providerLimitResetHint ? `: ${result.providerLimitResetHint}` : "."}`,
        `Агент планирования упёрся в лимит провайдера${result.providerLimitResetHint ? `: ${result.providerLimitResetHint}` : "."}`,
      )
    : localize(
        language,
        `Planning agent failed: ${result.summary}`,
        `Агент планирования завершился с ошибкой: ${result.summary}`,
      );

/**
 * Asks the planning agent for an order, on an export of HEAD that exists only
 * for this question. The boundary makes an agent's worktree and Git directory
 * writable, so the agent is handed a throwaway copy of each rather than the
 * repository's: it reads the committed code, and nothing it does reaches the
 * operator's tree, refs, or tracker. One invalid answer earns one revision;
 * there is no fallback.
 */
const consultAgent = async (
  options: StagePlanOptions,
  units: readonly PlanUnit[],
): Promise<StagePlan> => {
  const lfiRoot = join(options.cwd, ".lfi");
  const config = await loadConfig(join(lfiRoot, "config.env"));
  const target = resolveWorkerModel(config, "deep");
  const startedAt = new Date().toISOString();
  const logsRoot = join(lfiRoot, "logs");
  const scratch = join(
    lfiRoot,
    "worktrees",
    `plan-${startedAt.replaceAll(":", "-")}`,
  );
  const snapshot = join(scratch, "tree");
  const gitDirectory = join(scratch, "git");
  const archive = join(scratch, "head.tar");
  const record = (lines: readonly string[]): Promise<void> =>
    recordPlan(options.cwd, lines);
  try {
    await mkdir(snapshot, { recursive: true });
    await mkdir(gitDirectory, { recursive: true });
    await git(options.cwd, ["archive", "--format=tar", "-o", archive, "HEAD"]);
    const extracted = await runCommand("tar", ["-xf", archive, "-C", snapshot]);
    if (extracted.exitCode !== 0) throw new Error(extracted.stderr.trim());
    await rm(archive);
    const ask = async (
      attempt: number,
      revision?: { answer: string; violations: string[] },
    ): Promise<StagePlan> => {
      const log: RunLogContext = {
        directory: logsRoot,
        startedAt,
        iteration: attempt,
        maxFileBytes: logFileByteLimit(config),
      };
      const result = await runAgent({
        agent: target.agent,
        cwd: snapshot,
        prompt: stagePlanPrompt(units, options.language, revision),
        model: target.model,
        reasoning: target.reasoning,
        gitDirectory,
        log,
        logName: "plan",
        idleTimeoutMinutes: config.IDLE_TIMEOUT_MINUTES,
        isolationProvider: config.ISOLATION_PROVIDER,
        excludedTools: config.EXCLUDED_TOOLS,
        prefix: "plan",
        language: options.language,
      });
      if (result.exitCode !== 0 || result.status !== "completed") {
        const message = agentFailure(result, options.language);
        await record([message]);
        throw new PlanningFailure(message);
      }
      const reading = readStagePlan(result.agentMessages, units, options.language);
      if (reading.ok) return reading.plan;
      const violations = reading.violations.map((violation) => `- ${violation}`);
      await record([
        localize(options.language, "Plan rejected:", "План отклонён:"),
        ...violations,
      ]);
      if (attempt > 1) {
        throw new PlanningFailure(
          [
            localize(
              options.language,
              "The planning agent answered with an invalid plan twice:",
              "Агент планирования дважды ответил неверным планом:",
            ),
            ...violations,
          ].join("\n"),
        );
      }
      return ask(attempt + 1, {
        answer: result.agentMessages,
        violations: reading.violations,
      });
    };
    return await ask(1);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
};

/**
 * `lfi plan`: has an agent order the selected work into stages and offers to
 * run them through the ordinary staged run. It only advises — the tracker is
 * read, never written, and it takes no run lock, so it can sit beside a run.
 */
export const planStages = async (options: StagePlanOptions): Promise<number> => {
  const output = options.output ?? {
    log: (message: string) => console.log(message),
    error: (message: string) => console.error(message),
  };
  const language = options.language;
  const tracker = await loadLocalTracker(join(options.cwd, ".scratch"), {
    allowPlacementDrift: true,
  });
  const { units, skipped } = selectPlanUnits(tracker, options.selectedIds);
  for (const { id } of skipped) {
    output.log(
      localize(language, `${id} is already closed, skipped.`, `${id} уже закрыта, пропущена.`),
    );
  }
  if (units.length === 0) {
    output.log(localize(language, "Nothing to plan.", "Нечего планировать."));
    return 0;
  }
  let plan: StagePlan;
  if (units.length === 1) {
    plan = { stages: [[units[0]!.id]], reasons: new Map() };
  } else {
    try {
      plan = await consultAgent(options, units);
    } catch (error) {
      if (!(error instanceof PlanningFailure)) throw error;
      output.error(error.message);
      return 1;
    }
  }
  const selection = stagePlanSelection(plan, units);
  const command = `${localize(language, "Command", "Команда")}: ${formatStagePlanCommand(selection)}`;
  // A single unit has nothing to order, so there is no plan to show beyond
  // its command; it is still logged, with a section of its own since no agent
  // session opened one.
  const lines = units.length > 1
    ? [...formatStagePlan(plan, units, language), "", command]
    : [command];
  for (const line of lines) output.log(line);
  if (units.length === 1) {
    await recordPlan(options.cwd, [
      formatRunLogSection(new Date().toISOString(), 0, command).trimEnd(),
    ]);
  } else {
    await recordPlan(options.cwd, lines);
  }
  const launch = options.yes ||
    (options.interactive === true &&
      await (options.confirm ?? confirmOnTerminal)(
        localize(language, "Run it? [y/N] ", "Запустить? [y/N] "),
      ));
  if (!launch) return 0;
  try {
    return await options.run(selection);
  } catch (error) {
    output.error(error instanceof Error ? error.message : String(error));
    output.log(command);
    return 1;
  }
};
