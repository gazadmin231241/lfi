import { homedir } from "node:os";
import { join } from "node:path";

import {
  forgetAttemptCheckpoint,
  readAttemptCheckpoint,
  recordAttemptCheckpoint,
} from "./accepted-attempts.js";
import { runAgent } from "./agent-provider.js";
import {
  createProviderLimitTracker,
  unusableSelection,
  type ProviderLimitTracker,
} from "./attempt-flags.js";
import {
  renderCommandTemplate,
  resolveReviewerModel,
  resolveVerifierModel,
  resolveWorkerModel,
  reviewDepthForTier,
  taskValidateCommand,
  type LfiConfig,
} from "./config.js";
import {
  commitWorktreeChanges,
  commitsAhead,
  ensureTaskWorktree,
  fastForwardFromOrigin,
  git,
  gitResult,
  markWorktreeSetupComplete,
  worktreeClean,
  worktreeSetupComplete,
} from "./git.js";
import { localize, type Language } from "./i18n.js";
import type { RunLogContext } from "./logs.js";
import { appendRunLog, redactSensitiveText } from "./logs.js";
import { renderWorkerPrompt, type PromptTemplates } from "./prompts.js";
import { printOriginRefresh } from "./run-display.js";
import {
  reportLightTierReview,
  withLightTierNote,
} from "./review-notes.js";
import { runReviewStage } from "./review-stage.js";
import { recordAgentRun, type RunMetrics } from "./run-metrics.js";
import type { Attempt, WorkItem } from "./runner-types.js";
import { mergeWithAgent } from "./runner-support.js";
import {
  recoverValidation,
  type ValidationDiagnostic,
  type ValidationRunContext,
} from "./validation-recovery.js";
import { evaluateWorkerResult } from "./worker-result.js";
import {
  openIsolationSession,
  resolveGitIdentity,
  withIsolationSession,
} from "./isolation-provider.js";
import { runProjectCommand } from "./project-command.js";

const validateAttempt = async (options: {
  cwd: string;
  baseRef: string;
  config: LfiConfig;
  gitDirectory: string;
  language: Language;
  log: RunLogContext;
  logName: string;
  session: Awaited<ReturnType<typeof openIsolationSession>>;
  repair?: (
    diagnostic: ValidationDiagnostic,
    repairAttempt: number,
  ) => Promise<void>;
}): Promise<string | undefined> => {
  const configuredCommand = taskValidateCommand(options.config);
  if (!configuredCommand) return undefined;
  let validationRun = 0;
  const runValidation = async (context: ValidationRunContext) => {
    validationRun += 1;
    // A per-task gate may be scoped to what the task changed, so it is told the
    // range: the ref the task branched from and the commit being validated.
    // Resolved per run, not once: a repair commits, so every run after one
    // judges a different commit and must be told which.
    const head = await gitResult(options.cwd, ["rev-parse", "HEAD"]);
    const command = renderCommandTemplate(configuredCommand, {
      baseRef: options.baseRef,
      head: head.exitCode === 0 ? head.stdout.trim() : "HEAD",
    });
    const validation = await runProjectCommand({
      command,
      cwd: options.cwd,
      gitDirectory: options.gitDirectory,
      isolationProvider: options.config.ISOLATION_PROVIDER,
      session: options.session,
    });
    await appendRunLog(
      options.log,
      `${options.logName}-validation`,
      [
        [
          `validation-run=${validationRun}`,
          `validation-step=${context.step}`,
          ...(context.step === "retry" ? [`retry=${context.retry}`] : []),
          ...(context.step !== "initial" && context.repairAttempt !== undefined
            ? [`repair-attempt=${context.repairAttempt}`]
            : []),
        ].join("; "),
        "$ " + command,
        validation.stdout,
        validation.stderr,
        "exit=" + validation.exitCode,
      ].filter(Boolean),
    );
    return { ...validation, command };
  };
  const diagnostic = await recoverValidation({
    command: configuredCommand,
    language: options.language,
    retryCount: options.config.VALIDATION_RETRY_COUNT,
    repairAttempts: options.config.VALIDATION_REPAIR_ATTEMPTS,
    run: runValidation,
    ...(options.repair ? { repair: options.repair } : {}),
  });
  await appendRunLog(
    options.log,
    `${options.logName}-validation`,
    [`validation-final=${diagnostic ? "failed" : "passed"}`],
  );
  if (!diagnostic) return undefined;
  const output = [diagnostic.stdout, diagnostic.stderr]
    .filter(Boolean)
    .join("\n");
  return localize(
    options.language,
    "Validation failed:\n" + (output || "exit=" + diagnostic.exitCode),
    "Проверка завершилась с ошибкой:\n" + (output || "exit=" + diagnostic.exitCode),
  );
};

/**
 * Pins a reviewed or validated checkpoint to the commit that earned it, so a
 * later run resumes validation or integration instead of repeating agent work.
 *
 * A dirty worktree is never recorded: its content is not described by `HEAD`,
 * so nothing later could confirm the record still matches the accepted work.
 */
const rememberAttemptCheckpoint = async (options: {
  stateRoot?: string;
  taskId: string;
  worktreePath: string;
  baseRef: string;
  dirtyWorktree: boolean;
  status: "reviewed" | "validated";
}): Promise<void> => {
  if (!options.stateRoot || options.dirtyWorktree) return;
  const head = await gitResult(options.worktreePath, ["rev-parse", "HEAD"]);
  if (head.exitCode !== 0) return;
  const base = await gitResult(options.worktreePath, [
    "rev-parse",
    options.baseRef,
  ]);
  await recordAttemptCheckpoint(options.stateRoot, {
    taskId: options.taskId,
    commit: head.stdout.trim(),
    baseRef: options.baseRef,
    baseCommit: base.exitCode === 0 ? base.stdout.trim() : "",
    recordedAt: new Date().toISOString(),
    status: options.status,
  });
};

type ResumedCheckpoint =
  | { kind: "accepted"; attempt: Attempt }
  | { kind: "validation-pending"; summary: string };

/**
 * Returns the attempt to reuse when a reused worktree still holds exactly the
 * commit that was accepted, and clears a record that no longer describes it.
 *
 * Must run before the worktree is merged with the base: merging moves `HEAD`
 * and would make every record look stale. Divergence from the base is not a
 * reason to redo the work — integration merges the attempt itself.
 */
const resumeAttemptCheckpoint = async (options: {
  stateRoot?: string;
  task: WorkItem;
  worktreePath: string;
  branch: string;
  clean: boolean;
  language: Language;
  logName: string;
}): Promise<ResumedCheckpoint | undefined> => {
  if (!options.stateRoot) return undefined;
  const record = await readAttemptCheckpoint(options.stateRoot, options.task.id);
  if (!record) return undefined;
  const head = await gitResult(options.worktreePath, ["rev-parse", "HEAD"]);
  const matches =
    options.clean &&
    head.exitCode === 0 &&
    head.stdout.trim() === record.commit;
  if (!matches) {
    await forgetAttemptCheckpoint(options.stateRoot, options.task.id);
    return undefined;
  }
  const summary = localize(
      options.language,
      record.status === "reviewed"
        ? `Resumed validation for the reviewed implementation at ${record.commit.slice(0, 12)}; worker and review were not repeated.`
        : `Reused the attempt accepted earlier at ${record.commit.slice(0, 12)}; no agent phases were run.`,
      record.status === "reviewed"
        ? `Возобновлена проверка реализации после ревью на коммите ${record.commit.slice(0, 12)}; worker и ревью не запускались повторно.`
        : `Переиспользована принятая ранее попытка на коммите ${record.commit.slice(0, 12)}; фазы агентов не запускались.`,
    );
  if (record.status === "reviewed") {
    return { kind: "validation-pending", summary };
  }
  return {
    kind: "accepted",
    attempt: {
      task: options.task,
      accepted: true,
      summary,
      worktreePath: options.worktreePath,
      branch: options.branch,
      logName: options.logName,
    },
  };
};

const finishAcceptedAttempt = async (options: {
  task: WorkItem;
  summary: string;
  worktreePath: string;
  branch: string;
  cwd: string;
  config: LfiConfig;
  gitDirectory: string;
  language: Language;
  log: RunLogContext;
  logName: string;
  baseRef: string;
  stateRoot?: string;
  promptTemplates?: PromptTemplates;
  session: Awaited<ReturnType<typeof openIsolationSession>>;
  metrics?: RunMetrics;
  /** Limits any phase of this attempt hit, carried into the result. */
  providerLimit?: ProviderLimitTracker;
}): Promise<Attempt> => {
  let dirtyWorktree = !(await worktreeClean(options.worktreePath));
  await rememberAttemptCheckpoint({
    ...(options.stateRoot ? { stateRoot: options.stateRoot } : {}),
    taskId: options.task.id,
    worktreePath: options.worktreePath,
    baseRef: options.baseRef,
    dirtyWorktree,
    status: "reviewed",
  });
  const validationFailure = await validateAttempt({
    ...options,
    repair: async (diagnostic, repairAttempt) => {
      const changedPaths = (
        await git(options.worktreePath, [
          "diff",
          "--name-only",
          "-z",
          `${options.baseRef}..HEAD`,
        ])
      ).stdout.split("\0").filter(Boolean);
      const context = [
        `Validation repair ${repairAttempt} for ${options.task.id}.`,
        "Diagnose the observed failure, reproduce the focused failure when possible, and change only its confirmed cause.",
        "Do not perform unrelated improvements. LFI will rerun the configured full validation command after this repair.",
        "",
        `Task: ${options.task.id} — ${options.task.title}`,
        options.task.body,
        "",
        "Changed paths:",
        ...(changedPaths.length > 0
          ? changedPaths.map((path) => `- ${path}`)
          : ["(none)"]),
        "",
        `Configured command: ${diagnostic.command}`,
        `Exit code: ${diagnostic.exitCode}`,
        "",
        "stdout:",
        diagnostic.stdout || "(empty)",
        "",
        "stderr:",
        diagnostic.stderr || "(empty)",
      ].join("\n");
      await mergeWithAgent({
        cwd: options.worktreePath,
        context,
        config: options.config,
        gitDirectory: options.gitDirectory,
        log: options.log,
        logName: `${options.logName}-validation-repair-${repairAttempt}`,
        language: options.language,
        commitMessage: `fix(lfi): repair ${options.task.id} validation`,
        ...(options.metrics ? { metrics: options.metrics } : {}),
        taskId: options.task.id,
        stage: "validation-repair",
        ...(options.promptTemplates
          ? { promptTemplate: options.promptTemplates.merge }
          : {}),
      });
    },
  });
  dirtyWorktree = !(await worktreeClean(options.worktreePath));
  await rememberAttemptCheckpoint({
    ...(options.stateRoot ? { stateRoot: options.stateRoot } : {}),
    taskId: options.task.id,
    worktreePath: options.worktreePath,
    baseRef: options.baseRef,
    dirtyWorktree,
    status: validationFailure ? "reviewed" : "validated",
  });
  const summary = validationFailure
    ? localize(
      options.language,
      `Implementation and review completed, but validation recovery failed:\n${validationFailure}`,
      `Реализация и ревью завершены, но восстановить зелёную проверку не удалось:\n${validationFailure}`,
    )
    : options.summary;
  const result = {
    task: options.task,
    summary,
    worktreePath: options.worktreePath,
    branch: options.branch,
    logName: options.logName,
    ...(dirtyWorktree ? { dirtyWorktree: true as const } : {}),
    ...(options.providerLimit?.outcome ?? {}),
  };
  return validationFailure
    ? { ...result, accepted: false, validationPending: true }
    : { ...result, accepted: true };
};
export const attemptWork = async (options: {
  cwd: string;
  worktreesRoot: string;
  baseRef: string;
  task: WorkItem;
  config: LfiConfig;
  gitDirectory: string;
  log: RunLogContext;
  taskTemplate: string;
  promptTemplates?: PromptTemplates;
  language: Language;
  /** Where accepted attempts are persisted; omit to disable resumption. */
  stateRoot?: string;
  /** Where this task's agent invocations are booked; omit to leave unmeasured. */
  metrics?: RunMetrics;
}): Promise<Attempt> => {
  const key = options.task.id.toLowerCase();
  const logName = options.task.id;
  const executionTier = options.task.executionTier ?? "standard";
  const reviewDepth = reviewDepthForTier(options.config, executionTier);
  const providerLimit = createProviderLimitTracker();
  const target = resolveWorkerModel(
    options.config,
    executionTier,
  );
  try {
    const worktree = await ensureTaskWorktree({
      repoRoot: options.cwd,
      worktreesRoot: options.worktreesRoot,
      taskKey: key,
      baseRef: options.baseRef,
      setupCommand: "",
      gitDirectory: options.gitDirectory,
      isolationProvider: options.config.ISOLATION_PROVIDER,
    });
    const identity =
      options.config.ISOLATION_PROVIDER === "none"
        ? {}
        : await resolveGitIdentity(worktree.path);
    return await withIsolationSession(
      () => openIsolationSession({
        provider: options.config.ISOLATION_PROVIDER,
        agent: target.agent,
        worktree: worktree.path,
        gitDirectory: options.gitDirectory,
        homeDirectory: homedir(),
        environment: process.env,
        identity,
      }),
      async (session) => {
        /**
         * The tail every accepted implementation shares: announce a lightened
         * path or run the review stage, then validate and record the attempt.
         * `taskSummary` is what the session that produced the work reported,
         * and `finishLogName` names the log the finished attempt points at.
         */
        const reviewAndFinish = async (
          taskSummary: string,
          finishLogName: string,
        ): Promise<Attempt> => {
          let lightPathNote: string | undefined;
          if (options.config.REVIEW_ENABLED && reviewDepth === "off") {
            lightPathNote = await reportLightTierReview({
              taskId: options.task.id,
              mode: "off",
              unaddressed: [],
              language: options.language,
              log: options.log,
              logName,
            });
          }
          if (options.config.REVIEW_ENABLED && reviewDepth !== "off") {
            const reviewer = resolveReviewerModel(options.config, executionTier);
            const verifier = resolveVerifierModel(options.config, executionTier);
            const reviewResult = await runReviewStage({
              task: options.task,
              worktreePath: worktree.path,
              branch: worktree.branch,
              baseRef: options.baseRef,
              key,
              logName,
              config: options.config,
              gitDirectory: options.gitDirectory,
              language: options.language,
              log: options.log,
              worker: target,
              reviewer,
              verifier,
              ...(options.promptTemplates
                ? { promptTemplates: options.promptTemplates }
                : {}),
              ...(options.metrics ? { metrics: options.metrics } : {}),
              session,
              taskSummary,
              providerLimit,
              reviewDepth,
            });
            if (!reviewResult.passed) {
              return { ...reviewResult.attempt, ...providerLimit.outcome };
            }
            lightPathNote = reviewResult.note;
          }
          return await finishAcceptedAttempt({
            task: options.task,
            summary: withLightTierNote(taskSummary, lightPathNote),
            worktreePath: worktree.path,
            branch: worktree.branch,
            cwd: worktree.path,
            config: options.config,
            gitDirectory: options.gitDirectory,
            language: options.language,
            log: options.log,
            logName: finishLogName,
            baseRef: options.baseRef,
            ...(options.stateRoot ? { stateRoot: options.stateRoot } : {}),
            ...(options.promptTemplates
              ? { promptTemplates: options.promptTemplates }
              : {}),
            ...(options.metrics ? { metrics: options.metrics } : {}),
            session,
            providerLimit,
          });
        };
        const reusedDirtyWorktree =
          !worktree.created && !(await worktreeClean(worktree.path));
        const worktreeSetupNeeded =
          Boolean(options.config.WORKTREE_SETUP_COMMAND) &&
          (worktree.created ||
            !(await worktreeSetupComplete(worktree.path)));
        if (worktreeSetupNeeded) {
          const setup = await runProjectCommand({
            command: options.config.WORKTREE_SETUP_COMMAND,
            cwd: worktree.path,
            gitDirectory: options.gitDirectory,
            isolationProvider: options.config.ISOLATION_PROVIDER,
            session,
          });
          if (setup.exitCode !== 0) {
            throw new Error(
              `Worktree setup failed (exit=${setup.exitCode}): $ ${options.config.WORKTREE_SETUP_COMMAND}\n${redactSensitiveText(setup.stderr || setup.stdout)}`,
            );
          }
          await markWorktreeSetupComplete(worktree.path);
        }
        if (!worktree.created) {
          const resumed = await resumeAttemptCheckpoint({
            ...(options.stateRoot ? { stateRoot: options.stateRoot } : {}),
            task: options.task,
            worktreePath: worktree.path,
            branch: worktree.branch,
            clean: !reusedDirtyWorktree,
            language: options.language,
            logName,
          });
          if (resumed?.kind === "accepted") return resumed.attempt;
          if (resumed?.kind === "validation-pending") {
            return finishAcceptedAttempt({
              task: options.task,
              summary: resumed.summary,
              worktreePath: worktree.path,
              branch: worktree.branch,
              cwd: worktree.path,
              config: options.config,
              gitDirectory: options.gitDirectory,
              language: options.language,
              log: options.log,
              logName,
              baseRef: options.baseRef,
              ...(options.stateRoot ? { stateRoot: options.stateRoot } : {}),
              ...(options.promptTemplates
                ? { promptTemplates: options.promptTemplates }
                : {}),
              ...(options.metrics ? { metrics: options.metrics } : {}),
              session,
              providerLimit,
            });
          }
          // Reused worktrees hold a local copy of the base that does not move on
          // its own. Refresh it from origin where that is provably safe; every
          // other case reuses the worktree exactly as it was.
          const refresh = await fastForwardFromOrigin(
            worktree.path,
            options.baseRef,
          );
          if (options.log.output)
            printOriginRefresh(
              options.log.output,
              options.language,
              options.task.id,
              refresh,
            );
          const update = await gitResult(worktree.path, [
            "merge",
            options.baseRef,
            "--no-edit",
          ]);
          if (update.exitCode !== 0) {
            const summary = await mergeWithAgent({
              cwd: worktree.path,
              context: `Update ${options.task.id} from ${options.baseRef}.`,
              config: options.config,
              gitDirectory: options.gitDirectory,
              log: options.log,
              logName: "integration",
              language: options.language,
              ...(options.promptTemplates
                ? { promptTemplate: options.promptTemplates.merge }
                : {}),
              ...(options.metrics ? { metrics: options.metrics } : {}),
              taskId: options.task.id,
              stage: "merge",
            });
            if (reusedDirtyWorktree) {
              await commitWorktreeChanges(
                worktree.path,
                `feat(lfi): implement ${options.task.id}`,
              );
              const evaluation = evaluateWorkerResult({
                processExitCode: 0,
                status: "completed",
                commitsAhead: await commitsAhead(worktree.path, options.baseRef),
              });
              if (!evaluation.accepted) {
                return {
                  task: options.task,
                  accepted: false,
                  summary: `${summary}\n${evaluation.reasons.join(", ")}`,
                  worktreePath: worktree.path,
                  branch: worktree.branch,
                  logName: "integration",
                  dirtyWorktree: true,
                  ...providerLimit.outcome,
                };
              }
              return await reviewAndFinish(summary, "integration");
            }
          }
        }
        const taskPromptTemplate = options.promptTemplates?.task.content
          ?? options.taskTemplate;
        const agent = await runAgent({
          agent: target.agent,
          cwd: worktree.path,
          prompt: renderWorkerPrompt(
            taskPromptTemplate,
            options.task,
            target.agent,
            options.language,
            undefined,
            { worktreePath: worktree.path, repoRoot: options.cwd },
          ),
          model: target.model,
          reasoning: target.reasoning,
          gitDirectory: options.gitDirectory,
          log: options.log,
          logName,
          idleTimeoutMinutes: options.config.IDLE_TIMEOUT_MINUTES,
          isolationProvider: options.config.ISOLATION_PROVIDER,
          excludedTools: options.config.EXCLUDED_TOOLS,
          prefix: `${key}:task`,
          language: options.language,
          session,
        });
        providerLimit.observe(agent);
        recordAgentRun(options.metrics, {
          taskId: options.task.id,
          stage: "task",
          agent: target.agent,
          model: target.model,
          result: agent,
        });
        if (agent.exitCode === 0 && agent.status === "completed") {
          await commitWorktreeChanges(
            worktree.path,
            `feat(lfi): implement ${options.task.id}`,
          );
        }
        const evaluation = evaluateWorkerResult({
          processExitCode: agent.exitCode,
          status: agent.status,
          commitsAhead: await commitsAhead(worktree.path, options.baseRef),
        });
        if (!evaluation.accepted) {
          const dirtyWorktree = !(await worktreeClean(worktree.path));
          return {
            task: options.task,
            accepted: false,
            summary: `${agent.summary}\n${evaluation.reasons.join(", ")}`,
            worktreePath: worktree.path,
            branch: worktree.branch,
            logName,
            ...(dirtyWorktree ? { dirtyWorktree: true } : {}),
            ...unusableSelection(agent, target),
            ...providerLimit.outcome,
          };
        }

        return await reviewAndFinish(agent.summary, logName);
      },
    );
  } catch (error) {
    return {
      task: options.task,
      accepted: false,
      summary: error instanceof Error ? error.message : String(error),
      worktreePath: join(options.worktreesRoot, key),
      branch: `lfi/${key}`,
      ...providerLimit.outcome,
    };
  }
};
