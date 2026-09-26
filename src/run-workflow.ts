import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { forgetAttemptCheckpoint } from "./accepted-attempts.js";
import { attemptWork } from "./attempt-work.js";
import { mapConcurrent } from "./concurrency.js";
import {
  agentModelKey,
  loadConfig,
  logFileByteLimit,
  resolveWorkerModel,
} from "./config.js";
import {
  gitCommonDirectory,
  gitMove,
  reconcileDefaultBranch,
  removeWorktreeAndBranch,
} from "./git.js";
import { localize, type Language } from "./i18n.js";
import { integrateAttempts } from "./integration.js";
import { configureLocalTrackerStorage } from "./local-setup.js";
import {
  loadLocalTracker,
  runnableLocalTasks,
  type LocalTracker,
  type TrackerDocument,
} from "./local-tracker.js";
import { recordLocalCompletion } from "./local-run-state.js";
import { createRunOutput, pruneExpiredRunLogs } from "./logs.js";
import { isShutdownRequested } from "./process.js";
import { acquireRunLock } from "./run-lock.js";
import {
  loadPromptTemplates,
  validatePromptTemplates,
} from "./prompts.js";
import { printDefaultBranchPushed, printDefaultBranchReconciled, printIntegrationCompleted, printIntegrationFailed, printIntegrationStarted, printIteration, printIterationHeaderClosed, printPushNote, printRunSummary, printTrackerArchive, printValidationDisabled, printValidationStarted, printWorkFinished, printWorkStarted, printWorktreePreserved, reportProviderLimitStop, reportUnavailableModelSkip } from "./run-display.js";
import { saveRunSummary } from "./run-history.js";
import { createRunMetrics } from "./run-metrics.js";
import { listWork } from "./run-source.js";
import type { Attempt } from "./runner-types.js";
import type { TaskSelection } from "./task-selector.js";
import {
  checkpointTracker,
  ValidationFailure,
} from "./runner-support.js";
import { installedSkillNames } from "./skills.js";
import { archiveClosedTrackerDocuments } from "./tracker-archive.js";
import { loadReconciledLocalTracker } from "./tracker-files.js";

// The first of the given attempts reporting the provider's usage allowance
// exhausted, or undefined when none did. Applied to each attempt as it
// finishes, so the stage stops handing out work the moment one reports the
// limit. Exported so the stop policy is testable against fixture attempts.
export const detectProviderLimitStop = (
  attempts: readonly Attempt[],
): { taskId: string; resetHint: string | undefined } | undefined => {
  const hit = attempts.find((attempt) => attempt.providerLimitReached);
  return hit
    ? { taskId: hit.task.id, resetHint: hit.providerLimitResetHint }
    : undefined;
};

// What still holds a task back: its blockers, including any stage wait, that
// the tracker does not yet record as done.
const unfinishedBlockers = (
  tracker: LocalTracker,
  task: TrackerDocument,
): string[] =>
  task.blockedBy.filter(
    (id) =>
      tracker.tasks.find((candidate) => candidate.id === id)?.status !==
      "completed",
  );

export const runLfi = async (
  cwd: string,
  language: Language,
  selection: TaskSelection = [],
  // What this one run was told to do differently from the configuration it
  // otherwise reads. A threshold typed for a single run has to beat the key.
  overrides: { archiveDays?: number } = {},
): Promise<number> => {
  const lfiRoot = join(cwd, ".lfi");
  const config = await loadConfig(join(lfiRoot, "config.env"));
  const promptTemplates = await loadPromptTemplates(lfiRoot, language);
  validatePromptTemplates(
    promptTemplates,
    await installedSkillNames(),
    language,
  );
  const branchReconciliation = await reconcileDefaultBranch(
    cwd,
    config.BASE_BRANCH,
  );
  if (branchReconciliation.outcome === "blocked") {
    throw new Error(
      localize(
        language,
        branchReconciliation.reason === "not-current"
          ? `A run must start on local ${branchReconciliation.branch}. Switch and reconcile before starting a run: ${branchReconciliation.command}`
          : `Local ${branchReconciliation.branch} cannot reconcile delivered commits from origin/${branchReconciliation.branch} because it is ${branchReconciliation.reason === "dirty" ? "dirty" : "diverged"}. Reconcile before starting a run: ${branchReconciliation.command}`,
        branchReconciliation.reason === "not-current"
          ? `Запуск должен начинаться на локальной ветке ${branchReconciliation.branch}. Переключитесь и выполните сверку до запуска: ${branchReconciliation.command}`
          : `Локальная ${branchReconciliation.branch} не может сверить доставленные коммиты из origin/${branchReconciliation.branch}: ${branchReconciliation.reason === "dirty" ? "есть незакоммиченные изменения" : "ветки разошлись"}. Сверьте ветку до запуска: ${branchReconciliation.command}`,
      ),
    );
  }
  const startupErrors: string[] = [];
  await configureLocalTrackerStorage(cwd);
  await loadReconciledLocalTracker(join(cwd, ".scratch"));
  await checkpointTracker(cwd, "docs(lfi): update local task tracker");
  // Retiring closed work happens once, here: after reconciliation has settled
  // directory names and statuses, and before selected identifiers are read, so
  // the run never resolves a selector against a document already on its way
  // out. The move is committed on its own so the stages start on a clean tree;
  // what moved is reported later, once the run output exists.
  const trackerArchive = await archiveClosedTrackerDocuments(
    join(cwd, ".scratch"),
    {
      archiveDays: overrides.archiveDays ?? config.TRACKER_ARCHIVE_DAYS,
      move: (from, to) => gitMove(cwd, from, to),
    },
  );
  if (trackerArchive.archived.length > 0) {
    await checkpointTracker(cwd, "chore(lfi): archive closed tracker documents");
  }
  if (selection.length > 0) {
    const tracker = await loadLocalTracker(join(cwd, ".scratch"));
    const plan = runnableLocalTasks(tracker, selection);
    // Waiting on work this same run carries is the plan, not a problem: only
    // a task held back by something outside the selection is reported.
    const carried = new Set(
      [...plan.runnable, ...plan.blocked].map((task) => task.id),
    );
    for (const task of plan.blocked) {
      const unfinished = unfinishedBlockers(tracker, task);
      if (unfinished.every((id) => carried.has(id))) continue;
      startupErrors.push(
        localize(
          language,
          `${task.id} is blocked by ${unfinished.join(", ")}.`,
          `${task.id} заблокирована задачами ${unfinished.join(", ")}.`,
        ),
      );
    }
  }
  const stateRoot = join(lfiRoot, "state");
  const logsRoot = join(lfiRoot, "logs");
  const worktreesRoot = join(lfiRoot, "worktrees");
  await mkdir(stateRoot, { recursive: true });
  const startedAt = new Date().toISOString();
  const runId = startedAt.replaceAll(":", "-");
  const lock = await acquireRunLock(stateRoot, runId);
  if (!lock) {
    throw new Error(
      localize(
        language,
        "Another LFI run appears to be active.",
        "Похоже, другой запуск LFI всё ещё активен.",
      ),
    );
  }
  const currentStatePath = join(stateRoot, "current-run.json");
  // One collector per run: every agent invocation of every task books its
  // usage and duration here, and the run summary is its report.
  const metrics = createRunMetrics(runId);
  const completed = new Set<string>();
  const attempted = new Map<string, string>();
  const validationPending = new Set<string>();
  const warnedMissingTier = new Set<string>();
  const unavailableModels = new Set<string>();
  const reportedUnavailableTasks = new Set<string>();
  // Once any stage reports the provider's usage allowance is exhausted,
  // further attempts on it are guaranteed to fail the same way; the run
  // finishes delivering what this stage already accepted, then stops.
  let providerLimitStop: { taskId: string; resetHint: string | undefined } | undefined;
  let iterations = 0;
  const branch = config.BASE_BRANCH;
  const baseRef = branch;
  const gitDirectory = await gitCommonDirectory(cwd);
  const maxLogFileBytes = logFileByteLimit(config);
  await pruneExpiredRunLogs(logsRoot, {
    retentionDays: config.LOG_RETENTION_DAYS,
    maxFileBytes: maxLogFileBytes,
    activeRunName: runId,
  });
  const output = await createRunOutput(logsRoot, startedAt);
  printTrackerArchive(output, language, trackerArchive);
  if (branchReconciliation.outcome === "fast-forwarded") {
    printDefaultBranchReconciled(output, language, branch);
  }
  if (branchReconciliation.outcome === "pushed") {
    printDefaultBranchPushed(output, language, branch);
  }
  if (branchReconciliation.outcome === "push-deferred") {
    printPushNote(
      output,
      localize(
        language,
        `Push of local ${branch} to origin/${branch} deferred: ${branchReconciliation.note}`,
        `Push локальной ${branch} в origin/${branch} отложен: ${branchReconciliation.note}`,
      ),
    );
  }
  if (!config.VALIDATE_COMMAND) printValidationDisabled(output, language);
  for (const message of startupErrors) output.error(message);
  const stopIfProviderLimitReached = (): boolean => {
    if (!providerLimitStop) return false;
    reportProviderLimitStop(output, language, providerLimitStop.resetHint);
    return true;
  };
  try {
    for (let stage = 1; stage <= config.MAX_STAGES; stage++) {
      const candidates = await listWork(cwd, completed, selection);
      // Selection reads the tracker from the working tree, so a document
      // written while the run is in flight can be selected here even though
      // startup never committed it. Task and integration worktrees branch from
      // the base branch, and a document that never reached it cannot be
      // completed there: the run would finish the work and then fail its own
      // completion checkpoint. Committing every stage keeps the two in step.
      await checkpointTracker(cwd, "docs(lfi): update local task tracker");
      const runnable = candidates.flatMap((task) => {
        if (attempted.has(task.id)) return [];
        if (task.executionTier === undefined) {
          if (!warnedMissingTier.has(task.id)) {
            output.log(
              localize(
                language,
                `${task.id} has no execution tier; using standard.`,
                `${task.id}: уровень выполнения не указан; используется standard.`,
              ),
            );
            warnedMissingTier.add(task.id);
          }
          task = { ...task, executionTier: "standard" as const };
        }
        const target = resolveWorkerModel(config, task.executionTier ?? "standard");
        if (target.model && unavailableModels.has(agentModelKey(target))) {
          const reason = reportUnavailableModelSkip(
            output,
            language,
            reportedUnavailableTasks,
            task.id,
            task.executionTier ?? "standard",
            target,
          );
          attempted.set(task.id, reason);
          return [];
        }
        return [task];
      });
      await writeFile(
        currentStatePath,
        `${JSON.stringify({
          runId,
          startedAt,
          status: "running",
          stage,
          activeIssues: runnable.map((item) => item.id),
          completed: [...completed],
        }, null, 2)}\n`,
      );
      if (runnable.length === 0) break;
      iterations = stage;
      let headerClosed = false;
      const log = {
        directory: logsRoot,
        startedAt,
        iteration: stage,
        maxFileBytes: maxLogFileBytes,
        output,
        onAgentOutput: () => {
          if (headerClosed) return;
          headerClosed = true;
          printIterationHeaderClosed(output);
        },
      };
      printIteration(output, language, stage, runnable.map((item) => item.id));
      const attempts = await mapConcurrent(
        runnable,
        config.MAX_PARALLEL,
        async (task): Promise<Attempt> => {
          const target = resolveWorkerModel(config, task.executionTier ?? "standard");
          if (target.model && unavailableModels.has(agentModelKey(target))) {
            const summary = reportUnavailableModelSkip(
              output,
              language,
              reportedUnavailableTasks,
              task.id,
              task.executionTier ?? "standard",
              target,
            );
            return {
              task,
              accepted: false,
              summary,
              worktreePath: join(worktreesRoot, task.id.toLowerCase()),
              branch: `lfi/${task.id.toLowerCase()}`,
            };
          }
          printWorkStarted(output, language, task.id, target, target.reasoning);
          const attempt = await attemptWork({
            cwd,
            worktreesRoot,
            baseRef,
            task,
            config,
            gitDirectory,
            log,
            taskTemplate: promptTemplates.task.content,
            promptTemplates,
            language,
            stateRoot,
            metrics,
          });
          if (attempt.unavailableModel) {
            unavailableModels.add(agentModelKey(attempt.unavailableModel));
            output.error(
              attempt.unsupportedReasoning
                ? localize(
                    language,
                    `${task.id}: model ${attempt.unavailableModel.model} for agent ${attempt.unavailableModel.agent} does not offer the reasoning level configured through the ${task.executionTier ?? "standard"} tier mapping; LFI will not substitute another level and will skip other tasks using this agent and model for this run.`,
                    `${task.id}: модель ${attempt.unavailableModel.model} агента ${attempt.unavailableModel.agent} не предлагает уровень рассуждений, настроенный маршрутизацией уровня ${task.executionTier ?? "standard"}; LFI не подменит его другим и пропустит остальные задачи с этим агентом и моделью в текущем запуске.`,
                  )
                : localize(
                    language,
                    `${task.id}: model ${attempt.unavailableModel.model} for agent ${attempt.unavailableModel.agent}, configured through the ${task.executionTier ?? "standard"} tier mapping, is unavailable; LFI will not fall back and will skip other tasks using this agent and model for this run.`,
                    `${task.id}: модель ${attempt.unavailableModel.model} для агента ${attempt.unavailableModel.agent}, настроенная маршрутизацией уровня ${task.executionTier ?? "standard"}, недоступна; LFI не будет использовать fallback и пропустит остальные задачи с этим агентом и моделью в текущем запуске.`,
                  ),
            );
          }
          // Recorded the moment the attempt reports it rather than after the
          // whole batch: the stop signal below reads this, so the tasks still
          // queued in this same stage never start an attempt that is certain
          // to fail the same way.
          providerLimitStop ??= detectProviderLimitStop([attempt]);
          return attempt;
        },
        () => providerLimitStop !== undefined,
      );
      for (const attempt of attempts) {
        attempted.set(attempt.task.id, attempt.summary);
        if (attempt.validationPending) validationPending.add(attempt.task.id);
        printWorkFinished(
          output,
          language,
          attempt.task.id,
          attempt.accepted,
          attempt.validationPending ?? false,
        );
      }
      const accepted = attempts.filter((attempt) => attempt.accepted);
      if (accepted.length === 0) {
        if (stopIfProviderLimitReached()) break;
        continue;
      }
      try {
        printIntegrationStarted(
          output,
          language,
          accepted.map((attempt) => ({
            id: attempt.task.id,
            branch: attempt.branch,
          })),
        );
        const integration = await integrateAttempts({
          cwd,
          worktreesRoot,
          baseRef,
          baseBranch: branch,
          runId,
          log,
          attempts: accepted,
          config,
          gitDirectory,
          language,
          promptTemplates,
          metrics,
          onValidationStarted: () => {
            if (config.VALIDATE_COMMAND) printValidationStarted(output, language);
          },
          beforeDelivery: (integrationPath) =>
            recordLocalCompletion(integrationPath, accepted),
          beforeHostUpdate: async () => {
            await loadReconciledLocalTracker(join(cwd, ".scratch"), new Set());
          },
        });
        printIntegrationCompleted(
          output,
          language,
          branch,
          Boolean(config.VALIDATE_COMMAND),
        );
        if (integration.push === "deferred") {
          printPushNote(output, integration.pushNote ?? "");
        }
        if (integration.deliveryNote !== undefined) {
          printPushNote(output, integration.deliveryNote);
        }
        for (const attempt of accepted) {
          completed.add(attempt.task.id);
          // The acceptance has been delivered, so the record that guarded it
          // against a redundant re-attempt has nothing left to protect.
          await forgetAttemptCheckpoint(stateRoot, attempt.task.id);
          if (attempt.dirtyWorktree) {
            printWorktreePreserved(
              output,
              language,
              attempt.task.id,
              attempt.worktreePath,
              attempt.branch,
            );
            continue;
          }
          await removeWorktreeAndBranch({
            repoRoot: cwd,
            path: attempt.worktreePath,
            branch: attempt.branch,
          }).catch(() => undefined);
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        await printIntegrationFailed(
          output,
          language,
          reason,
          error instanceof ValidationFailure ? error.command : undefined,
          logsRoot,
        );
        for (const attempt of accepted) attempted.set(attempt.task.id, reason);
        break;
      }
      if (stopIfProviderLimitReached()) break;
      if (isShutdownRequested()) {
        throw new Error(localize(language, "Interrupted", "Выполнение прервано"));
      }
    }
    if (selection.length > 0) {
      const tracker = await loadLocalTracker(join(cwd, ".scratch"));
      const plan = runnableLocalTasks(tracker, selection);
      // Selected work the run never reached, typically a later stage left
      // waiting when MAX_STAGES ran out, is unresolved rather than silently
      // dropped: a run that skipped a stage it was asked for has not succeeded.
      for (const task of plan.runnable) {
        if (attempted.has(task.id) || completed.has(task.id)) continue;
        attempted.set(
          task.id,
          localize(language, "not started", "не запускалась"),
        );
      }
      for (const task of plan.blocked) {
        const unfinished = unfinishedBlockers(tracker, task);
        attempted.set(
          task.id,
          localize(
            language,
            `blocked by ${unfinished.join(", ")}`,
            `заблокирована задачами ${unfinished.join(", ")}`,
          ),
        );
      }
    }
    const unresolved = [...attempted].filter(([id]) => !completed.has(id));
    const summary = {
      runId,
      startedAt,
      iterations,
      completed: [...completed],
      unresolved: unresolved.map(([id, reason]) => ({ id, reason })),
      finishedAt: new Date().toISOString(),
      metrics: metrics.report(),
      // A machine-readable marker for why the run stopped early, distinct
      // from the free-text reason attached to the task in `unresolved`.
      ...(providerLimitStop ? { providerLimitReached: providerLimitStop } : {}),
    };
    await saveRunSummary(stateRoot, runId, summary);
    await printRunSummary(
      output,
      language,
      [...completed],
      unresolved,
      logsRoot,
      validationPending,
      summary.metrics,
    );
    await rm(currentStatePath, { force: true });
    await loadReconciledLocalTracker(join(cwd, ".scratch"));
    return unresolved.length === 0 ? 0 : 1;
  } catch (error) {
    await writeFile(
      currentStatePath,
      `${JSON.stringify({
        runId,
        startedAt,
        status: isShutdownRequested() ? "interrupted" : "failed",
        stage: iterations,
        completed: [...completed],
        error: error instanceof Error ? error.message : String(error),
      }, null, 2)}\n`,
    );
    throw error;
  } finally {
    await output.flush();
    await lock.release();
  }
};
