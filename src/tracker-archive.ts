import { access, mkdir, rename, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { loadLocalTracker, type TrackerDocument } from "./local-tracker.js";
import {
  featureDocuments,
  featureIsComplete,
  TRACKER_ARCHIVE_DIRECTORY,
} from "./tracker-layout.js";

export interface TrackerArchiveResult {
  /** What moved, by the name it now carries in the archive. */
  archived: string[];
  /**
   * What stayed because the archive already holds that name. Overwriting would
   * erase a text for good and a suffix would breed unexplained namesakes, so
   * the document keeps its place and the caller gets told.
   */
  collisions: string[];
}

/** One thing the archive can swallow whole: a feature directory or a file. */
interface ArchiveCandidate {
  name: string;
  source: string;
  documents: readonly TrackerDocument[];
}

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

/**
 * How long ago the feature was last touched, measured across its documents
 * rather than its directory: LFI renames the directory when the feature
 * completes, so a directory mtime would reset the clock at the very moment the
 * feature becomes a candidate.
 */
const lastTouched = async (
  documents: readonly TrackerDocument[],
): Promise<number> => {
  const times = await Promise.all(
    documents.map((document) =>
      stat(document.path)
        .then((metadata) => metadata.mtimeMs)
        .catch(() => Number.POSITIVE_INFINITY),
    ),
  );
  return Math.max(...times);
};

/**
 * Move closed tracker documents nobody has touched for `archiveDays` into the
 * tracker's archive, and report what moved. Zero days means the mechanism is
 * off. The operation neither prints nor commits: the caller owns both.
 */
export const archiveClosedTrackerDocuments = async (
  trackerRoot: string,
  options: {
    archiveDays: number;
    now?: Date;
    /**
     * How a candidate travels to the archive. A plain filesystem rename is
     * enough on its own; a caller whose tracker lives under version control
     * passes a Git move so history reads the trip as a rename.
     */
    move?: (from: string, to: string) => Promise<void>;
  },
): Promise<TrackerArchiveResult> => {
  if (options.archiveDays === 0) return { archived: [], collisions: [] };
  const cutoff =
    (options.now ?? new Date()).getTime() - options.archiveDays * 24 * 60 * 60 * 1000;
  const tracker = await loadLocalTracker(trackerRoot);
  const candidates: ArchiveCandidate[] = [];
  for (const specification of tracker.specs) {
    const directory = dirname(specification.path);
    const documents = featureDocuments(tracker, specification);
    if (!featureIsComplete(documents)) continue;
    candidates.push({ name: basename(directory), source: directory, documents });
  }
  for (const document of tracker.documents) {
    if (dirname(document.path) !== trackerRoot) continue;
    if (document.status !== "completed" && document.status !== "cancelled") {
      continue;
    }
    candidates.push({
      name: basename(document.path),
      source: document.path,
      documents: [document],
    });
  }
  const move = options.move ?? rename;
  const archiveRoot = join(trackerRoot, TRACKER_ARCHIVE_DIRECTORY);
  const archived: string[] = [];
  const collisions: string[] = [];
  for (const candidate of candidates) {
    if ((await lastTouched(candidate.documents)) >= cutoff) continue;
    const destination = join(archiveRoot, candidate.name);
    if (await exists(destination)) {
      collisions.push(candidate.name);
      continue;
    }
    await mkdir(archiveRoot, { recursive: true });
    await move(candidate.source, destination);
    archived.push(candidate.name);
  }
  return { archived: archived.sort(), collisions: collisions.sort() };
};
