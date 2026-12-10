import { readFile, rm } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { runAgent } from "./agent-provider.js";
import { unusableSelection, type ProviderLimitTracker } from "./attempt-flags.js";
import type {
  AgentModel,
  LfiConfig,
  LightTierReview,
} from "./config.js";
import { localize, type Language } from "./i18n.js";
import type { RunLogContext } from "./logs.js";
import { reviewPrompt, type PromptTemplates } from "./prompts.js";
import { runRemediationRounds } from "./remediation-loop.js";
import { parseReviewFindings, type ReviewFinding } from "./review-findings.js";
import {
  logDowngradedBlockingFindings,
  reportLightTierReview,
  type ReviewStageResult,
} from "./review-notes.js";
import { recordAgentRun, type RunMetrics } from "./run-metrics.js";
import type { WorkItem } from "./runner-types.js";
import type { openIsolationSession } from "./isolation-provider.js";

const pathIsInside = (parent: string, candidate: string): boolean => {
  const path = relative(resolve(parent), resolve(candidate));
  return path === "" || (
    path !== ".." &&
    !path.startsWith(`..${sep}`) &&
    !isAbsolute(path)
  );
};

/**
 * Runs the review stage: initial review, remediation loop, and verification.
 * Returns `{ passed: true }` when the implementation passes review, or
 * `{ passed: false, attempt }` when the review rejects the work.
 */
export const runReviewStage = async (options: {
  task: WorkItem;
  worktreePath: string;
  branch: string;
  baseRef: string;
  key: string;
  logName: string;
  config: LfiConfig;
  gitDirectory: string;
  language: Language;
  log: RunLogContext;
  worker: AgentModel;
  reviewer: AgentModel;
  verifier: AgentModel;
  promptTemplates?: PromptTemplates;
  session: Awaited<ReturnType<typeof openIsolationSession>>;
  metrics?: RunMetrics;
  /** What the implementer reported it did, quoted to every review phase. */
  taskSummary: string;
  /** Where every phase of this attempt books an exhausted provider allowance. */
  providerLimit: ProviderLimitTracker;
  /** How far the cycle may go; `off` never reaches this function. */
  reviewDepth: LightTierReview;
}): Promise<ReviewStageResult> => {
  const { key, logName } = options;
  // The reviewer, the remediating worker, and the verifier all judge one
  // task: telling them which one spares each of them a search for the task
  // document before it can start.
  const taskContext = {
    taskId: options.task.id,
    issueUrl: options.task.sourcePath,
    taskSummary: options.taskSummary,
  };
  const reviewLogName = `${logName}-review`;
  const findingsPath = resolve(
    options.log.directory,
    `${key}-review-findings.json`,
  );
  if (pathIsInside(options.worktreePath, findingsPath)) {
    throw new Error(localize(
      options.language,
      "The review findings file must be outside the worktree.",
      "Файл замечаний ревью должен находиться вне worktree.",
    ));
  }
  await rm(findingsPath, { force: true });
  const review = await runAgent({
    agent: options.reviewer.agent,
    cwd: options.worktreePath,
    prompt: reviewPrompt({
      baseRef: options.baseRef,
      findingsPath,
      agent: options.reviewer.agent,
      language: options.language,
      ...(options.promptTemplates
        ? { template: options.promptTemplates.review.content }
        : {}),
      taskContext,
    }),
    model: options.reviewer.model,
    reasoning: options.reviewer.reasoning,
    gitDirectory: options.gitDirectory,
    log: options.log,
    logName: reviewLogName,
    idleTimeoutMinutes: options.config.IDLE_TIMEOUT_MINUTES,
    isolationProvider: options.config.ISOLATION_PROVIDER,
    excludedTools: options.config.EXCLUDED_TOOLS,
    prefix: `${key}:review`,
    language: options.language,
    ...(options.reviewer.agent === options.worker.agent ? { session: options.session } : {}),
    writableDirectories: [options.log.directory],
  });
  options.providerLimit.observe(review);
  recordAgentRun(options.metrics, {
    taskId: options.task.id,
    stage: "review",
    agent: options.reviewer.agent,
    model: options.reviewer.model,
    result: review,
  });
  if (review.exitCode !== 0 || review.status !== "completed") {
    return {
      passed: false,
      attempt: {
        task: options.task,
        accepted: false,
        summary: localize(
          options.language,
          `Review phase failed: ${review.summary}`,
          `Этап ревью завершился ошибкой: ${review.summary}`,
        ),
        worktreePath: options.worktreePath,
        branch: options.branch,
        logName: reviewLogName,
        ...unusableSelection(review, options.reviewer),
      },
    };
  }
  let findings: ReviewFinding[];
  try {
    const findingsText = await readFile(findingsPath, "utf8");
    findings = parseReviewFindings(findingsText);
  } catch {
    return {
      passed: false,
      attempt: {
        task: options.task,
        accepted: false,
        summary: localize(
          options.language,
          "Review phase failed: the findings file is missing or invalid.",
          "Этап ревью завершился ошибкой: файл замечаний отсутствует или некорректен.",
        ),
        worktreePath: options.worktreePath,
        branch: options.branch,
        logName: reviewLogName,
      },
    };
  }
  await logDowngradedBlockingFindings({
    findings,
    language: options.language,
    log: options.log,
    logName: reviewLogName,
  });
  const blockingFindings = findings.filter(
    (finding) => finding.severity === "blocking",
  );
  // An advisory depth reviews the work but never spends a remediation and
  // verification round on it: the blockers become notes and the task lands.
  if (options.reviewDepth === "advisory") {
    return {
      passed: true,
      note: await reportLightTierReview({
        taskId: options.task.id,
        mode: "advisory",
        unaddressed: blockingFindings.map((finding) => finding.description),
        language: options.language,
        log: options.log,
        logName: reviewLogName,
      }),
    };
  }
  return await runRemediationRounds({
    task: options.task,
    worktreePath: options.worktreePath,
    branch: options.branch,
    baseRef: options.baseRef,
    key,
    logName,
    reviewLogName,
    config: options.config,
    gitDirectory: options.gitDirectory,
    language: options.language,
    log: options.log,
    worker: options.worker,
    verifier: options.verifier,
    ...(options.promptTemplates
      ? { promptTemplates: options.promptTemplates }
      : {}),
    session: options.session,
    ...(options.metrics ? { metrics: options.metrics } : {}),
    providerLimit: options.providerLimit,
    taskContext,
    blockingFindings,
  });
};
