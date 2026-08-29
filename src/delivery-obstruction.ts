import { rm } from "node:fs/promises";
import { join } from "node:path";

import type { LfiConfig } from "./config.js";
import { git, gitResult } from "./git.js";
import { localize, type Language } from "./i18n.js";
import { appendRunLog, type RunLogContext } from "./logs.js";
import type { ResolvedPromptTemplate } from "./prompts.js";
import type { RunMetrics } from "./run-metrics.js";
import { resolveConflictsInPlaceWithAgent } from "./runner-support.js";

export type DeliveryObstruction =
  /** The fast-forward failed for a reason this recovery cannot address. */
  | { outcome: "not-applicable" }
  /** Byte-identical untracked copies were removed; the fast-forward can be retried. */
  | { outcome: "cleared"; removed: string[] }
  /** Local files whose content the update would lose stand in the way. */
  | { outcome: "blocked"; paths: string[] }
  /** Differing local edits were set aside losslessly in a labeled stash entry. */
  | { outcome: "stashed"; paths: string[] };

/**
 * Recovers a fast-forward that git refused not because the base diverged but
 * because the host working tree holds files on paths the update must write.
 *
 * An untracked file whose bytes already equal the blob the integration branch
 * delivers to that path is simply removed — the very same content lands there
 * the moment the retried fast-forward succeeds. (A failed merge agent leaving
 * a stray tracker document behind is the common source.) Files with real local
 * edits — a modified tracked file, or an untracked file with different
 * content — are set aside in a labeled git stash entry so the validated result
 * can land; the caller puts them back on top of the delivery. Only when even
 * the stash cannot take them does the failure report the blocking paths, so it
 * names the real obstacle instead of blaming divergent commits that do not
 * exist.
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
  if (blocked.length > 0) {
    // Real local edits: stash them first, so a stash that fails leaves the
    // tree exactly as it was, and only then clear the identical copies.
    const stashed = await gitResult(options.cwd, [
      "stash",
      "push",
      "--include-untracked",
      "-m",
      "lfi: local edits set aside to deliver the validated result",
      "--",
      ...blocked,
    ]);
    if (stashed.exitCode !== 0) return { outcome: "blocked", paths: blocked };
    await Promise.all(
      removable.map((path) => rm(join(options.cwd, path), { force: true })),
    );
    return { outcome: "stashed", paths: blocked };
  }
  if (removable.length === 0) return { outcome: "blocked", paths: [] };
  await Promise.all(
    removable.map((path) => rm(join(options.cwd, path), { force: true })),
  );
  return { outcome: "cleared", removed: removable };
};

export type StashReapply = "reapplied" | "conflicted" | "kept-in-stash";

/**
 * Puts the stashed local edits back on top of the delivered result. A clean
 * pop restores exactly the tree the operator had, now standing on the
 * delivery. A conflicting pop leaves git's conflict markers and unmerged index
 * entries in place with the stash entry kept — the caller decides who resolves
 * them. A pop that could not apply at all (typically an untracked copy
 * colliding with a now-tracked path) leaves the delivered content standing and
 * keeps the edits in the stash.
 */
export const restoreStashedObstructions = async (options: {
  cwd: string;
  paths: string[];
}): Promise<StashReapply> => {
  const popped = await gitResult(options.cwd, ["stash", "pop"]);
  if (popped.exitCode === 0) return "reapplied";
  const unmerged = await gitResult(options.cwd, [
    "ls-files",
    "-u",
    "--",
    ...options.paths,
  ]);
  if (unmerged.exitCode === 0 && unmerged.stdout.trim() !== "") {
    return "conflicted";
  }
  await discardReappliedObstructions(options);
  return "kept-in-stash";
};

/**
 * Restores the delivered content on the obstructed paths after a reapply that
 * will not be kept; the stash entry still holds the operator's edits.
 */
export const discardReappliedObstructions = async (options: {
  cwd: string;
  paths: string[];
}): Promise<void> => {
  await gitResult(options.cwd, [
    "restore",
    "--source=HEAD",
    "--staged",
    "--worktree",
    "--",
    ...options.paths,
  ]);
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
      : `delivery-obstruction=${obstruction.outcome}; paths=${obstruction.paths.join(", ")}`,
  ]);
};

/**
 * Puts the stashed edits back after a successful delivery and says what
 * happened in one operator-facing sentence. A conflicting reapply is handed to
 * the merge agent, which resolves it in place as uncommitted work; when even
 * that fails, the delivered content stands and the edits stay in the stash.
 */
export const reapplyStashedEdits = async (options: {
  cwd: string;
  paths: string[];
  config: LfiConfig;
  gitDirectory: string;
  log: RunLogContext;
  language: Language;
  taskId: string;
  metrics?: RunMetrics;
  promptTemplate?: ResolvedPromptTemplate;
}): Promise<string> => {
  const paths = options.paths.join(", ");
  const keptInStash = localize(
    options.language,
    `Local uncommitted edits (${paths}) differ from the delivered content and could not be merged automatically; they are kept in git stash (stash@{0}) — merge them back with git stash pop.`,
    `Локальные незакоммиченные правки (${paths}) отличаются от доставленного содержимого, и слить их автоматически не удалось; они сохранены в git stash (stash@{0}) — верните их через git stash pop.`,
  );
  const reapply = await restoreStashedObstructions({
    cwd: options.cwd,
    paths: options.paths,
  });
  if (reapply === "reapplied") {
    return localize(
      options.language,
      `Local uncommitted edits (${paths}) were set aside during delivery and reapplied on top of it.`,
      `Локальные незакоммиченные правки (${paths}) были отложены на время доставки и наложены обратно поверх неё.`,
    );
  }
  if (reapply !== "conflicted") return keptInStash;
  try {
    await resolveConflictsInPlaceWithAgent({
      cwd: options.cwd,
      context: localize(
        options.language,
        `The operator's uncommitted local edits were set aside to deliver the validated result, and reapplying them onto the delivered content conflicted. The markers in the listed files hold the delivered content and the operator's edits; merge both intents. The resolution must remain uncommitted local work in the operator's checkout.`,
        `Локальные незакоммиченные правки оператора были отложены, чтобы доставить проверенный результат, и при наложении обратно возник конфликт. Маркеры в перечисленных файлах содержат доставленное содержимое и правки оператора; объедини оба намерения. Результат должен остаться незакоммиченной локальной работой в каталоге оператора.`,
      ),
      config: options.config,
      gitDirectory: options.gitDirectory,
      log: options.log,
      logName: "delivery-conflict",
      language: options.language,
      paths: options.paths,
      taskId: options.taskId,
      stage: "merge",
      ...(options.metrics ? { metrics: options.metrics } : {}),
      ...(options.promptTemplate
        ? { promptTemplate: options.promptTemplate }
        : {}),
    });
    return localize(
      options.language,
      `Local uncommitted edits (${paths}) conflicted with the delivered content; the merge agent resolved them in place, and the resolution is uncommitted in the working tree. The original edits are also kept in git stash (stash@{0}).`,
      `Локальные незакоммиченные правки (${paths}) конфликтовали с доставленным содержимым; агент слияния разрешил конфликт на месте, результат остался незакоммиченным в рабочем каталоге. Исходные правки на всякий случай сохранены в git stash (stash@{0}).`,
    );
  } catch (error) {
    await appendRunLog(options.log, "integration", [
      `delivery-conflict-agent-failed; reason=${
        (error instanceof Error ? error.message : String(error))
          .trim()
          .split("\n")[0] ?? ""
      }`,
    ]);
    await discardReappliedObstructions({
      cwd: options.cwd,
      paths: options.paths,
    });
    return keptInStash;
  }
};

/**
 * Names the real obstacle when the fast-forward could not be recovered: the
 * blocking local paths when they are known, the divergent commits otherwise.
 */
export const deliveryFailureMessage = (options: {
  language: Language;
  baseBranch: string;
  branch: string;
  path: string;
  obstruction: DeliveryObstruction;
}): string => {
  const blocking =
    (options.obstruction.outcome === "blocked" ||
      options.obstruction.outcome === "stashed") &&
    options.obstruction.paths.length > 0
      ? options.obstruction.paths.join(", ")
      : undefined;
  if (blocking !== undefined) {
    return localize(
      options.language,
      `Could not fast-forward local ${options.baseBranch} to the validated result, so nothing was delivered. Local changes or untracked files sit on paths the update must write: ${blocking}. Move or remove them, then retry: git merge --ff-only ${options.branch}. The integration branch was preserved at ${options.path}.`,
      `Не удалось обновить локальную ${options.baseBranch} до проверенного результата fast-forward, работа не доставлена. На путях, которые должно записать обновление, лежат локальные изменения или неотслеживаемые файлы: ${blocking}. Уберите или перенесите их, затем повторите: git merge --ff-only ${options.branch}. Интеграционная ветка сохранена в ${options.path}.`,
    );
  }
  return localize(
    options.language,
    `Could not fast-forward local ${options.baseBranch} to the validated result, so nothing was delivered. Reconcile or relocate the divergent local commits, then retry: git merge --ff-only ${options.branch}. The integration branch was preserved at ${options.path}.`,
    `Не удалось обновить локальную ${options.baseBranch} до проверенного результата fast-forward, работа не доставлена. Согласуйте или перенесите расходящиеся локальные коммиты, затем повторите: git merge --ff-only ${options.branch}. Интеграционная ветка сохранена в ${options.path}.`,
  );
};
