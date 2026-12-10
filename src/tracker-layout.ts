import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";

import type { TrackerDocument } from "./local-tracker.js";

export const TRACKER_ISSUES_DIRECTORY = "issues";

const featureCompletionPrefix = /^\[DONE(?: \d+(?:-\d+)?)?\] /u;

/**
 * The feature directory's own name, with any completion mark stripped. LFI owns
 * the mark and never the slug, which stays as the user chose it at creation.
 */
const featureDirectorySlug = (name: string): string =>
  name.replace(featureCompletionPrefix, "");

/**
 * Everything a feature is made of: its specification and every document filed
 * under it. The single answer to "which documents is this feature", so that
 * naming and reporting never disagree about the set they judge.
 */
export const featureDocuments = (
  tracker: { documents: readonly TrackerDocument[] },
  specification: TrackerDocument,
): TrackerDocument[] => [
  specification,
  ...tracker.documents.filter(
    (document) => document.spec === specification.id,
  ),
];

/**
 * Whether a feature is complete: it has tasks, and every document filed under
 * its specification is closed. A specification whose tasks are not cut yet is
 * not complete, and neither is one whose tasks are done while a manual check
 * still waits to be run.
 */
export const featureIsComplete = (
  documents: readonly TrackerDocument[],
): boolean => {
  const filed = documents.filter((document) => document.type !== "spec");
  return (
    filed.some((document) => document.type === "task") &&
    filed.every(
      (document) =>
        document.status === "completed" || document.status === "cancelled",
    )
  );
};

/**
 * The name a feature directory must carry, derived from its documents: the
 * slug alone while work is open, and the slug behind the span of identifiers it
 * holds once every task is closed.
 */
export const featureDirectoryName = (
  name: string,
  documents: readonly TrackerDocument[],
): string => {
  const slug = featureDirectorySlug(name);
  if (!featureIsComplete(documents)) return slug;
  const numbers = documents.map((document) => document.number);
  const first = Math.min(...numbers);
  const last = Math.max(...numbers);
  return `[DONE ${first === last ? first : `${first}-${last}`}] ${slug}`;
};

/**
 * The archive lives at the tracker root and holds documents LFI has retired.
 * It is a place, not a status: the walk skips it so status, task selection,
 * compaction and placement validation all see live work only. The name is
 * recognised at the root alone, so a directory called `archive` inside a
 * feature stays ordinary feature content.
 */
export const TRACKER_ARCHIVE_DIRECTORY = "archive";

/**
 * Research notes and reports live inside a feature directory under `research/`
 * and are supporting material rather than tracker tickets. The walk skips this
 * directory inside a feature so free-form Markdown files do not break tracker
 * loading or placement validation.
 */
export const TRACKER_RESEARCH_DIRECTORY = "research";

const markdownFilesIn = (
  directory: string,
  entries: readonly Dirent[],
): string[] =>
  entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => join(directory, entry.name));

const readEntries = (directory: string): Promise<Dirent[]> =>
  readdir(directory, { withFileTypes: true }).catch(() => []);

const nestedMarkdownFiles = async (directory: string): Promise<string[]> => {
  const entries = await readEntries(directory);
  const nested = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => nestedMarkdownFiles(join(directory, entry.name))),
  );
  return [...markdownFilesIn(directory, entries), ...nested.flat()];
};

const featureMarkdownFiles = async (directory: string): Promise<string[]> => {
  const entries = await readEntries(directory);
  const nested = await Promise.all(
    entries
      .filter(
        (entry) =>
          entry.isDirectory() && entry.name !== TRACKER_RESEARCH_DIRECTORY,
      )
      .map((entry) => nestedMarkdownFiles(join(directory, entry.name))),
  );
  return [...markdownFilesIn(directory, entries), ...nested.flat()];
};

export const trackerMarkdownFiles = async (
  directory: string,
  recursive = false,
): Promise<string[]> => {
  const entries = await readEntries(directory);
  const nested = recursive
    ? await Promise.all(
        entries
          .filter(
            (entry) =>
              entry.isDirectory() &&
              entry.name !== TRACKER_ARCHIVE_DIRECTORY,
          )
          .map((entry) => featureMarkdownFiles(join(directory, entry.name))),
      )
    : [];
  return [...markdownFilesIn(directory, entries), ...nested.flat()].sort();
};

const pathParts = (root: string, path: string): string[] =>
  relative(root, path).split(sep);

export const validateTrackerPlacement = (
  trackerRoot: string,
  documents: readonly TrackerDocument[],
): void => {
  const features = new Map<
    string,
    { specs: TrackerDocument[]; tasks: TrackerDocument[] }
  >();
  for (const document of documents) {
    const parts = pathParts(trackerRoot, document.path);
    const standaloneTask = document.type !== "spec" && parts.length === 1;
    const featureSpec = document.type === "spec" && parts.length === 2;
    const featureTask = document.type !== "spec" &&
      parts.length === 3 && parts[1] === TRACKER_ISSUES_DIRECTORY;
    if (
      !standaloneTask && !featureSpec && !featureTask
    ) {
      throw new Error(
        `${document.path}: invalid tracker document placement / неверное расположение документа трекера`,
      );
    }
    if (featureSpec || featureTask) {
      const feature = parts[0]!;
      const group = features.get(feature) ?? { specs: [], tasks: [] };
      (featureSpec ? group.specs : group.tasks).push(document);
      features.set(feature, group);
    }
  }
  for (const [feature, group] of features) {
    if (group.specs.length !== 1) {
      throw new Error(
        `${join(trackerRoot, feature)}: feature directory must contain exactly one specification / каталог функции должен содержать ровно одну спецификацию`,
      );
    }
    const specification = group.specs[0]!;
    for (const task of group.tasks) {
      if (task.spec !== specification.id) {
        throw new Error(
          `${task.path}: task must reference ${specification.id} / задача должна ссылаться на ${specification.id}`,
        );
      }
    }
  }
};
