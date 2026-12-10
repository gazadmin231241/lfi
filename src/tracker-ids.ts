import type { Dirent } from "node:fs";
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { gitResult } from "./git.js";
import { localize, type Language } from "./i18n.js";
import {
  parseTrackerDocument,
  type TrackerDocument,
} from "./local-tracker.js";
import {
  TRACKER_ARCHIVE_DIRECTORY,
  TRACKER_ISSUES_DIRECTORY,
  TRACKER_RESEARCH_DIRECTORY,
  trackerMarkdownFiles,
} from "./tracker-layout.js";

export const DEFAULT_RESERVATION_TTL_MS = 30 * 60 * 1000;
const RESERVATION_LOCK_STALE_MS = 30 * 1000;
const RESERVATION_LOCK_TIMEOUT_MS = 5 * 1000;
const RESERVATION_LOCK_RETRY_MS = 15;

const lfiIdPattern = /\bLFI-(\d+)\b/gu;
const doneDirectoryRangePattern = /^\[DONE (\d+)(?:-(\d+))?\] /u;

export interface IdReservation {
  id: string;
  number: number;
  reservedAt: number;
  expiresAt: number;
}

export interface AllocateLfiIdsOptions {
  count?: number;
  ttlMs?: number;
  now?: number;
  reserve?: boolean;
  language?: Language;
}

export interface AllocateLfiIdsResult {
  ids: string[];
  expiresAt?: number;
}

export type TrackerCheckIssueKind =
  | "invalid-document"
  | "invalid-placement"
  | "duplicate-active"
  | "duplicate-archive"
  | "duplicate-history"
  | "graph-error";

export interface TrackerCheckIssue {
  kind: TrackerCheckIssueKind;
  message: string;
  path?: string;
  id?: string;
  conflictPath?: string;
}

export interface CheckTrackerOptions {
  staged?: boolean;
  language?: Language;
}

export interface TrackerCheckResult {
  ok: boolean;
  checkedFiles: number;
  issues: TrackerCheckIssue[];
  nextAvailableId?: string;
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolveDelay) => {
    setTimeout(resolveDelay, ms);
  });

const readEntries = (directory: string): Promise<Dirent[]> =>
  readdir(directory, { withFileTypes: true }).catch(() => []);

const extractLfiNumbers = (text: string): number[] =>
  [...text.matchAll(lfiIdPattern)].map((match) => Number(match[1]));

const extractDirectoryRangeNumbers = (name: string): number[] => {
  const match = doneDirectoryRangePattern.exec(name);
  if (!match) return [];
  const first = Number(match[1]);
  const last = match[2] === undefined ? first : Number(match[2]);
  return first === last ? [first] : [first, last];
};

const collectScratchNumbers = async (
  directory: string,
  numbers = new Set<number>(),
): Promise<Set<number>> => {
  const entries = await readEntries(directory);
  for (const entry of entries) {
    for (const value of extractLfiNumbers(entry.name)) {
      numbers.add(value);
    }
    if (entry.isDirectory()) {
      for (const value of extractDirectoryRangeNumbers(entry.name)) {
        numbers.add(value);
      }
      await collectScratchNumbers(join(directory, entry.name), numbers);
    }
  }
  return numbers;
};

const isResearchPath = (relativeScratchPath: string): boolean => {
  const parts = relativeScratchPath.split(/[\\/]/u);
  if (parts[0] === TRACKER_ARCHIVE_DIRECTORY) {
    return parts.length >= 4 && parts[2] === TRACKER_RESEARCH_DIRECTORY;
  }
  return parts.length >= 3 && parts[1] === TRACKER_RESEARCH_DIRECTORY;
};

/**
 * Scans all historical paths under `.scratch/` across every local and remote
 * tracking ref so deleted documents or commits on other branches are never
 * silently reused.
 */
const collectGitHistoryNumbers = async (
  cwd: string,
  options: { excludeResearch?: boolean } = {},
): Promise<Map<number, string>> => {
  const history = await gitResult(cwd, [
    "-c",
    "core.quotepath=false",
    "log",
    "--all",
    "--name-only",
    "--format=",
    "--",
    ".scratch",
  ]);
  const found = new Map<number, string>();
  if (history.exitCode !== 0) return found;
  for (const rawLine of history.stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith(".scratch/")) continue;
    const rel = line.slice(".scratch/".length);
    if (options.excludeResearch && isResearchPath(rel)) continue;
    const base = basename(line);
    for (const value of extractLfiNumbers(base)) {
      if (!found.has(value)) found.set(value, line);
    }
  }
  return found;
};

const reservationStatePaths = async (
  cwd: string,
): Promise<{ statePath: string; lockPath: string }> => {
  const common = await gitResult(cwd, ["rev-parse", "--git-common-dir"]);
  if (common.exitCode === 0 && common.stdout.trim()) {
    const raw = common.stdout.trim();
    const commonDir = isAbsolute(raw) ? raw : resolve(cwd, raw);
    return {
      statePath: join(commonDir, "lfi-id-reservations.json"),
      lockPath: join(commonDir, "lfi-id-reservations.lock"),
    };
  }
  const stateDir = join(cwd, ".lfi", "state");
  return {
    statePath: join(stateDir, "id-reservations.json"),
    lockPath: join(stateDir, "id-reservations.lock"),
  };
};

const withReservationLock = async <T>(
  lockPath: string,
  language: Language,
  fn: () => Promise<T>,
): Promise<T> => {
  await mkdir(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + RESERVATION_LOCK_TIMEOUT_MS;
  while (true) {
    try {
      const handle = await open(lockPath, "wx");
      try {
        await handle.writeFile(
          `${JSON.stringify({ pid: process.pid, createdAt: Date.now() })}\n`,
        );
      } finally {
        await handle.close();
      }
      break;
    } catch (error: unknown) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : "";
      if (code !== "EEXIST") throw error;
      const metadata = await stat(lockPath).catch(() => undefined);
      if (
        metadata !== undefined &&
        Date.now() - metadata.mtimeMs > RESERVATION_LOCK_STALE_MS
      ) {
        await rm(lockPath, { force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          localize(
            language,
            `Timed out waiting for ID reservation lock: ${lockPath}`,
            `Истекло время ожидания блокировки бронирования номеров: ${lockPath}`,
          ),
        );
      }
      await delay(RESERVATION_LOCK_RETRY_MS);
    }
  }
  try {
    return await fn();
  } finally {
    await rm(lockPath, { force: true });
  }
};

const readReservations = async (
  statePath: string,
): Promise<IdReservation[]> => {
  const raw = await readFile(statePath, "utf8").catch(() => "");
  if (!raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is IdReservation =>
        typeof entry === "object" &&
        entry !== null &&
        typeof Reflect.get(entry, "id") === "string" &&
        typeof Reflect.get(entry, "number") === "number" &&
        typeof Reflect.get(entry, "reservedAt") === "number" &&
        typeof Reflect.get(entry, "expiresAt") === "number",
    );
  } catch {
    return [];
  }
};

const writeReservations = async (
  statePath: string,
  reservations: readonly IdReservation[],
): Promise<void> => {
  await mkdir(dirname(statePath), { recursive: true });
  const tempPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(reservations, null, 2)}\n`);
  await rename(tempPath, statePath);
};

/**
 * Allocates `count` consecutive, strictly monotonic `LFI-N` identifiers across
 * the working `.scratch/` tree (including `.scratch/archive/`), Git history,
 * and active short-lived reservations shared across worktrees of the repo.
 */
export const allocateLfiIds = async (
  cwd: string,
  options: AllocateLfiIdsOptions = {},
): Promise<AllocateLfiIdsResult> => {
  const language = options.language ?? "en";
  const count = options.count ?? 1;
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(
      localize(
        language,
        `Count must be a positive integer: ${String(count)}`,
        `Количество должно быть целым положительным числом: ${String(count)}`,
      ),
    );
  }
  const ttlMs = options.ttlMs ?? DEFAULT_RESERVATION_TTL_MS;
  const now = options.now ?? Date.now();
  const reserve = options.reserve ?? true;
  const scratchRoot = join(cwd, ".scratch");
  const { statePath, lockPath } = await reservationStatePaths(cwd);

  const allocate = async (): Promise<AllocateLfiIdsResult> => {
    const [onDisk, inHistory, existing] = await Promise.all([
      collectScratchNumbers(scratchRoot),
      collectGitHistoryNumbers(cwd),
      readReservations(statePath),
    ]);
    const activeReservations = existing.filter(
      (entry) => entry.expiresAt > now && !onDisk.has(entry.number),
    );
    const highest = Math.max(
      0,
      ...onDisk,
      ...inHistory.keys(),
      ...activeReservations.map((entry) => entry.number),
    );
    const created: IdReservation[] = [];
    for (let offset = 1; offset <= count; offset++) {
      const number = highest + offset;
      created.push({
        id: `LFI-${number}`,
        number,
        reservedAt: now,
        expiresAt: now + ttlMs,
      });
    }
    if (reserve) {
      await writeReservations(statePath, [...activeReservations, ...created]);
      return {
        ids: created.map((entry) => entry.id),
        expiresAt: now + ttlMs,
      };
    }
    return {
      ids: created.map((entry) => entry.id),
    };
  };

  return reserve ? withReservationLock(lockPath, language, allocate) : allocate();
};

const isActiveTrackerDocumentPath = (
  scratchRoot: string,
  filePath: string,
): boolean => {
  if (!filePath.endsWith(".md")) return false;
  const rel = relative(scratchRoot, filePath);
  if (!rel || rel.startsWith("..")) return false;
  const parts = rel.split(sep);
  if (parts[0] === TRACKER_ARCHIVE_DIRECTORY) return false;
  if (parts.length >= 3 && parts[1] === TRACKER_RESEARCH_DIRECTORY) return false;
  return true;
};

const collectArchiveIdMap = async (
  archiveRoot: string,
  scratchRoot: string,
  found = new Map<string, string>(),
): Promise<Map<string, string>> => {
  const entries = await readEntries(archiveRoot);
  for (const entry of entries) {
    const fullPath = join(archiveRoot, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === TRACKER_RESEARCH_DIRECTORY) continue;
      await collectArchiveIdMap(fullPath, scratchRoot, found);
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    for (const number of extractLfiNumbers(entry.name)) {
      const id = `LFI-${number}`;
      if (!found.has(id)) {
        found.set(id, join(".scratch", relative(scratchRoot, fullPath)));
      }
    }
  }
  return found;
};

const collectHeadActiveIds = async (cwd: string): Promise<Set<string>> => {
  const listed = await gitResult(cwd, [
    "-c",
    "core.quotepath=false",
    "ls-tree",
    "-r",
    "--name-only",
    "HEAD",
    "--",
    ".scratch",
  ]);
  const ids = new Set<string>();
  if (listed.exitCode !== 0) return ids;
  const scratchRoot = join(cwd, ".scratch");
  for (const rawLine of listed.stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const absPath = join(cwd, line);
    if (!isActiveTrackerDocumentPath(scratchRoot, absPath)) continue;
    for (const number of extractLfiNumbers(basename(line))) {
      ids.add(`LFI-${number}`);
    }
  }
  return ids;
};

const collectStagedTrackerChanges = async (
  cwd: string,
  scratchRoot: string,
): Promise<{ addedOrModified: string[]; hasDeletions: boolean }> => {
  const diff = await gitResult(cwd, [
    "-c",
    "core.quotepath=false",
    "diff",
    "--cached",
    "--name-status",
    "-z",
    "--diff-filter=ACMRD",
    "--",
    ".scratch",
  ]);
  if (diff.exitCode !== 0 || !diff.stdout) {
    return { addedOrModified: [], hasDeletions: false };
  }
  const tokens = diff.stdout.split("\0");
  const addedOrModified: string[] = [];
  let hasDeletions = false;
  for (let index = 0; index < tokens.length; index++) {
    const status = tokens[index];
    if (!status) continue;
    const code = status[0];
    if (code === "R" || code === "C") {
      const oldPath = tokens[++index] ?? "";
      const newPath = tokens[++index] ?? "";
      if (oldPath && isActiveTrackerDocumentPath(scratchRoot, join(cwd, oldPath))) {
        hasDeletions = true;
      }
      if (newPath && isActiveTrackerDocumentPath(scratchRoot, join(cwd, newPath))) {
        addedOrModified.push(join(cwd, newPath));
      }
      continue;
    }
    const entry = tokens[++index] ?? "";
    if (!entry) continue;
    const absPath = join(cwd, entry);
    if (!isActiveTrackerDocumentPath(scratchRoot, absPath)) continue;
    if (code === "D") hasDeletions = true;
    else addedOrModified.push(absPath);
  }
  return { addedOrModified: addedOrModified.sort(), hasDeletions };
};

const collectIndexedTrackerPaths = async (
  cwd: string,
  scratchRoot: string,
): Promise<string[]> => {
  const listed = await gitResult(cwd, [
    "-c",
    "core.quotepath=false",
    "ls-files",
    "-z",
    "--",
    ".scratch",
  ]);
  if (listed.exitCode !== 0 || !listed.stdout) return [];
  return listed.stdout
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map((entry) => join(cwd, entry))
    .filter((absPath) => isActiveTrackerDocumentPath(scratchRoot, absPath))
    .sort();
};

const readDocumentSource = async (
  cwd: string,
  absPath: string,
  fromIndex: boolean,
): Promise<string> => {
  if (fromIndex) {
    const gitRelPath = relative(cwd, absPath).split(sep).join("/");
    const shown = await gitResult(cwd, [
      "-c",
      "core.quotepath=false",
      "show",
      `:${gitRelPath}`,
    ]);
    if (shown.exitCode === 0) return shown.stdout;
  }
  return readFile(absPath, "utf8");
};

const inferFeatureSpecs = (documents: readonly TrackerDocument[]): void => {
  const specsByFeature = new Map<string, string>();
  for (const document of documents) {
    if (document.type === "spec") {
      specsByFeature.set(dirname(document.path), document.id);
    }
  }
  for (const document of documents) {
    if (document.type === "spec" || document.spec !== undefined) continue;
    const inferred = specsByFeature.get(dirname(dirname(document.path)));
    if (inferred !== undefined) document.spec = inferred;
  }
};

const hasDependencyCycle = (
  startId: string,
  byId: ReadonlyMap<string, TrackerDocument>,
): boolean => {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const blocker of byId.get(id)?.blockedBy ?? []) {
      if (visit(blocker)) return true;
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  return visit(startId);
};

/**
 * Rejects any active tracker document whose `LFI-N` identifier is already held
 * by a document in `.scratch/archive/`. Pre-existing duplicates inside the
 * archive itself are ignored so legacy history never blocks current work.
 */
export const assertNoArchiveIdCollisions = async (
  scratchRoot: string,
  documents: readonly TrackerDocument[],
  language?: Language,
): Promise<void> => {
  const archiveIds = await collectArchiveIdMap(
    join(scratchRoot, TRACKER_ARCHIVE_DIRECTORY),
    scratchRoot,
  );
  if (archiveIds.size === 0) return;
  for (const document of documents) {
    const conflict = archiveIds.get(document.id);
    if (!conflict) continue;
    const detail = language
      ? localize(
          language,
          `${document.path}: tracker ID ${document.id} is already used in archive (${conflict})`,
          `${document.path}: номер ${document.id} уже занят в архиве (${conflict})`,
        )
      : `${document.path}: tracker ID ${document.id} is already used in archive / номер ${document.id} уже занят в архиве (${conflict})`;
    throw new Error(detail);
  }
};

/**
 * Validates tracker documents for filename/marker format, placement, duplicate
 * IDs (against active documents, `.scratch/archive/`, and Git history), and
 * dependency graph soundness. When `staged: true`, inspects only staged files
 * under `.scratch/` and returns immediately when none are staged.
 */
export const checkTracker = async (
  cwd: string,
  options: CheckTrackerOptions = {},
): Promise<TrackerCheckResult> => {
  const language = options.language ?? "en";
  const scratchRoot = join(cwd, ".scratch");
  const staged = options.staged ?? false;

  const stagedChanges = staged
    ? await collectStagedTrackerChanges(cwd, scratchRoot)
    : undefined;

  if (
    stagedChanges &&
    stagedChanges.addedOrModified.length === 0 &&
    !stagedChanges.hasDeletions
  ) {
    return { ok: true, checkedFiles: 0, issues: [] };
  }

  const allActivePaths = staged
    ? await collectIndexedTrackerPaths(cwd, scratchRoot)
    : await trackerMarkdownFiles(scratchRoot, true);

  // When a deletion is staged, inspect all remaining indexed active documents
  // so broken blocker or specification references are caught immediately.
  const targetPaths = staged
    ? stagedChanges!.hasDeletions
      ? allActivePaths
      : stagedChanges!.addedOrModified
    : allActivePaths;

  if (targetPaths.length === 0) {
    return { ok: true, checkedFiles: 0, issues: [] };
  }

  const targetSet = new Set(targetPaths);

  const issues: TrackerCheckIssue[] = [];
  const parsedDocs: TrackerDocument[] = [];
  const parsedByPath = new Map<string, TrackerDocument>();

  for (const absPath of allActivePaths) {
    const isTarget = targetSet.has(absPath);
    try {
      const source = await readDocumentSource(cwd, absPath, staged);
      const doc = parseTrackerDocument(source, absPath);
      parsedDocs.push(doc);
      parsedByPath.set(absPath, doc);
    } catch (error: unknown) {
      if (isTarget) {
        issues.push({
          kind: "invalid-document",
          path: relative(cwd, absPath),
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  inferFeatureSpecs(parsedDocs);

  const docsById = new Map<string, TrackerDocument[]>();
  const firstDocById = new Map<string, TrackerDocument>();
  const specsByFeature = new Map<string, TrackerDocument[]>();
  for (const doc of parsedDocs) {
    const list = docsById.get(doc.id) ?? [];
    list.push(doc);
    docsById.set(doc.id, list);
    if (!firstDocById.has(doc.id)) firstDocById.set(doc.id, doc);
    const parts = relative(scratchRoot, doc.path).split(sep);
    if (doc.type === "spec" && parts.length === 2) {
      const featureSpecs = specsByFeature.get(parts[0]!) ?? [];
      featureSpecs.push(doc);
      specsByFeature.set(parts[0]!, featureSpecs);
    }
  }

  const [archiveIds, headActiveIds, historyNumbers] = await Promise.all([
    collectArchiveIdMap(join(scratchRoot, TRACKER_ARCHIVE_DIRECTORY), scratchRoot),
    collectHeadActiveIds(cwd),
    collectGitHistoryNumbers(cwd, { excludeResearch: true }),
  ]);

  for (const absPath of targetPaths) {
    const doc = parsedByPath.get(absPath);
    if (!doc) continue;
    const relPath = relative(cwd, absPath);

    // 1. Active-vs-active duplicate check.
    const sameIdDocs = docsById.get(doc.id) ?? [];
    const activeConflict = sameIdDocs.find((other) => other.path !== doc.path);
    if (activeConflict) {
      const conflictRel = relative(cwd, activeConflict.path);
      issues.push({
        kind: "duplicate-active",
        path: relPath,
        id: doc.id,
        conflictPath: conflictRel,
        message: localize(
          language,
          `${relPath}: duplicate tracker ID ${doc.id} (already used by ${conflictRel})`,
          `${relPath}: дубликат номера ${doc.id} (уже занят файлом ${conflictRel})`,
        ),
      });
    }

    // 2. Active-vs-archive duplicate check (legacy archive-vs-archive duplicates are ignored).
    const archivedConflict = archiveIds.get(doc.id);
    if (archivedConflict) {
      issues.push({
        kind: "duplicate-archive",
        path: relPath,
        id: doc.id,
        conflictPath: archivedConflict,
        message: localize(
          language,
          `${relPath}: tracker ID ${doc.id} is already used in archive (${archivedConflict})`,
          `${relPath}: номер ${doc.id} уже занят в архиве (${archivedConflict})`,
        ),
      });
    } else if (!headActiveIds.has(doc.id) && historyNumbers.has(doc.number)) {
      // 3. History collision check for newly introduced IDs not already live at HEAD.
      const historyPath = historyNumbers.get(doc.number)!;
      issues.push({
        kind: "duplicate-history",
        path: relPath,
        id: doc.id,
        conflictPath: historyPath,
        message: localize(
          language,
          `${relPath}: tracker ID ${doc.id} was already used in Git history (${historyPath})`,
          `${relPath}: номер ${doc.id} уже использовался в истории Git (${historyPath})`,
        ),
      });
    }

    // 4. Placement check.
    const parts = relative(scratchRoot, doc.path).split(sep);
    const standalone = doc.type !== "spec" && parts.length === 1;
    const featureSpec = doc.type === "spec" && parts.length === 2;
    const featureDoc =
      doc.type !== "spec" &&
      parts.length === 3 &&
      parts[1] === TRACKER_ISSUES_DIRECTORY;
    if (!standalone && !featureSpec && !featureDoc) {
      issues.push({
        kind: "invalid-placement",
        path: relPath,
        id: doc.id,
        message: localize(
          language,
          `${relPath}: invalid tracker document placement`,
          `${relPath}: неверное расположение документа трекера`,
        ),
      });
    } else if (featureSpec || featureDoc) {
      const featureSpecs = specsByFeature.get(parts[0]!) ?? [];
      if (featureSpecs.length !== 1) {
        issues.push({
          kind: "invalid-placement",
          path: relPath,
          id: doc.id,
          message: localize(
            language,
            `${relPath}: feature directory must contain exactly one specification`,
            `${relPath}: каталог функции должен содержать ровно одну спецификацию`,
          ),
        });
      } else if (featureDoc && doc.spec !== featureSpecs[0]!.id) {
        issues.push({
          kind: "invalid-placement",
          path: relPath,
          id: doc.id,
          message: localize(
            language,
            `${relPath}: document must reference ${featureSpecs[0]!.id}`,
            `${relPath}: документ должен ссылаться на ${featureSpecs[0]!.id}`,
          ),
        });
      }
    }

    // 5. Dependency graph check.
    if (doc.spec) {
      const spec = firstDocById.get(doc.spec);
      if (!spec || spec.type !== "spec") {
        issues.push({
          kind: "graph-error",
          path: relPath,
          id: doc.id,
          message: localize(
            language,
            `${relPath}: missing specification ${doc.spec}`,
            `${relPath}: отсутствует спецификация ${doc.spec}`,
          ),
        });
      }
    }
    for (const blocker of doc.blockedBy) {
      const target = firstDocById.get(blocker);
      if (!target || target.type === "spec") {
        issues.push({
          kind: "graph-error",
          path: relPath,
          id: doc.id,
          message: localize(
            language,
            `${relPath}: missing blocker ${blocker}`,
            `${relPath}: отсутствует блокирующая задача ${blocker}`,
          ),
        });
      }
    }
    if (hasDependencyCycle(doc.id, firstDocById)) {
      issues.push({
        kind: "graph-error",
        path: relPath,
        id: doc.id,
        message: localize(
          language,
          `${relPath}: dependency cycle detected at ${doc.id}`,
          `${relPath}: цикл зависимостей обнаружен у ${doc.id}`,
        ),
      });
    }
  }

  if (issues.length === 0) {
    return {
      ok: true,
      checkedFiles: targetPaths.length,
      issues: [],
    };
  }

  const next = await allocateLfiIds(cwd, {
    count: 1,
    reserve: false,
    language,
  });
  return {
    ok: false,
    checkedFiles: targetPaths.length,
    issues,
    ...(next.ids[0] ? { nextAvailableId: next.ids[0] } : {}),
  };
};
