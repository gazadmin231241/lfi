import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { runAgent } from "./agent-provider.js";
import {
  resolveIntegrationModel,
  type LfiConfig,
} from "./config.js";
import { commitWorktreeChanges, git, gitResult } from "./git.js";
import type { Language } from "./i18n.js";
import { localize } from "./i18n.js";
import {
  appendRunLog,
  openRunLogStream,
  redactSensitiveText,
  type RunLogContext,
} from "./logs.js";
import {
  mergerPrompt,
  type ResolvedPromptTemplate,
} from "./prompts.js";
import { runProjectCommand } from "./project-command.js";
import {
  recordAgentRun,
  type RunMetrics,
  type StageLabel,
} from "./run-metrics.js";
import type { IsolationSession } from "./isolation-provider.js";
import {
  recoverValidation,
  type ValidationDiagnostic,
  type ValidationRunContext,
} from "./validation-recovery.js";

export type { ValidationDiagnostic } from "./validation-recovery.js";

export const checkpointTracker = async (
  cwd: string,
  message: string,
): Promise<boolean> => {
  const paths = [".scratch"];
  const status = await gitResult(cwd, ["status", "--porcelain", "--", ...paths]);
  if (!status.stdout.trim()) return false;
  const changedPaths = paths.filter((path) => status.stdout.includes(`${path}/`));
  await git(cwd, ["add", "--", ...changedPaths]);
  await git(cwd, ["commit", "-m", message, "--", ...changedPaths]);
  return true;
};

/**
 * Runs the configured integration model against one merge or validation
 * problem, requires a clean committed result, and optionally enforces a path
 * allowlist. LFI, not the model, owns the resulting commit.
 */
export const mergeWithAgent = async (options: {
  cwd: string;
  context: string;
  config: LfiConfig;
  gitDirectory: string;
  log: RunLogContext;
  logName: string;
  language: Language;
  allowedPaths?: readonly string[];
  promptTemplate?: ResolvedPromptTemplate;
  commitMessage?: string;
  requireCommit?: boolean;
  /** Where this invocation is booked; omit to leave it unmeasured. */
  metrics?: RunMetrics;
  taskId?: string;
  stage?: StageLabel;
}): Promise<string> => {
  const startingHead = (await git(options.cwd, ["rev-parse", "HEAD"])).stdout.trim();
  const unmerged = (
    await git(options.cwd, [
      "diff",
      "--name-only",
      "-z",
      "--diff-filter=U",
    ])
  ).stdout
    .split("\0")
    .filter(Boolean);
  const fingerprints = new Map(
    await Promise.all(
      unmerged.map(async (path) => {
        const result = await gitResult(options.cwd, [
          "hash-object",
          "--no-filters",
          "--",
          path,
        ]);
        return [path, result.exitCode === 0 ? result.stdout.trim() : undefined] as const;
      }),
    ),
  );
  const result = await runAgent({
    agent: resolveIntegrationModel(options.config).agent,
    cwd: options.cwd,
    prompt: mergerPrompt({
      context: options.context,
      agent: resolveIntegrationModel(options.config).agent,
      language: options.language,
      ...(options.allowedPaths ? { allowedPaths: options.allowedPaths } : {}),
      ...(options.promptTemplate
        ? { template: options.promptTemplate.content }
        : {}),
    }),
    model: resolveIntegrationModel(options.config).model,
    reasoning: options.config.MERGER_REASONING_EFFORT,
    gitDirectory: options.gitDirectory,
    log: options.log,
    logName: options.logName,
    idleTimeoutMinutes: options.config.IDLE_TIMEOUT_MINUTES,
    isolationProvider: options.config.ISOLATION_PROVIDER,
    excludedTools: options.config.EXCLUDED_TOOLS,
    prefix: "merge",
    language: options.language,
  });
  if (options.taskId !== undefined) {
    recordAgentRun(options.metrics, {
      taskId: options.taskId,
      stage: options.stage ?? "merge",
      agent: resolveIntegrationModel(options.config).agent,
      model: resolveIntegrationModel(options.config).model,
      result,
    });
  }
  if (result.exitCode === 0 && result.status === "completed") {
    for (const path of unmerged) {
      const current = await gitResult(options.cwd, [
        "hash-object",
        "--no-filters",
        "--",
        path,
      ]);
      const fingerprint =
        current.exitCode === 0 ? current.stdout.trim() : undefined;
      if (fingerprint === fingerprints.get(path)) {
        throw new Error(
          localize(
            options.language,
            `Merger did not resolve ${path}: the conflicted path was unchanged.`,
            `Агент слияния не разрешил ${path}: конфликтующий путь не изменился.`,
          ),
        );
      }
    }
    await commitWorktreeChanges(
      options.cwd,
      options.commitMessage ?? "chore(lfi): resolve integration",
    );
    if (options.allowedPaths) {
      const [tracked, untracked] = await Promise.all([
        git(options.cwd, [
          "diff",
          "--name-only",
          "-z",
          `${startingHead}..HEAD`,
        ]),
        git(options.cwd, [
          "ls-files",
          "--others",
          "--exclude-standard",
          "-z",
        ]),
      ]);
      const allowed = new Set(options.allowedPaths);
      const changed = `${tracked.stdout}${untracked.stdout}`
        .split("\0")
        .filter(Boolean);
      const unexpected = changed.filter((path) => !allowed.has(path));
      if (unexpected.length > 0) {
        throw new Error(
          localize(
            options.language,
            `Merger modified paths outside the integrated diff: ${unexpected.join(", ")}`,
            `Агент слияния изменил пути вне объединённого diff: ${unexpected.join(", ")}`,
          ),
        );
      }
    }
  }
  const endingHead = (await git(options.cwd, ["rev-parse", "HEAD"])).stdout.trim();
  const clean =
    (await git(options.cwd, ["status", "--porcelain"])).stdout.trim() === "";
  const commitRequired = options.requireCommit ?? unmerged.length > 0;
  if (
    result.exitCode !== 0 ||
    result.status !== "completed" ||
    (commitRequired && startingHead === endingHead) ||
    !clean
  ) {
    throw new Error(
      localize(
        options.language,
        `Merger failed: ${result.summary}`,
        `Агент слияния завершился с ошибкой: ${result.summary}`,
      ),
    );
  }
  return result.summary;
};

/** A red repository gate with redacted diagnostics safe for repair prompts. */
export class ValidationFailure extends Error {
  readonly command: string;
  readonly diagnostic: ValidationDiagnostic;

  constructor(
    message: string,
    command: string,
    diagnostic: ValidationDiagnostic,
  ) {
    super(message);
    this.name = "ValidationFailure";
    this.command = command;
    this.diagnostic = diagnostic;
  }
}

export type ValidationPhase = "combined" | "baseline";

/** Progress events emitted while validating and recovering an integration. */
export type IntegrationPhaseEvent =
  | {
      kind: "worktree-setup";
      phase: ValidationPhase;
    }
  | {
      kind: "setup";
      phase: ValidationPhase;
      step: number;
      totalSteps: number;
    }
  | {
      kind: "validate";
      phase: ValidationPhase;
      step: number;
      totalSteps: number;
    }
  | {
      kind: "retry";
      phase: ValidationPhase;
      retry: number;
      maxRetries: number;
      repairAttempt?: number;
      maxRepairs?: number;
    }
  | { kind: "baseline-start" }
  | { kind: "repair"; repairAttempt: number; maxRepairs: number }
  | { kind: "post-repair"; repairAttempt: number; maxRepairs: number };

const runLoggedProjectCommand = async (options: {
  log: RunLogContext;
  headerLines: readonly string[];
  command: string;
  cwd: string;
  gitDirectory: string;
  isolationProvider: LfiConfig["ISOLATION_PROVIDER"];
  session?: IsolationSession;
}) => {
  const stream = await openRunLogStream(
    options.log,
    "integration",
    options.headerLines,
  );
  let exitCode: number | undefined;
  try {
    const result = await runProjectCommand({
      command: options.command,
      cwd: options.cwd,
      gitDirectory: options.gitDirectory,
      isolationProvider: options.isolationProvider,
      ...(options.session ? { session: options.session } : {}),
      onStdoutLine: (line) => stream.writeLine(line),
      onStderrLine: (line) => stream.writeLine(line),
    });
    exitCode = result.exitCode;
    return result;
  } finally {
    await stream.close(exitCode === undefined ? [] : [`exit=${exitCode}`]);
  }
};

/**
 * Runs the configured repository gate with bounded command retries and, for a
 * combined worktree, bounded model repair callbacks. Every repair is observed
 * through a fresh full validation; a red baseline never invokes repair here.
 */
export const validateIntegration = async (options: {
  cwd: string;
  config: LfiConfig;
  gitDirectory: string;
  language: Language;
  log: RunLogContext;
  phase: ValidationPhase;
  repair: (
    diagnostic: ValidationDiagnostic,
    repairAttempt: number,
  ) => Promise<void>;
  diagnose?: (diagnostic: ValidationDiagnostic) => Promise<void>;
  onPhase?: (event: IntegrationPhaseEvent) => void;
  session?: IsolationSession;
}): Promise<void> => {
  const hasSetup = Boolean(options.config.WORKTREE_SETUP_COMMAND);
  const hasValidate = Boolean(options.config.VALIDATE_COMMAND);
  const totalSteps = (hasSetup ? 1 : 0) + (hasValidate ? 1 : 0);

  if (options.config.WORKTREE_SETUP_COMMAND) {
    options.onPhase?.({
      kind: "setup",
      phase: options.phase,
      step: 1,
      totalSteps,
    });
    const setup = await runLoggedProjectCommand({
      log: options.log,
      headerLines: [
        `phase=${options.phase}; step=setup`,
        `$ ${options.config.WORKTREE_SETUP_COMMAND}`,
      ],
      command: options.config.WORKTREE_SETUP_COMMAND,
      cwd: options.cwd,
      gitDirectory: options.gitDirectory,
      isolationProvider: options.config.ISOLATION_PROVIDER,
      ...(options.session ? { session: options.session } : {}),
    });
    if (setup.exitCode !== 0) {
      throw new Error(
        localize(
          options.language,
          `Integration setup failed (exit=${setup.exitCode}): $ ${options.config.WORKTREE_SETUP_COMMAND}\n${redactSensitiveText(setup.stderr || setup.stdout)}`,
          `Подготовка общего worktree завершилась с ошибкой (exit=${setup.exitCode}): $ ${options.config.WORKTREE_SETUP_COMMAND}\n${redactSensitiveText(setup.stderr || setup.stdout)}`,
        ),
      );
    }
  }
  // A project can be configured before it has anything to check: the plan
  // exists, the code does not. An empty `VALIDATE_COMMAND` then means "no gate",
  // not "misconfigured", so the integration is assembled and delivered unchecked.
  if (!options.config.VALIDATE_COMMAND) {
    await appendRunLog(options.log, "integration", [
      `phase=${options.phase}; validation=skipped (VALIDATE_COMMAND is empty)`,
    ]);
    return;
  }
  let validationRun = 0;
  const runValidation = async (context: ValidationRunContext) => {
    validationRun += 1;
    if (context.step === "initial") {
      options.onPhase?.({
        kind: "validate",
        phase: options.phase,
        step: hasSetup ? 2 : 1,
        totalSteps,
      });
    } else if (context.step === "retry") {
      options.onPhase?.({
        kind: "retry",
        phase: options.phase,
        retry: context.retry,
        maxRetries: options.config.VALIDATION_RETRY_COUNT,
        ...(context.repairAttempt !== undefined
          ? {
              repairAttempt: context.repairAttempt,
              maxRepairs: options.config.VALIDATION_REPAIR_ATTEMPTS,
            }
          : {}),
      });
    } else {
      options.onPhase?.({
        kind: "post-repair",
        repairAttempt: context.repairAttempt,
        maxRepairs: options.config.VALIDATION_REPAIR_ATTEMPTS,
      });
    }
    return await runLoggedProjectCommand({
      log: options.log,
      headerLines: [
        [
          `phase=${options.phase}`,
          `validation-run=${validationRun}`,
          `validation-step=${context.step}`,
          ...(context.step === "retry" ? [`retry=${context.retry}`] : []),
          ...(context.step !== "initial" && context.repairAttempt !== undefined
            ? [`repair-attempt=${context.repairAttempt}`]
            : []),
        ].join("; "),
        `$ ${options.config.VALIDATE_COMMAND}`,
      ],
      command: options.config.VALIDATE_COMMAND,
      cwd: options.cwd,
      gitDirectory: options.gitDirectory,
      isolationProvider: options.config.ISOLATION_PROVIDER,
      ...(options.session ? { session: options.session } : {}),
    });
  };
  const diagnostic = await recoverValidation({
    command: options.config.VALIDATE_COMMAND,
    language: options.language,
    retryCount: options.config.VALIDATION_RETRY_COUNT,
    repairAttempts: options.phase === "combined"
      ? options.config.VALIDATION_REPAIR_ATTEMPTS
      : 0,
    run: runValidation,
    ...(options.phase === "combined" && options.diagnose
      ? { diagnose: options.diagnose }
      : {}),
    ...(options.phase === "combined"
      ? {
          repair: async (
            failureDiagnostic: ValidationDiagnostic,
            repairAttempt: number,
          ) => {
            options.onPhase?.({
              kind: "repair",
              repairAttempt,
              maxRepairs: options.config.VALIDATION_REPAIR_ATTEMPTS,
            });
            await options.repair(failureDiagnostic, repairAttempt);
          },
        }
      : {}),
  });
  await appendRunLog(options.log, "integration", [
    `phase=${options.phase}; validation-final=${diagnostic ? "failed" : "passed"}`,
  ]);
  if (diagnostic) {
    throw new ValidationFailure(
      localize(
        options.language,
        options.phase === "baseline"
          ? `Baseline validation failed; combined repair was skipped:\n${diagnostic.stderr || diagnostic.stdout}`
          : `Validation failed:\n${diagnostic.stderr || diagnostic.stdout}`,
        options.phase === "baseline"
          ? `Проверка базовой ревизии завершилась с ошибкой; исправление объединённых изменений не запускалось:\n${diagnostic.stderr || diagnostic.stdout}`
          : `Проверка завершилась с ошибкой:\n${diagnostic.stderr || diagnostic.stdout}`,
      ),
      diagnostic.command,
      diagnostic,
    );
  }
};

/**
 * Resolves conflict markers in the operator's own checkout without committing.
 *
 * This is the one agent call that runs against the host working tree rather
 * than an LFI worktree: after a delivery, stashed local edits that conflicted
 * with the delivered content are merged in place. The host branch must stay
 * exactly the delivered revision and the resolution must stay uncommitted
 * local work, so a commit made despite instructions is unwound, the scope is
 * enforced, and any stray change outside it is reverted before judging the
 * result.
 */
export const resolveConflictsInPlaceWithAgent = async (options: {
  cwd: string;
  context: string;
  config: LfiConfig;
  gitDirectory: string;
  log: RunLogContext;
  logName: string;
  language: Language;
  paths: readonly string[];
  promptTemplate?: ResolvedPromptTemplate;
  /** Where this invocation is booked; omit to leave it unmeasured. */
  metrics?: RunMetrics;
  taskId?: string;
  stage?: StageLabel;
}): Promise<void> => {
  const head = async () =>
    (await git(options.cwd, ["rev-parse", "HEAD"])).stdout.trim();
  const snapshot = async (): Promise<Map<string, string>> => {
    const status = await git(options.cwd, [
      "status",
      "--porcelain",
      "--no-renames",
      "-z",
    ]);
    return new Map(
      status.stdout
        .split("\0")
        .filter(Boolean)
        .map((entry) => [entry.slice(3), entry.slice(0, 2)]),
    );
  };
  const startingHead = await head();
  const before = await snapshot();
  const result = await runAgent({
    agent: resolveIntegrationModel(options.config).agent,
    cwd: options.cwd,
    prompt: mergerPrompt({
      context: options.context,
      agent: resolveIntegrationModel(options.config).agent,
      language: options.language,
      allowedPaths: options.paths,
      ...(options.promptTemplate
        ? { template: options.promptTemplate.content }
        : {}),
    }),
    model: resolveIntegrationModel(options.config).model,
    reasoning: options.config.MERGER_REASONING_EFFORT,
    gitDirectory: options.gitDirectory,
    log: options.log,
    logName: options.logName,
    idleTimeoutMinutes: options.config.IDLE_TIMEOUT_MINUTES,
    isolationProvider: options.config.ISOLATION_PROVIDER,
    excludedTools: options.config.EXCLUDED_TOOLS,
    prefix: "merge",
    language: options.language,
  });
  if (options.taskId !== undefined) {
    recordAgentRun(options.metrics, {
      taskId: options.taskId,
      stage: options.stage ?? "merge",
      agent: resolveIntegrationModel(options.config).agent,
      model: resolveIntegrationModel(options.config).model,
      result,
    });
  }
  // The host branch must stay the delivered revision: unwind a commit the
  // agent made despite instructions while keeping its tree intact.
  if ((await head()) !== startingHead) {
    await git(options.cwd, ["reset", "--mixed", startingHead]);
  }
  // Anything newly disturbed outside the conflicted paths is the agent
  // overstepping into the operator's checkout: put it back regardless of how
  // the resolution itself is judged.
  const after = await snapshot();
  const allowed = new Set(options.paths);
  const strayTracked: string[] = [];
  const strayUntracked: string[] = [];
  for (const [path, state] of after) {
    if (allowed.has(path) || before.get(path) === state) continue;
    (state === "??" ? strayUntracked : strayTracked).push(path);
  }
  await Promise.all(
    strayUntracked.map((path) =>
      rm(join(options.cwd, path), { force: true, recursive: true }),
    ),
  );
  if (strayTracked.length > 0) {
    await gitResult(options.cwd, [
      "restore",
      "--source=HEAD",
      "--staged",
      "--worktree",
      "--",
      ...strayTracked,
    ]);
  }
  if (result.exitCode !== 0 || result.status !== "completed") {
    throw new Error(
      localize(
        options.language,
        `Merger failed: ${result.summary}`,
        `Агент слияния завершился с ошибкой: ${result.summary}`,
      ),
    );
  }
  const markers = await gitResult(options.cwd, [
    "grep",
    "-l",
    "-e",
    "^<<<<<<< ",
    "--",
    ...options.paths,
  ]);
  if (markers.exitCode === 0 && markers.stdout.trim() !== "") {
    throw new Error(
      localize(
        options.language,
        `Merger left conflict markers in: ${markers.stdout.trim().split("\n").join(", ")}`,
        `Агент слияния оставил маркеры конфликта в: ${markers.stdout.trim().split("\n").join(", ")}`,
      ),
    );
  }
  // The conflicted pop left unmerged index entries behind; the resolution is
  // plain uncommitted work, so settle the index back onto the delivered HEAD.
  await gitResult(options.cwd, ["restore", "--staged", "--", ...options.paths]);
};
