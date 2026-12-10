import { access, mkdir, rename } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";

import {
  loadLocalTracker,
  saveTrackerDocument,
  type LocalTracker,
  type TrackerDocument,
} from "./local-tracker.js";
import {
  featureDirectoryName,
  featureDocuments,
  TRACKER_ISSUES_DIRECTORY,
} from "./tracker-layout.js";
import { withLocalRelationships } from "./local-relationships.js";
import {
  trackerDisplayState,
  trackerStatusPrefix,
} from "./tracker-state.js";
import { assertNoArchiveIdCollisions } from "./tracker-ids.js";

export const trackerTitleSlug = (title: string): string =>
  title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-|-$/gu, "")
    .slice(0, 80) || "document";

export const trackerFilename = (
  document: TrackerDocument,
  tracker: LocalTracker,
  active: ReadonlySet<string>,
): string => {
  const state = trackerDisplayState(document, tracker, active);
  const prefix =
    state === "cancelled" ? "[CANCELLED]" : trackerStatusPrefix(state);
  return `${prefix} ${document.id} — ${trackerTitleSlug(document.title)}.md`;
};

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

/**
 * Where each feature's directory belongs: its own slug, plus the completion
 * mark LFI derives from the feature's tasks. A specification sitting at the
 * tracker root has no directory of its own to mark, so it is left alone and the
 * placement validator reports it.
 */
const featureDirectories = (
  tracker: LocalTracker,
): { specification: TrackerDocument; destination: string }[] =>
  tracker.specs.map((specification) => {
    const current = dirname(specification.path);
    const destination =
      current === tracker.root
        ? current
        : join(
            dirname(current),
            featureDirectoryName(
              basename(current),
              featureDocuments(tracker, specification),
            ),
          );
    return { specification, destination };
  });

const featureDirectoriesById = (tracker: LocalTracker): Map<string, string> =>
  new Map(
    featureDirectories(tracker).map(({ specification, destination }) => [
      specification.id,
      destination,
    ]),
  );

const reconcileFeatureDirectories = async (
  tracker: LocalTracker,
): Promise<void> => {
  const moves = featureDirectories(tracker)
    .map(({ specification, destination }) => ({
      current: dirname(specification.path),
      destination,
    }))
    .filter((move) => move.current !== move.destination);
  const sources = new Set(moves.map((move) => move.current));
  for (const { destination } of moves) {
    if (sources.has(destination) || !(await exists(destination))) continue;
    throw new Error(
      `${destination}: tracker directory already exists / каталог трекера уже существует`,
    );
  }
  for (const { current, destination } of moves) {
    await rename(current, destination);
    for (const document of tracker.documents) {
      if (!document.path.startsWith(`${current}${sep}`)) continue;
      document.path = join(destination, relative(current, document.path));
    }
  }
};

export const trackerTargetPath = (
  document: TrackerDocument,
  tracker: LocalTracker,
  active: ReadonlySet<string>,
): string => {
  if (tracker.root === undefined) {
    throw new Error(
      "Tracker root is required for reconciliation / для сверки требуется корень трекера",
    );
  }
  const directories = featureDirectoriesById(tracker);
  const filename = trackerFilename(document, tracker, active);
  if (document.type === "spec") {
    return join(directories.get(document.id)!, filename);
  }
  if (document.spec === undefined) return join(tracker.root, filename);
  const feature = directories.get(document.spec);
  if (feature === undefined) {
    throw new Error(
      `${document.id}: missing spec / отсутствует спецификация ${document.spec}`,
    );
  }
  return join(feature, TRACKER_ISSUES_DIRECTORY, filename);
};

export const reconcileTrackerFilenames = async (
  tracker: LocalTracker,
  active: ReadonlySet<string>,
): Promise<void> => {
  if (tracker.root === undefined) {
    throw new Error(
      "Tracker root is required for reconciliation / для сверки требуется корень трекера",
    );
  }
  await reconcileFeatureDirectories(tracker);
  for (const document of tracker.documents) {
    const destination = trackerTargetPath(document, tracker, active);
    if (destination === document.path) continue;
    if (await exists(destination)) {
      throw new Error(
        `${destination}: tracker filename already exists / имя файла трекера уже существует`,
      );
    }
    await mkdir(dirname(destination), { recursive: true });
    await rename(document.path, destination);
    document.path = destination;
  }
  for (const document of tracker.documents) {
    const body = withLocalRelationships(document, tracker);
    if (body === document.body) continue;
    document.body = body;
    await saveTrackerDocument(document);
  }
};

export const loadReconciledLocalTracker = async (
  trackerRoot: string,
  active: ReadonlySet<string> = new Set(),
): Promise<LocalTracker> => {
  const tracker = await loadLocalTracker(trackerRoot, {
    allowPlacementDrift: true,
  });
  await assertNoArchiveIdCollisions(trackerRoot, tracker.documents);
  await reconcileTrackerFilenames(tracker, active);
  return loadLocalTracker(trackerRoot);
};
