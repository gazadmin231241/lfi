import { access } from "node:fs/promises";
import { join } from "node:path";

import type { Language } from "./i18n.js";
import { localize, pluralizeRu } from "./i18n.js";
import type { OriginRefresh } from "./git.js";
import type { RunOutput } from "./logs.js";
import type { ExecutionTier } from "./execution-tier.js";
import type { ReasoningEffort } from "./config.js";
import type { AgentModel } from "./config.js";
import { formatRunMetrics, type RunMetricsReport } from "./run-metrics.js";
import type { IntegrationPhaseEvent } from "./runner-support.js";
import { TRACKER_ARCHIVE_DIRECTORY } from "./tracker-layout.js";
import type { TrackerArchiveResult } from "./tracker-archive.js";

const majorRule = "=".repeat(50);
const minorRule = "-".repeat(50);

const section = (rule: string, title: string, body: string): string =>
  `\n${rule}\n${title}\n${rule}\n\n${body}`;

export const printIteration = (
  output: RunOutput,
  language: Language,
  stage: number,
  ids: readonly string[],
): void => {
  const title = `${localize(language, "Iteration", "Итерация")} ${stage}`;
  const runnable = localize(language, "Runnable", "Доступны");
  output.log(section(majorRule, title, `  ${runnable}: ${ids.join(", ")}`));
};

// Closes the iteration header once streamed agent output starts, so the
// task blocks above stay readable as a block instead of blending into logs.
export const printIterationHeaderClosed = (output: RunOutput): void => {
  output.log(`\n${majorRule}\n\n`);
};

export const printWorkStarted = (
  output: RunOutput,
  language: Language,
  id: string,
  target: AgentModel,
  reasoning: ReasoningEffort,
): void => {
  const modelName = target.model
    ? `${target.agent}:${target.model}`
    : localize(language, "Codex default", "по умолчанию Codex");
  // The line itself means the task started; a separate caption would repeat
  // that once per task without saying anything new.
  output.log(`  ${id} · ${modelName} · ${reasoning}`);
};

export const printWorkFinished = (
  output: RunOutput,
  language: Language,
  id: string,
  accepted: boolean,
  validationPending = false,
): void => {
  const status = validationPending
    ? localize(
      language,
      "Implementation and review completed; validation repair is pending",
      "Реализация и ревью завершены; требуется ремонт проверки",
    )
    : localize(
      language,
      accepted ? "Implementation completed" : "Implementation incomplete",
      accepted ? "Реализация завершена" : "Реализация не завершена",
    );
  output.log(
    `\n  ${id}\n    ${status}`,
  );
};

export const printOriginRefresh = (
  output: RunOutput,
  language: Language,
  id: string,
  refresh: OriginRefresh,
): void => {
  const { branch } = refresh;
  if (refresh.outcome === "up-to-date") return;
  if (refresh.outcome === "fast-forwarded") {
    output.log(
      `    ${localize(
        language,
        `${id}: worktree fast-forwarded to origin/${branch}`,
        `${id}: worktree обновлён до origin/${branch}`,
      )}`,
    );
    return;
  }
  const reason = {
    detached: localize(language, "HEAD is detached", "HEAD отсоединён"),
    dirty: localize(
      language,
      "worktree has uncommitted changes",
      "в worktree есть незакоммиченные изменения",
    ),
    "fetch-failed": localize(
      language,
      `could not fetch origin/${branch}`,
      `не удалось получить origin/${branch}`,
    ),
    diverged: localize(
      language,
      `the branch has diverged from origin/${branch}`,
      `ветка разошлась с origin/${branch}`,
    ),
  }[refresh.reason];
  output.log(
    `    ${localize(
      language,
      `${id}: reusing the worktree as-is — ${reason}`,
      `${id}: worktree переиспользуется как есть — ${reason}`,
    )}`,
  );
};

export const printWorktreePreserved = (
  output: RunOutput,
  language: Language,
  id: string,
  path: string,
  branch: string,
): void => {
  output.log(
    `    ${localize(
      language,
      `${id}: worktree preserved at ${path} — it has uncommitted changes.\n      To review: cd ${path}\n      To clean up: git worktree remove --force ${path} && git branch -D ${branch}`,
      `${id}: worktree сохранён в ${path} — в нём есть незакоммиченные изменения.\n      Посмотреть: cd ${path}\n      Удалить: git worktree remove --force ${path} && git branch -D ${branch}`,
    )}`,
  );
};

export const printIntegrationStarted = (
  output: RunOutput,
  language: Language,
  branches: readonly { id: string; branch: string }[],
): void => {
  const title = localize(language, "Integration", "Интеграция");
  output.log(
    section(
      minorRule,
      title,
      `${branches
        .map(
          ({ id, branch }) =>
            `    ${localize(language, "Merging branch", "Объединение ветки")}: ${branch} (${id})`,
        )
        .join("\n")}`,
    ),
  );
};

export const formatIntegrationPhase = (
  language: Language,
  event: IntegrationPhaseEvent,
): string => {
  switch (event.kind) {
    case "worktree-setup":
      return `    ${localize(
        language,
        "Preparing worktree for integration...",
        "Подготовка worktree для интеграции...",
      )}`;
    case "setup": {
      const counter = `[${event.step}/${event.totalSteps}]`;
      return event.phase === "baseline"
        ? `      ${counter} ${localize(
            language,
            "Base revision: refreshing worktree...",
            "Базовая ревизия: обновление worktree...",
          )}`
        : `    ${counter} ${localize(
            language,
            "Refreshing integration worktree...",
            "Обновление общего worktree...",
          )}`;
    }
    case "validate": {
      const counter = `[${event.step}/${event.totalSteps}]`;
      return event.phase === "baseline"
        ? `      ${counter} ${localize(
            language,
            "Base revision: validating...",
            "Базовая ревизия: проверка...",
          )}`
        : `    ${counter} ${localize(
            language,
            "Validating combined changes...",
            "Проверка объединённых изменений...",
          )}`;
    }
    case "retry": {
      if (event.phase === "baseline") {
        return `      ${localize(
          language,
          `Base revision: retrying validation (${event.retry}/${event.maxRetries})...`,
          `Базовая ревизия: повтор проверки (${event.retry}/${event.maxRetries})...`,
        )}`;
      }
      if (event.repairAttempt !== undefined && event.maxRepairs !== undefined) {
        return `    ${localize(
          language,
          `Retrying validation after repair ${event.repairAttempt}/${event.maxRepairs} (retry ${event.retry}/${event.maxRetries})...`,
          `Повтор проверки после ремонта ${event.repairAttempt}/${event.maxRepairs} (повтор ${event.retry}/${event.maxRetries})...`,
        )}`;
      }
      return `    ${localize(
        language,
        `Retrying validation (${event.retry}/${event.maxRetries})...`,
        `Повтор проверки (${event.retry}/${event.maxRetries})...`,
      )}`;
    }
    case "baseline-start":
      return `    ${localize(
        language,
        "Checking base revision (baseline)...",
        "Проверка базовой ревизии (baseline)...",
      )}`;
    case "repair":
      return `    ${localize(
        language,
        `Repairing validation with merger (${event.repairAttempt}/${event.maxRepairs})...`,
        `Ремонт проверки (merger ${event.repairAttempt}/${event.maxRepairs})...`,
      )}`;
    case "post-repair":
      return `    ${localize(
        language,
        `Re-validating after repair (${event.repairAttempt}/${event.maxRepairs})...`,
        `Повторная проверка после ремонта (${event.repairAttempt}/${event.maxRepairs})...`,
      )}`;
  }
};

export const printIntegrationPhase = (
  output: RunOutput,
  language: Language,
  event: IntegrationPhaseEvent,
): void => {
  output.log(formatIntegrationPhase(language, event));
};

/**
 * A run without `VALIDATE_COMMAND` is legitimate: a project that has only just
 * been planned has nothing to run yet. The run says so once at the start so a
 * merge into the base branch is never mistaken for a validated one.
 */
export const printValidationDisabled = (
  output: RunOutput,
  language: Language,
): void => {
  output.log(
    `    ${localize(
      language,
      "VALIDATE_COMMAND is empty: changes are merged without validation. Set it in .lfi/config.env once the project has a check to run.",
      "VALIDATE_COMMAND пуст: изменения сливаются без проверки. Укажите её в .lfi/config.env, когда в проекте появится что проверять.",
    )}`,
  );
};

export const printIntegrationCompleted = (
  output: RunOutput,
  language: Language,
  branch: string,
  validated = true,
): void => {
  output.log(
    `    ${validated ? localize(
      language,
      "Combined validation passed",
      "Проверка объединённых изменений пройдена",
    ) : localize(
      language,
      "Combined changes assembled (validation disabled)",
      "Объединённые изменения собраны (проверка отключена)",
    )}\n    ${localize(
      language,
      `Changes merged into ${branch}`,
      `Изменения добавлены в ${branch}`,
    )}`,
  );
};

export const printDefaultBranchReconciled = (
  output: RunOutput,
  language: Language,
  branch: string,
): void => {
  output.log(
    `    ${localize(
      language,
      `Local ${branch} fast-forwarded to origin/${branch}`,
      `Локальная ${branch} обновлена до origin/${branch}`,
    )}`,
  );
};

export const printDefaultBranchPushed = (
  output: RunOutput,
  language: Language,
  branch: string,
): void => {
  output.log(
    `    ${localize(
      language,
      `Local ${branch} published to origin/${branch}`,
      `Локальная ${branch} опубликована в origin/${branch}`,
    )}`,
  );
};

/**
 * Reports what the tracker archive swallowed at the start of the run: a counted
 * line on screen, because a screenful of retired document names buys nothing,
 * and the whole list in the journal, because the one document a person came
 * looking for has to be findable. A run that archived nothing says nothing.
 */
export const printTrackerArchive = (
  output: RunOutput,
  language: Language,
  result: TrackerArchiveResult,
): void => {
  const { archived, collisions } = result;
  if (archived.length > 0) {
    output.log(
      `    ${localize(
        language,
        `Archived ${archived.length} tracker document(s) into .scratch/${TRACKER_ARCHIVE_DIRECTORY}`,
        `Архивировано ${archived.length} ${pluralizeRu(
          archived.length,
          "документ",
          "документа",
          "документов",
        )} трекера в .scratch/${TRACKER_ARCHIVE_DIRECTORY}`,
      )}`,
    );
    output.record?.(
      [
        `    ${localize(
          language,
          `Archived into .scratch/${TRACKER_ARCHIVE_DIRECTORY}:`,
          `Архивировано в .scratch/${TRACKER_ARCHIVE_DIRECTORY}:`,
        )}`,
        ...archived.map((name) => `      ${name}`),
      ].join("\n"),
    );
  }
  if (collisions.length > 0) {
    output.log(
      `    ${localize(
        language,
        `Left in place, the archive already holds the name: ${collisions.join(", ")}`,
        `Оставлено на месте, имя уже занято в архиве: ${collisions.join(", ")}`,
      )}`,
    );
  }
};

export const printPushNote = (
  output: RunOutput,
  message: string,
): void => output.log(`    ${message}`);

export const printIntegrationFailed = async (
  output: RunOutput,
  language: Language,
  reason: string,
  validationCommand: string | undefined,
  logsRoot: string,
): Promise<void> => {
  const detail = reason
    .split("\n")
    .filter((line) => line.trim())
    .slice(-20)
    .map((line) => `      ${line}`)
    .join("\n");
  const command = validationCommand
    ? `\n    ${localize(language, "Validation command", "Команда проверки")}: ${validationCommand}`
    : "";
  const fullOutput = await access(join(logsRoot, "integration.log"))
    .then(
      () =>
        `\n    ${localize(
          language,
          "Full output",
          "Полный вывод",
        )}: .lfi/logs/integration.log`,
    )
    .catch(() => "");
  output.error(
    `    ${localize(
      language,
      "Integration failed",
      "Интеграция завершилась с ошибкой",
    )}${command}\n${detail}${fullOutput}`,
  );
};

/**
 * The block that tells the user a light tier task took the lightened path.
 * Without it the lower bar would be invisible: the task simply lands accepted
 * with no sign that blocking findings went unaddressed.
 */
export const lightTierReviewNotice = (
  language: Language,
  id: string,
  mode: "advisory" | "off",
  unaddressed: readonly string[],
): string[] => {
  if (mode === "off") {
    return [localize(
      language,
      `${id}: light tier — the review stage was skipped (LIGHT_TIER_REVIEW=off).`,
      `${id}: уровень light — этап ревью пропущен (LIGHT_TIER_REVIEW=off).`,
    )];
  }
  const count = unaddressed.length;
  const head = localize(
    language,
    `${id}: light tier — review ran without remediation (LIGHT_TIER_REVIEW=advisory);`,
    `${id}: уровень light — ревью выполнено без цикла исправления (LIGHT_TIER_REVIEW=advisory);`,
  );
  if (count === 0) {
    return [`${head} ${localize(
      language,
      "no blocking findings were reported.",
      "блокирующих замечаний нет.",
    )}`];
  }
  const kept = localize(
    language,
    `${count} blocking ${count === 1 ? "finding" : "findings"} ${count === 1 ? "was" : "were"} kept as advisory and left unaddressed:`,
    `${count} ${pluralizeRu(
      count,
      "блокирующее замечание",
      "блокирующих замечания",
      "блокирующих замечаний",
    )} ${
      count % 10 === 1 && count % 100 !== 11
        ? "записано как совещательное и не отработано:"
        : "записаны как совещательные и не отработаны:"
    }`,
  );
  return [`${head} ${kept}`, ...unaddressed.map((text) => `      - ${text}`)];
};

export const printLightTierReviewNotice = (
  output: RunOutput,
  language: Language,
  id: string,
  mode: "advisory" | "off",
  unaddressed: readonly string[],
): void => {
  output.log(`    ${lightTierReviewNotice(language, id, mode, unaddressed).join("\n")}`);
};

const taskLogName = (id: string): string =>
  id.startsWith("#") ? `issue-${id.slice(1)}` : id;

export const reportUnavailableModelSkip = (
  output: RunOutput,
  language: Language,
  reportedIds: Set<string>,
  id: string,
  tier: ExecutionTier,
  target: AgentModel,
): string => {
  const summary = localize(
    language,
    `${id} was skipped because model ${target.model} for agent ${target.agent}, configured through the ${tier} tier mapping, is unavailable.`,
    `${id} пропущена: модель ${target.model} для агента ${target.agent}, настроенная маршрутизацией уровня ${tier}, недоступна.`,
  );
  if (!reportedIds.has(id)) {
    output.error(summary);
    reportedIds.add(id);
  }
  return summary;
};

/**
 * Announces that the provider's usage/session allowance is exhausted and the
 * run is stopping rather than continuing to spend attempts that will fail
 * for the same reason. `resetHint`, when the provider named one, is its own
 * unparsed text (e.g. "3:40pm (Europe/Moscow)") — LFI never tries to parse
 * or wait it out itself.
 */
export const reportProviderLimitStop = (
  output: RunOutput,
  language: Language,
  resetHint: string | undefined,
): void => {
  const message = resetHint
    ? localize(
        language,
        `Provider usage limit reached; the run is stopping and will not start new tasks. It resets ${resetHint}.`,
        `Лимит провайдера исчерпан; запуск остановлен и не будет начинать новые задачи. Сброс: ${resetHint}.`,
      )
    : localize(
        language,
        "Provider usage limit reached; the run is stopping and will not start new tasks.",
        "Лимит провайдера исчерпан; запуск остановлен и не будет начинать новые задачи.",
      );
  output.error(message);
};

export const printRunSummary = async (
  output: RunOutput,
  language: Language,
  completed: readonly string[],
  unresolved: readonly [string, string][],
  logsRoot: string,
  validationPending: ReadonlySet<string> = new Set(),
  metrics?: RunMetricsReport,
): Promise<void> => {
  const title = localize(language, "Summary", "Итог");
  const lines: string[] = [];
  if (completed.length > 0) {
    lines.push(
      `  ${localize(language, "Completed", "Завершено")}: ${completed.join(", ")}`,
    );
  }
  const awaitingRepair = unresolved.filter(([id]) => validationPending.has(id));
  const incomplete = unresolved.filter(([id]) => !validationPending.has(id));
  if (awaitingRepair.length > 0) {
    lines.push(
      `  ${localize(
        language,
        "Validation repair pending",
        "Ожидают ремонта проверки",
      )}: ${awaitingRepair.map(([id]) => id).join(", ")}`,
    );
  }
  if (incomplete.length > 0) {
    lines.push(
      `  ${localize(language, "Incomplete", "Не завершено")}: ${incomplete
        .map(([id]) => id)
        .join(", ")}`,
    );
  }
  if (unresolved.length > 0) {
    for (const [id, reason] of unresolved) {
      const firstLine = reason.split("\n").find((line) => line.trim()) ?? reason;
      lines.push(`    ${id}: ${firstLine}`);
      const name = taskLogName(id);
      const taskLog = validationPending.has(id)
        ? `${name}-validation.log`
        : `${name}.log`;
      if (await access(join(logsRoot, taskLog)).then(() => true).catch(() => false)) {
        lines.push(
          `      ${localize(language, "Log", "Лог")}: .lfi/logs/${taskLog}`,
        );
      }
    }
  }
  if (lines.length === 0) {
    lines.push(
      `  ${localize(language, "No runnable tasks", "Нет доступных задач")}`,
    );
  }
  // A run that called no agent has nothing to account for, and an empty block
  // would only add noise to the summary it is meant to explain.
  if (metrics && metrics.totals.calls > 0) {
    lines.push(
      "",
      ...formatRunMetrics(metrics, language).map((line) => `  ${line}`),
    );
  }
  output.log(section(minorRule, title, lines.join("\n")));
};
