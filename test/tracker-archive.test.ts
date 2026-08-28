import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readdir,
  rename,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { archiveClosedTrackerDocuments } from "../src/tracker-archive.js";

const day = 24 * 60 * 60 * 1000;
const now = new Date("2026-08-28T12:00:00.000Z");
const daysAgo = (days: number): Date => new Date(now.getTime() - days * day);

const trackerRoot = (): Promise<string> =>
  mkdtemp(join(tmpdir(), "lfi-tracker-archive-"));

/** One tracker document on disk, aged so the operation can judge it. */
const writeDocument = async (
  root: string,
  relativePath: string,
  type: "spec" | "task",
  modified: Date,
): Promise<string> => {
  const path = join(root, relativePath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `Type: ${type}\nBlocked by: None\n\n## Body\n\nText.\n`);
  await utimes(path, modified, modified);
  return path;
};

const entries = async (directory: string): Promise<string[]> =>
  readdir(directory).then(
    (names) => names.sort(),
    () => [],
  );

test("a completed feature untouched for longer than the threshold moves into the archive whole", async () => {
  const root = await trackerRoot();
  await writeDocument(
    root,
    "[DONE 1-2] shipped-thing/[SPEC] LFI-1 — shipped-thing.md",
    "spec",
    daysAgo(30),
  );
  await writeDocument(
    root,
    "[DONE 1-2] shipped-thing/issues/[DONE] LFI-2 — do-the-thing.md",
    "task",
    daysAgo(20),
  );

  const result = await archiveClosedTrackerDocuments(root, {
    archiveDays: 14,
    now,
  });

  assert.deepEqual(result.archived, ["[DONE 1-2] shipped-thing"]);
  assert.deepEqual(await entries(root), ["archive"]);
  assert.deepEqual(await entries(join(root, "archive")), [
    "[DONE 1-2] shipped-thing",
  ]);
  assert.deepEqual(
    await entries(join(root, "archive", "[DONE 1-2] shipped-thing")),
    ["[SPEC] LFI-1 — shipped-thing.md", "issues"],
  );
  assert.deepEqual(
    await entries(
      join(root, "archive", "[DONE 1-2] shipped-thing", "issues"),
    ),
    ["[DONE] LFI-2 — do-the-thing.md"],
  );
  await stat(
    join(
      root,
      "archive",
      "[DONE 1-2] shipped-thing",
      "issues",
      "[DONE] LFI-2 — do-the-thing.md",
    ),
  );
});

test("a completed feature touched inside the window stays in the tracker", async () => {
  const root = await trackerRoot();
  await writeDocument(
    root,
    "[DONE 1-2] fresh-thing/[SPEC] LFI-1 — fresh-thing.md",
    "spec",
    daysAgo(5),
  );
  await writeDocument(
    root,
    "[DONE 1-2] fresh-thing/issues/[DONE] LFI-2 — do-the-thing.md",
    "task",
    daysAgo(3),
  );

  const result = await archiveClosedTrackerDocuments(root, {
    archiveDays: 14,
    now,
  });

  assert.deepEqual(result.archived, []);
  assert.deepEqual(await entries(root), ["[DONE 1-2] fresh-thing"]);
});

test("a feature's age comes from its newest document, not its oldest", async () => {
  const root = await trackerRoot();
  await writeDocument(
    root,
    "[DONE 1-2] long-running/[SPEC] LFI-1 — long-running.md",
    "spec",
    daysAgo(90),
  );
  await writeDocument(
    root,
    "[DONE 1-2] long-running/issues/[DONE] LFI-2 — do-the-thing.md",
    "task",
    daysAgo(2),
  );

  const result = await archiveClosedTrackerDocuments(root, {
    archiveDays: 14,
    now,
  });

  assert.deepEqual(result.archived, []);
  assert.deepEqual(await entries(root), ["[DONE 1-2] long-running"]);
});

test("a feature with one open task stays however old its documents are", async () => {
  const root = await trackerRoot();
  await writeDocument(
    root,
    "half-done-thing/[SPEC] LFI-1 — half-done-thing.md",
    "spec",
    daysAgo(200),
  );
  await writeDocument(
    root,
    "half-done-thing/issues/[DONE] LFI-2 — do-the-thing.md",
    "task",
    daysAgo(200),
  );
  await writeDocument(
    root,
    "half-done-thing/issues/[READY] LFI-3 — do-the-other-thing.md",
    "task",
    daysAgo(200),
  );

  const result = await archiveClosedTrackerDocuments(root, {
    archiveDays: 14,
    now,
  });

  assert.deepEqual(result.archived, []);
  assert.deepEqual(await entries(root), ["half-done-thing"]);
});

test("a closed standalone document moves as a file while an open one stays", async () => {
  const root = await trackerRoot();
  await writeDocument(root, "[DONE] LFI-1 — settled-question.md", "task", daysAgo(30));
  await writeDocument(root, "[CANCELLED] LFI-2 — dropped-idea.md", "task", daysAgo(30));
  await writeDocument(root, "[READY] LFI-3 — open-question.md", "task", daysAgo(300));

  const result = await archiveClosedTrackerDocuments(root, {
    archiveDays: 14,
    now,
  });

  assert.deepEqual(result.archived, [
    "[CANCELLED] LFI-2 — dropped-idea.md",
    "[DONE] LFI-1 — settled-question.md",
  ]);
  assert.deepEqual(await entries(root), [
    "[READY] LFI-3 — open-question.md",
    "archive",
  ]);
  assert.deepEqual(await entries(join(root, "archive")), [
    "[CANCELLED] LFI-2 — dropped-idea.md",
    "[DONE] LFI-1 — settled-question.md",
  ]);
});

test("a directory holding no tracker documents is never archived", async () => {
  const root = await trackerRoot();
  const scripts = join(root, "scripts");
  await mkdir(scripts, { recursive: true });
  const helper = join(scripts, "helper.sh");
  await writeFile(helper, "#!/bin/sh\n");
  await utimes(helper, daysAgo(400), daysAgo(400));
  await utimes(scripts, daysAgo(400), daysAgo(400));

  const result = await archiveClosedTrackerDocuments(root, {
    archiveDays: 14,
    now,
  });

  assert.deepEqual(result.archived, []);
  assert.deepEqual(await entries(root), ["scripts"]);
});

test("a name already taken in the archive leaves the document in place and is reported", async () => {
  const root = await trackerRoot();
  await writeDocument(
    root,
    "[DONE 1-2] shipped-thing/[SPEC] LFI-1 — shipped-thing.md",
    "spec",
    daysAgo(30),
  );
  await writeDocument(
    root,
    "[DONE 1-2] shipped-thing/issues/[DONE] LFI-2 — do-the-thing.md",
    "task",
    daysAgo(30),
  );
  const occupied = join(
    root,
    "archive",
    "[DONE 1-2] shipped-thing",
    "[SPEC] LFI-1 — shipped-thing.md",
  );
  await mkdir(dirname(occupied), { recursive: true });
  await writeFile(occupied, "An earlier namesake.\n");

  const result = await archiveClosedTrackerDocuments(root, {
    archiveDays: 14,
    now,
  });

  assert.deepEqual(result.archived, []);
  assert.deepEqual(result.collisions, ["[DONE 1-2] shipped-thing"]);
  assert.deepEqual(await entries(root), [
    "[DONE 1-2] shipped-thing",
    "archive",
  ]);
  assert.deepEqual(
    await entries(join(root, "archive", "[DONE 1-2] shipped-thing")),
    ["[SPEC] LFI-1 — shipped-thing.md"],
  );
});

test("a zero threshold moves nothing and creates no archive directory", async () => {
  const root = await trackerRoot();
  await writeDocument(
    root,
    "[DONE 1-2] shipped-thing/[SPEC] LFI-1 — shipped-thing.md",
    "spec",
    daysAgo(400),
  );
  await writeDocument(
    root,
    "[DONE 1-2] shipped-thing/issues/[DONE] LFI-2 — do-the-thing.md",
    "task",
    daysAgo(400),
  );
  await writeDocument(root, "[DONE] LFI-3 — settled-question.md", "task", daysAgo(400));

  const result = await archiveClosedTrackerDocuments(root, {
    archiveDays: 0,
    now,
  });

  assert.deepEqual(result, { archived: [], collisions: [] });
  assert.deepEqual(await entries(root), [
    "[DONE 1-2] shipped-thing",
    "[DONE] LFI-3 — settled-question.md",
  ]);
});

test("the caller supplies how a document moves, so a Git move can replace a plain rename", async () => {
  const root = await trackerRoot();
  await writeDocument(
    root,
    "[DONE 1-1] shipped-thing/[SPEC] LFI-1 — shipped-thing.md",
    "spec",
    daysAgo(30),
  );
  await writeDocument(
    root,
    "[DONE 1-1] shipped-thing/issues/[DONE] LFI-2 — do-the-thing.md",
    "task",
    daysAgo(30),
  );
  const moves: [string, string][] = [];

  const result = await archiveClosedTrackerDocuments(root, {
    archiveDays: 14,
    now,
    move: async (from, to) => {
      moves.push([from, to]);
      await rename(from, to);
    },
  });

  assert.deepEqual(result.archived, ["[DONE 1-1] shipped-thing"]);
  assert.deepEqual(moves, [
    [
      join(root, "[DONE 1-1] shipped-thing"),
      join(root, "archive", "[DONE 1-1] shipped-thing"),
    ],
  ]);
  assert.deepEqual(await entries(join(root, "archive")), [
    "[DONE 1-1] shipped-thing",
  ]);
});
