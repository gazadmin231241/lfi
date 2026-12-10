import { readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";

import { runAgent } from "./agent-provider.js";
import { unusableSelection, type ProviderLimitTracker } from "./attempt-flags.js";
import type { AgentModel, LfiConfig } from "./config.js";
import { commitWorktreeChanges, git } from "./git.js";
import { localize, type Language } from "./i18n.js";
import type { RunLogContext } from "./logs.js";
import {
  reReviewPrompt,
  remediationPrompt,
  type PromptTaskContext,
  type PromptTemplates,
} from "./prompts.js";
import {
  unresolvedVerificationSummary,
  type ReviewStageResult,
} from "./review-notes.js";
import { parseVerificationVerdicts, type ReviewFinding } from "./review-findings.js";
import { recordAgentRun, type RunMetrics } from "./run-metrics.js";
import type { WorkItem } from "./runner-types.js";
import type { openIsolationSession } from "./isolation-provider.js";

/**
 * Drives the bounded remediation and verification rounds that follow a review
 * which found blockers: the worker fixes the findings LFI commits, the verifier
 * rules on each one, and only findings still called unresolved go into the next
 * round. Returns `{ passed: true }` once nothing blocking is left standing.
 */
export const runRemediationRounds = async (options: {
  task: WorkItem;
  worktreePath: string;
  branch: string;
  baseRef: string;
  key: string;
  logName: string;
  /** Where the review that produced these findings was logged. */
  reviewLogName: string;
  config: LfiConfig;
  gitDirectory: string;
  language: Language;
  log: RunLogContext;
  worker: AgentModel;
  verifier: AgentModel;
  promptTemplates?: PromptTemplates;
  session: Awaited<ReturnType<typeof openIsolationSession>>;
  metrics?: RunMetrics;
  providerLimit: ProviderLimitTracker;
  /** The task every phase is told it is working on. */
  taskContext: PromptTaskContext;
  blockingFindings: readonly ReviewFinding[];
}): Promise<ReviewStageResult> => {
  const { key, logName, reviewLogName, taskContext, blockingFindings } = options;
  // Nothing blocking stands, so there is nothing to remediate or verify.
  if (blockingFindings.length === 0) return { passed: true };
  let activeBlockingFindings = blockingFindings;
  if (options.config.MAX_REMEDIATION_ROUNDS === 0) {
    return {
      passed: false,
      attempt: {
        task: options.task,
        accepted: false,
        summary: localize(
          options.language,
          `Review phase found blocking findings: ${blockingFindings.length}.`,
          `Этап ревью выявил блокирующие замечания: ${blockingFindings.length}.`,
        ),
        worktreePath: options.worktreePath,
        branch: options.branch,
        logName: reviewLogName,
      },
    };
  }
  for (
    let round = 1;
    round <= options.config.MAX_REMEDIATION_ROUNDS;
    round += 1
  ) {
    const targetedFindingsText = JSON.stringify(activeBlockingFindings);
    const remediationLogName = `${logName}-remediation`;
    const remediationStart = (await git(
      options.worktreePath,
      ["rev-parse", "HEAD"],
    )).stdout.trim();
    const remediation = await runAgent({
      agent: options.worker.agent,
      cwd: options.worktreePath,
      prompt: remediationPrompt({
        findings: targetedFindingsText,
        language: options.language,
        agent: options.worker.agent,
        ...(options.promptTemplates
          ? { template: options.promptTemplates.remediation.content }
          : {}),
        taskContext,
      }),
      model: options.worker.model,
      reasoning: options.worker.reasoning,
      gitDirectory: options.gitDirectory,
      log: options.log,
      logName: remediationLogName,
      idleTimeoutMinutes: options.config.IDLE_TIMEOUT_MINUTES,
      isolationProvider: options.config.ISOLATION_PROVIDER,
      excludedTools: options.config.EXCLUDED_TOOLS,
      prefix: `${key}:remediation`,
      language: options.language,
      session: options.session,
    });
    options.providerLimit.observe(remediation);
    recordAgentRun(options.metrics, {
      taskId: options.task.id,
      stage: "remediation",
      agent: options.worker.agent,
      model: options.worker.model,
      result: remediation,
    });
    if (remediation.exitCode !== 0 || remediation.status !== "completed") {
      return {
        passed: false,
        attempt: {
          task: options.task,
          accepted: false,
          summary: localize(
            options.language,
            `Remediation phase failed: ${remediation.summary}`,
            `Этап исправления завершился ошибкой: ${remediation.summary}`,
          ),
          worktreePath: options.worktreePath,
          branch: options.branch,
          logName: remediationLogName,
          ...unusableSelection(remediation, options.worker),
        },
      };
    }
    const remediationEnd = (await git(
      options.worktreePath,
      ["rev-parse", "HEAD"],
    )).stdout.trim();
    if (remediationEnd !== remediationStart) {
      return {
        passed: false,
        attempt: {
          task: options.task,
          accepted: false,
          summary: localize(
            options.language,
            "Remediation phase failed: the remediation session created a commit.",
            "Этап исправления завершился ошибкой: сессия исправления создала commit.",
          ),
          worktreePath: options.worktreePath,
          branch: options.branch,
          logName: remediationLogName,
        },
      };
    }
    await commitWorktreeChanges(
      options.worktreePath,
      `fix(lfi): remediate ${options.task.id}`,
    );
    const verificationLogName = `${logName}-verification`;
    const verificationVerdictsPath = resolve(
      options.log.directory,
      `${key}-verification-verdicts.json`,
    );
    await rm(verificationVerdictsPath, { force: true });
    const verification = await runAgent({
      agent: options.verifier.agent,
      cwd: options.worktreePath,
      prompt: reReviewPrompt({
        baseRef: options.baseRef,
        verdictsPath: verificationVerdictsPath,
        originalFindings: targetedFindingsText,
        agent: options.verifier.agent,
        language: options.language,
        ...(options.promptTemplates
          ? { template: options.promptTemplates["re-review"].content }
          : {}),
        taskContext,
      }),
      model: options.verifier.model,
      reasoning: options.verifier.reasoning,
      gitDirectory: options.gitDirectory,
      log: options.log,
      logName: verificationLogName,
      idleTimeoutMinutes: options.config.IDLE_TIMEOUT_MINUTES,
      isolationProvider: options.config.ISOLATION_PROVIDER,
      excludedTools: options.config.EXCLUDED_TOOLS,
      prefix: `${key}:verification`,
      language: options.language,
      ...(options.verifier.agent === options.worker.agent ? { session: options.session } : {}),
      writableDirectories: [options.log.directory],
    });
    options.providerLimit.observe(verification);
    recordAgentRun(options.metrics, {
      taskId: options.task.id,
      stage: "verification",
      agent: options.verifier.agent,
      model: options.verifier.model,
      result: verification,
    });
    if (verification.exitCode !== 0 || verification.status !== "completed") {
      return {
        passed: false,
        attempt: {
          task: options.task,
          accepted: false,
          summary: localize(
            options.language,
            `Verification phase failed: ${verification.summary}`,
            `Этап верификации завершился ошибкой: ${verification.summary}`,
          ),
          worktreePath: options.worktreePath,
          branch: options.branch,
          logName: verificationLogName,
          ...unusableSelection(verification, options.verifier),
        },
      };
    }
    try {
      const verdictsText = await readFile(verificationVerdictsPath, "utf8");
      const verdicts = parseVerificationVerdicts(
        verdictsText,
        activeBlockingFindings.length,
      );
      const unresolvedFindings = activeBlockingFindings.filter(
        (_finding, index) => verdicts[index]?.verdict === "unresolved",
      );
      if (unresolvedFindings.length > 0) {
        if (round < options.config.MAX_REMEDIATION_ROUNDS) {
          activeBlockingFindings = unresolvedFindings;
          continue;
        }
        return {
          passed: false,
          attempt: {
            task: options.task,
            accepted: false,
            summary: unresolvedVerificationSummary({
              findings: activeBlockingFindings,
              verdicts,
              rounds: round,
              language: options.language,
            }),
            worktreePath: options.worktreePath,
            branch: options.branch,
            logName: verificationLogName,
          },
        };
      }
    } catch {
      return {
        passed: false,
        attempt: {
          task: options.task,
          accepted: false,
          summary: localize(
            options.language,
            "Verification phase failed: the verdicts file is missing, invalid, or does not match the original findings.",
            "Этап верификации завершился ошибкой: файл вердиктов отсутствует, некорректен или не соответствует исходным замечаниям.",
          ),
          worktreePath: options.worktreePath,
          branch: options.branch,
          logName: verificationLogName,
        },
      };
    }
    break;
  }
  return { passed: true };
};
