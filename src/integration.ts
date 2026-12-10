import { resolveIntegrationModel, type LfiConfig } from "./config.js";
import {
  createIntegrationWorktree,
  git,
  gitResult,
  removeWorktreeAndBranch,
  worktreeClean,
} from "./git.js";
import { withGithubRetry } from "./github-resilience.js";
import type { Language } from "./i18n.js";
import { localize } from "./i18n.js";
import {
  isCompletedLocalTaskPath,
  localCompletionCommitSubject,
} from "./local-run-state.js";
import { openRunLogStream, type RunLogContext } from "./logs.js";
import type { PromptTemplates } from "./prompts.js";
import { type RunMetrics } from "./run-metrics.js";
import type { Attempt } from "./runner-types.js";
import {
  clearDeliveryObstructions,
  deliveryFailureMessage,
  logDeliveryObstruction,
  reapplyStashedEdits,
  type DeliveryObstruction,
} from "./delivery-obstruction.js";
import {
  logRelocation,
  relocateIntegration,
  relocationNote,
  withIntegrationSession,
  type Relocation,
} from "./integration-relocate.js";
import {
  mergeWithAgent,
  validateIntegration,
  ValidationFailure,
  type IntegrationPhaseEvent,
  type ValidationDiagnostic,
  type ValidationPhase,
} from "./runner-support.js";

const formatValidationDiagnostic = (
  diagnostic: ValidationDiagnostic,
  options: {
    repairAttempt: number;
    baseline?: ValidationDiagnostic;
    changedPaths: readonly string[];
    wide: boolean;
    taskIds: readonly string[];
  },
): string =>
  [
    `Validation repair ${options.repairAttempt} for the combined task branches.`,
    options.baseline
      ? "The base revision also fails. This is diagnostic context, not permission to deliver a red result."
      : "The same command passes on the base revision, so the combined task branches introduced the observed failure.",
    options.wide
      ? "Diagnose both the validation output and the integrated changes. Change only the confirmed cause; full worktree access is available because narrow repair is insufficient or the base is also red."
      : "Repair only the regression introduced by the integrated task branches and stay within the listed paths.",
    "First reproduce the specific reported failure when possible, then make the smallest necessary correction.",
    "LFI will rerun the configured full validation command after this repair.",
    `Integrated tasks: ${options.taskIds.join(", ")}`,
    "Integrated changed paths:",
    ...(options.changedPaths.length > 0
      ? options.changedPaths.map((path) => `- ${path}`)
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
    ...(options.baseline
      ? [
        "",
        "Base revision diagnostic:",
        `Exit code: ${options.baseline.exitCode}`,
        "stdout:",
        options.baseline.stdout || "(empty)",
        "stderr:",
        options.baseline.stderr || "(empty)",
      ]
      : []),
  ].join("\n");

const verifyCompletionCheckpoint = async (
  cwd: string,
  attempts: readonly Attempt[],
  language: Language,
): Promise<void> => {
  const ids = attempts.map((attempt) => attempt.task.id);
  const [trackedTasks, subject] = await Promise.all([
    git(cwd, ["ls-files", "-z", "--", ".scratch"]),
    git(cwd, ["log", "-1", "--format=%s"]),
  ]);
  const trackedPaths = trackedTasks.stdout.split("\0").filter(Boolean);
  const missing = ids.filter(
    (id) => !trackedPaths.some((path) => isCompletedLocalTaskPath(path, id)),
  );
  const expectedSubject = localCompletionCommitSubject(ids);
  if (missing.length === 0 && subject.stdout.trim() === expectedSubject) return;
  const affected = missing.length > 0 ? missing : ids;
  throw new Error(
    localize(
      language,
      `Completion checkpoint is missing for ${affected.join(", ")}.`,
      `Отсутствует checkpoint завершения для ${affected.join(", ")}.`,
    ),
  );
};

export const integrateAttempts = async (options: {
  cwd: string;
  worktreesRoot: string;
  baseRef: string;
  baseBranch: string;
  runId: string;
  log: RunLogContext;
  attempts: Attempt[];
  config: LfiConfig;
  gitDirectory: string;
  language: Language;
  promptTemplates?: PromptTemplates;
  onPhase?: (event: IntegrationPhaseEvent) => void;
  /** Where the integration's agent invocations are booked. */
  metrics?: RunMetrics;
  beforeDelivery: (cwd: string) => Promise<void>;
  beforeHostUpdate?: () => Promise<void>;
}): Promise<{
  sha: string;
  preserveIntegration: boolean;
  delivered: true;
  push: "pushed" | "deferred";
  pushNote?: string;
  /** What happened to local edits that sat on delivered paths, when any did. */
  deliveryNote?: string;
}> => {
  const integrationAgent = resolveIntegrationModel(options.config).agent;
  // Combined validation belongs to no single task, so its repairs are booked
  // against the integration itself rather than an arbitrary task of the batch.
  const integrationTaskId = "integration";
  const createLoggedIntegrationWorktree = async (
    phase: ValidationPhase,
    runId: string,
  ) => {
    const setupCommand = options.config.WORKTREE_SETUP_COMMAND;
    if (!setupCommand) {
      return await createIntegrationWorktree({
        repoRoot: options.cwd,
        worktreesRoot: options.worktreesRoot,
        baseRef: options.baseRef,
        runId,
        setupCommand,
        gitDirectory: options.gitDirectory,
        isolationProvider: options.config.ISOLATION_PROVIDER,
      });
    }
    if (phase === "combined") {
      options.onPhase?.({ kind: "worktree-setup", phase });
    }
    const stream = await openRunLogStream(options.log, "integration", [
      `phase=${phase}; step=worktree-setup`,
      `$ ${setupCommand}`,
    ]);
    let failed = false;
    try {
      return await createIntegrationWorktree({
        repoRoot: options.cwd,
        worktreesRoot: options.worktreesRoot,
        baseRef: options.baseRef,
        runId,
        setupCommand,
        gitDirectory: options.gitDirectory,
        isolationProvider: options.config.ISOLATION_PROVIDER,
        onStdoutLine: (line) => stream.writeLine(line),
        onStderrLine: (line) => stream.writeLine(line),
      });
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      await stream.close([`exit=${failed ? 1 : 0}`]);
    }
  };
  const integration = await createLoggedIntegrationWorktree(
    "combined",
    `${options.runId}-${options.log.iteration}`,
  );
  let preserveIntegration = false;
  try {
    for (const attempt of options.attempts) {
      const merge = await gitResult(integration.path, [
        "merge",
        attempt.branch,
        "--no-edit",
      ]);
      if (merge.exitCode !== 0) {
        await mergeWithAgent({
          cwd: integration.path,
          context: `Merge ${attempt.branch} for ${attempt.task.id}.\n${attempt.task.body}`,
          config: options.config,
          gitDirectory: options.gitDirectory,
          log: options.log,
          logName: "integration",
          language: options.language,
          ...(options.metrics ? { metrics: options.metrics } : {}),
          taskId: attempt.task.id,
          stage: "integration",
          ...(options.promptTemplates
            ? { promptTemplate: options.promptTemplates.merge }
            : {}),
        });
      }
    }
    const integratedPaths = (
      await git(integration.path, [
        "diff",
        "--name-only",
        "-z",
        `${options.baseRef}..HEAD`,
      ])
    ).stdout
      .split("\0")
      .filter(Boolean);
    let baselineDiagnostic: ValidationDiagnostic | undefined;
    await withIntegrationSession(
      {
        config: options.config,
        agent: integrationAgent,
        worktree: integration.path,
        gitDirectory: options.gitDirectory,
      },
      async (session) =>
        validateIntegration({
          cwd: integration.path,
          config: options.config,
          gitDirectory: options.gitDirectory,
          language: options.language,
          log: options.log,
          phase: "combined",
          session,
          ...(options.onPhase ? { onPhase: options.onPhase } : {}),
          diagnose: async () => {
            options.onPhase?.({ kind: "baseline-start" });
            const baseline = await createLoggedIntegrationWorktree(
              "baseline",
              `${options.runId}-${options.log.iteration}-baseline`,
            );
            try {
              try {
                await withIntegrationSession(
                  {
                    config: options.config,
                    agent: integrationAgent,
                    worktree: baseline.path,
                    gitDirectory: options.gitDirectory,
                  },
                  async (baselineSession) =>
                    validateIntegration({
                      cwd: baseline.path,
                      config: options.config,
                      gitDirectory: options.gitDirectory,
                      language: options.language,
                      log: options.log,
                      phase: "baseline",
                      session: baselineSession,
                      ...(options.onPhase ? { onPhase: options.onPhase } : {}),
                      repair: async () => undefined,
                    }),
                );
              } catch (error) {
                if (!(error instanceof ValidationFailure)) throw error;
                baselineDiagnostic = error.diagnostic;
              }
            } finally {
              await removeWorktreeAndBranch({
                repoRoot: options.cwd,
                path: baseline.path,
                branch: baseline.branch,
              }).catch(() => undefined);
            }
          },
          repair: async (diagnostic, repairAttempt) => {
            const wide = baselineDiagnostic !== undefined || repairAttempt > 1;
            await mergeWithAgent({
              cwd: integration.path,
              context: formatValidationDiagnostic(diagnostic, {
                repairAttempt,
                ...(baselineDiagnostic
                  ? { baseline: baselineDiagnostic }
                  : {}),
                changedPaths: integratedPaths,
                wide,
                taskIds: options.attempts.map((attempt) => attempt.task.id),
              }),
              config: options.config,
              gitDirectory: options.gitDirectory,
              log: options.log,
              logName: `integration-validation-repair-${repairAttempt}`,
              language: options.language,
              ...(options.metrics ? { metrics: options.metrics } : {}),
              taskId: integrationTaskId,
              stage: "validation-repair",
              ...(!wide ? { allowedPaths: integratedPaths } : {}),
              ...(options.promptTemplates
                ? { promptTemplate: options.promptTemplates.merge }
                : {}),
            });
          },
        }),
    );
    await options.beforeDelivery(integration.path);
    await verifyCompletionCheckpoint(
      integration.path,
      options.attempts,
      options.language,
    );
    await options.beforeHostUpdate?.();
    const fastForward = () =>
      gitResult(options.cwd, ["merge", integration.branch, "--ff-only"]);
    let hostUpdate = await fastForward();
    let relocation: Relocation = { outcome: "not-attempted" };
    if (hostUpdate.exitCode !== 0) {
      // The validated work must not be thrown away just because the base moved
      // during the run: try once to replay it on the new base and re-check it.
      relocation = await relocateIntegration({
        cwd: options.cwd,
        integration,
        baseBranch: options.baseBranch,
        config: options.config,
        gitDirectory: options.gitDirectory,
        log: options.log,
        language: options.language,
        agent: integrationAgent,
        ...(options.promptTemplates
          ? { promptTemplates: options.promptTemplates }
          : {}),
        ...(options.metrics ? { metrics: options.metrics } : {}),
        ...(options.onPhase ? { onPhase: options.onPhase } : {}),
        taskId: integrationTaskId,
      });
      await logRelocation(options.log, relocation);
      // Exactly one relocation per run: if the base moved again in the
      // meantime, preserve the branch instead of looping against a moving base.
      if (relocation.outcome === "relocated") hostUpdate = await fastForward();
    }
    let obstruction: DeliveryObstruction = { outcome: "not-applicable" };
    if (hostUpdate.exitCode !== 0) {
      // git also refuses a fast-forward when local files sit on paths the
      // update must write; untracked byte-identical copies are safe to clear.
      obstruction = await clearDeliveryObstructions({
        cwd: options.cwd,
        branch: integration.branch,
      });
      await logDeliveryObstruction(options.log, obstruction);
      if (
        obstruction.outcome === "cleared" ||
        obstruction.outcome === "stashed"
      ) {
        hostUpdate = await fastForward();
      }
    }
    let deliveryNote: string | undefined;
    if (obstruction.outcome === "stashed") {
      if (hostUpdate.exitCode === 0) {
        deliveryNote = await reapplyStashedEdits({
          cwd: options.cwd,
          paths: obstruction.paths,
          config: options.config,
          gitDirectory: options.gitDirectory,
          log: options.log,
          language: options.language,
          taskId: integrationTaskId,
          ...(options.metrics ? { metrics: options.metrics } : {}),
          ...(options.promptTemplates
            ? { promptTemplate: options.promptTemplates.merge }
            : {}),
        });
      } else {
        // The retried fast-forward failed anyway: hand the operator their
        // tree back exactly as it was before judging the failure.
        await gitResult(options.cwd, ["stash", "pop"]);
      }
    }
    if (hostUpdate.exitCode !== 0) {
      preserveIntegration = true;
      const note = relocationNote(relocation, options.language);
      const failure = deliveryFailureMessage({
        language: options.language,
        baseBranch: options.baseBranch,
        branch: integration.branch,
        path: integration.path,
        obstruction,
      });
      throw new Error([failure, ...(note ? [note] : [])].join(" "));
    }
    const sha = (await git(options.cwd, ["rev-parse", "HEAD"])).stdout.trim();
    let push: "pushed" | "deferred" = "pushed";
    let pushNote: string | undefined;
    try {
      await withGithubRetry(
        () => git(options.cwd, ["push", "origin", options.baseBranch]),
        { attempts: 2 },
      );
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error))
        .trim()
        .split("\n")[0];
      push = "deferred";
      pushNote = localize(
        options.language,
        `Delivered locally; push to origin/${options.baseBranch} failed and will be retried at the start of the next run. ${reason}`,
        `Доставлено локально; push в origin/${options.baseBranch} не удался и будет повторён в начале следующего прогона. ${reason}`,
      );
    }
    return {
      sha,
      preserveIntegration,
      delivered: true,
      push,
      ...(pushNote === undefined ? {} : { pushNote }),
      ...(deliveryNote === undefined ? {} : { deliveryNote }),
    };
  } catch (error) {
    if (preserveIntegration) throw error;
    preserveIntegration = true;
    const reason = error instanceof Error ? error.message : String(error);
    const preservation = localize(
      options.language,
      `Preserved integration branch ${integration.branch} at ${integration.path}.`,
      `Интеграционная ветка ${integration.branch} сохранена в ${integration.path}.`,
    );
    if (error instanceof ValidationFailure) {
      throw new ValidationFailure(
        `${reason}\n${preservation}`,
        error.command,
        error.diagnostic,
      );
    }
    throw new Error(`${reason}\n${preservation}`);
  } finally {
    if (!preserveIntegration) {
      await removeWorktreeAndBranch({
        repoRoot: options.cwd,
        path: integration.path,
        branch: integration.branch,
      }).catch(() => undefined);
    }
  }
};
