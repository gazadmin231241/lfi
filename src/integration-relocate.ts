import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { resolveIntegrationModel, type LfiConfig } from "./config.js";
import { git, gitResult } from "./git.js";
import type { Language } from "./i18n.js";
import { localize } from "./i18n.js";
import {
  openIsolationSession,
  resolveGitIdentity,
  withIsolationSession,
  type IsolationSession,
} from "./isolation-provider.js";
import { appendRunLog, type RunLogContext } from "./logs.js";
import type { RunMetrics } from "./run-metrics.js";
import type { PromptTemplates } from "./prompts.js";
import { mergeWithAgent, validateIntegration } from "./runner-support.js";

/** Opens the configured isolation session around one integration worktree. */
export const withIntegrationSession = async <Result>(
  options: {
    config: LfiConfig;
    agent: ReturnType<typeof resolveIntegrationModel>["agent"];
    worktree: string;
    gitDirectory: string;
  },
  use: (session: IsolationSession) => Promise<Result>,
): Promise<Result> => {
  const identity =
    options.config.ISOLATION_PROVIDER === "none"
      ? {}
      : await resolveGitIdentity(options.worktree);
  return await withIsolationSession(
    () =>
      openIsolationSession({
        provider: options.config.ISOLATION_PROVIDER,
        agent: options.agent,
        worktree: options.worktree,
        gitDirectory: options.gitDirectory,
        homeDirectory: homedir(),
        environment: process.env,
        identity,
      }),
    use,
  );
};

export type Relocation =
  /** The fast-forward failed for a reason relocation cannot fix. */
  | { outcome: "not-attempted" }
  | { outcome: "relocated" }
  | { outcome: "merge-failed"; reason: string }
  | { outcome: "validation-failed"; reason: string };

/**
 * Recovers the run when the local base branch moved ahead while the run was in
 * flight: the validated integration result is replayed on top of the new base
 * so reviewed, validated work is delivered instead of discarded.
 *
 * Merge, not rebase. A rebase rewrites every integration commit and replays
 * conflicts one commit at a time, which the shared `mergeWithAgent` resolver
 * cannot drive: it commits the whole worktree, which would derail an
 * in-progress rebase. A merge keeps the reviewed commits byte-identical, needs
 * a single conflict-resolution node, and still makes the host branch an
 * ancestor of the integration branch, so the retried `--ff-only` succeeds.
 *
 * On any failure the integration branch is restored to the exact validated
 * revision: the preserved branch must stay the work the run actually verified,
 * and the manual `git merge --ff-only` instruction must keep failing rather
 * than silently delivering an unverified relocation.
 */
export const relocateIntegration = async (options: {
  cwd: string;
  integration: { path: string; branch: string };
  baseBranch: string;
  config: LfiConfig;
  gitDirectory: string;
  log: RunLogContext;
  language: Language;
  agent: ReturnType<typeof resolveIntegrationModel>["agent"];
  promptTemplates?: PromptTemplates;
  /** Where this relocation's agent call is booked; omit to leave it unmeasured. */
  metrics?: RunMetrics;
  /** Who the relocation call is booked under, alongside the other integration work. */
  taskId?: string;
}): Promise<Relocation> => {
  // Relocation only addresses one cause: the host base branch carries commits
  // the integration branch does not. Anything else (a dirty host worktree, for
  // instance) is untouched by replaying the work, so behave as before.
  const hostHead = (await git(options.cwd, ["rev-parse", "HEAD"])).stdout.trim();
  const contained = await gitResult(options.cwd, [
    "merge-base",
    "--is-ancestor",
    hostHead,
    options.integration.branch,
  ]);
  if (contained.exitCode === 0) return { outcome: "not-attempted" };
  // A fast-forward is also refused when the host worktree holds locally
  // modified or untracked files where the update must write. Replaying the work
  // does not clear those, so relocate only when every path the update touches
  // is undisturbed on the host. Unrelated local edits are deliberately ignored:
  // they never block the fast-forward, and a repository is rarely spotless.
  const touched = await gitResult(options.cwd, [
    "diff",
    "--name-only",
    "-z",
    hostHead,
    options.integration.branch,
  ]);
  if (touched.exitCode !== 0) return { outcome: "not-attempted" };
  const touchedPaths = touched.stdout.split("\0").filter(Boolean);
  if (touchedPaths.length > 0) {
    const disturbed = await gitResult(options.cwd, [
      "status",
      "--porcelain",
      "--",
      ...touchedPaths,
    ]);
    if (disturbed.exitCode !== 0 || disturbed.stdout.trim() !== "") {
      return { outcome: "not-attempted" };
    }
  }

  const validated = (
    await git(options.integration.path, ["rev-parse", "HEAD"])
  ).stdout.trim();
  const restore = async () => {
    await gitResult(options.integration.path, ["merge", "--abort"]);
    await gitResult(options.integration.path, ["reset", "--hard", validated]);
  };
  try {
    const merge = await gitResult(options.integration.path, [
      "merge",
      options.baseBranch,
      "--no-edit",
    ]);
    if (merge.exitCode !== 0) {
      await mergeWithAgent({
        cwd: options.integration.path,
        context: `Merge the updated ${options.baseBranch} into the validated integration result.\nThe base branch moved ahead while this run was in flight, so the integrated work must be replayed on top of it without losing either side.`,
        config: options.config,
        gitDirectory: options.gitDirectory,
        log: options.log,
        logName: "integration-relocate",
        language: options.language,
        requireCommit: true,
        // Resolving a moved base is a full model call: it belongs in the run's
        // usage under the integration work it is part of.
        ...(options.metrics ? { metrics: options.metrics } : {}),
        ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
        stage: "integration",
        ...(options.promptTemplates
          ? { promptTemplate: options.promptTemplates.merge }
          : {}),
      });
    }
  } catch (error) {
    await restore();
    return {
      outcome: "merge-failed",
      reason: (error instanceof Error ? error.message : String(error))
        .trim()
        .split("\n")[0] ?? "",
    };
  }

  // The result now stands on a different base, so the earlier green run no
  // longer vouches for it. Re-check once, without repair: a red result here
  // means the relocation is unsafe to deliver, not that it needs patching.
  try {
    await withIntegrationSession(
      {
        config: options.config,
        agent: options.agent,
        worktree: options.integration.path,
        gitDirectory: options.gitDirectory,
      },
      async (session) =>
        validateIntegration({
          cwd: options.integration.path,
          config: { ...options.config, VALIDATION_REPAIR_ATTEMPTS: 0 },
          gitDirectory: options.gitDirectory,
          language: options.language,
          log: options.log,
          phase: "combined",
          session,
          repair: async () => undefined,
        }),
    );
  } catch (error) {
    await restore();
    return {
      outcome: "validation-failed",
      reason: (error instanceof Error ? error.message : String(error))
        .trim()
        .split("\n")[0] ?? "",
    };
  }
  return { outcome: "relocated" };
};

/** Records the relocation outcome so a later post-mortem can see it happened. */
export const logRelocation = async (
  log: RunLogContext,
  relocation: Relocation,
): Promise<void> => {
  if (relocation.outcome === "not-attempted") return;
  await appendRunLog(log, "integration", [
    [
      `relocation=${relocation.outcome}`,
      ...("reason" in relocation ? [`reason=${relocation.reason}`] : []),
    ].join("; "),
  ]);
};

/** Explains, in the run language, what the relocation attempt achieved. */
export const relocationNote = (
  relocation: Relocation,
  language: Language,
): string | undefined => {
  if (relocation.outcome === "not-attempted") return undefined;
  if (relocation.outcome === "relocated") {
    return localize(
      language,
      "The result was relocated onto the updated base and re-validated, but the base moved again before it could be delivered; no further relocation is attempted in this run.",
      "Результат был перенесён на обновлённую базу и перепроверен, но база успела уйти вперёд ещё раз до доставки; повторных попыток переноса в этом прогоне не будет.",
    );
  }
  if (relocation.outcome === "merge-failed") {
    return localize(
      language,
      `Relocating the result onto the updated base failed, so the branch was left at the validated revision: ${relocation.reason}`,
      `Перенос результата на обновлённую базу не удался, ветка оставлена на проверенной ревизии: ${relocation.reason}`,
    );
  }
  return localize(
    language,
    `The result was relocated onto the updated base, but the re-check failed, so the branch was left at the validated revision: ${relocation.reason}`,
    `Результат был перенесён на обновлённую базу, но повторная проверка не прошла, поэтому ветка оставлена на проверенной ревизии: ${relocation.reason}`,
  );
};


export type DeliveryObstruction =
  /** The fast-forward failed for a reason this recovery cannot address. */
  | { outcome: "not-applicable" }
  /** Byte-identical untracked copies were removed; the fast-forward can be retried. */
  | { outcome: "cleared"; removed: string[] }
  /** Local files whose content the update would lose stand in the way. */
  | { outcome: "blocked"; paths: string[] };

/**
 * Recovers a fast-forward that git refused not because the base diverged but
 * because the host working tree holds files on paths the update must write.
 *
 * Only one shape of obstruction is cleared automatically: an untracked file
 * whose bytes already equal the blob the integration branch delivers to that
 * path. Removing it changes nothing the operator could lose — the very same
 * content lands there the moment the retried fast-forward succeeds. (A failed
 * merge agent leaving a stray tracker document behind is the common source.)
 * Everything else — a modified tracked file, or an untracked file with
 * different content — is reported by path so the failure names the real
 * obstacle instead of blaming divergent commits that do not exist.
 */
export const clearDeliveryObstructions = async (options: {
  cwd: string;
  branch: string;
}): Promise<DeliveryObstruction> => {
  const hostHead = (
    await git(options.cwd, ["rev-parse", "HEAD"])
  ).stdout.trim();
  const contained = await gitResult(options.cwd, [
    "merge-base",
    "--is-ancestor",
    hostHead,
    options.branch,
  ]);
  if (contained.exitCode !== 0) return { outcome: "not-applicable" };
  const touched = await gitResult(options.cwd, [
    "diff",
    "--name-only",
    "-z",
    hostHead,
    options.branch,
  ]);
  if (touched.exitCode !== 0) return { outcome: "not-applicable" };
  const touchedPaths = touched.stdout.split("\0").filter(Boolean);
  if (touchedPaths.length === 0) return { outcome: "not-applicable" };
  const disturbed = await gitResult(options.cwd, [
    "status",
    "--porcelain",
    "--no-renames",
    "-z",
    "--",
    ...touchedPaths,
  ]);
  if (disturbed.exitCode !== 0) return { outcome: "not-applicable" };
  const entries = disturbed.stdout.split("\0").filter(Boolean);
  if (entries.length === 0) return { outcome: "not-applicable" };
  const removable: string[] = [];
  const blocked: string[] = [];
  for (const entry of entries) {
    const path = entry.slice(3);
    if (!entry.startsWith("??")) {
      blocked.push(path);
      continue;
    }
    const incoming = await gitResult(options.cwd, [
      "rev-parse",
      `${options.branch}:${path}`,
    ]);
    const local = await gitResult(options.cwd, ["hash-object", "--", path]);
    if (
      incoming.exitCode === 0 &&
      local.exitCode === 0 &&
      incoming.stdout.trim() === local.stdout.trim()
    ) {
      removable.push(path);
    } else {
      blocked.push(path);
    }
  }
  // A partial clean-up would leave the retried fast-forward failing on the
  // remaining paths, so remove nothing unless removal resolves everything.
  if (blocked.length > 0 || removable.length === 0) {
    return { outcome: "blocked", paths: blocked };
  }
  await Promise.all(
    removable.map((path) => rm(join(options.cwd, path), { force: true })),
  );
  return { outcome: "cleared", removed: removable };
};

/** Records the cleared or blocking paths so a post-mortem can see them. */
export const logDeliveryObstruction = async (
  log: RunLogContext,
  obstruction: DeliveryObstruction,
): Promise<void> => {
  if (obstruction.outcome === "not-applicable") return;
  await appendRunLog(log, "integration", [
    obstruction.outcome === "cleared"
      ? `delivery-obstruction=cleared; removed=${obstruction.removed.join(", ")}`
      : `delivery-obstruction=blocked; paths=${obstruction.paths.join(", ")}`,
  ]);
};
