import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  loadLocalTracker,
  nextLfiId,
  nextRepositoryLfiId,
  parseTrackerDocument,
  runnableLocalTasks,
  serializeTrackerDocument,
  type TrackerDocument,
} from "../src/local-tracker.js";
import {
  withLocalRelationships,
  withoutLocalRelationships,
} from "../src/local-relationships.js";
import { runCommand } from "../src/process.js";
import { formatLocalStatus } from "../src/status.js";
import { trackerDisplayState } from "../src/tracker-state.js";
import {
  loadReconciledLocalTracker,
  reconcileTrackerFilenames,
} from "../src/tracker-files.js";

const document = (
  id: number,
  type: TrackerDocument["type"],
  title: string,
  path: string,
  options: {
    blockedBy?: string[];
    body?: string;
    executionTier?: "light" | "standard" | "deep";
    spec?: string;
    status?: TrackerDocument["status"];
  } = {},
): TrackerDocument => ({
  id: `LFI-${id}`,
  number: id,
  type,
  title,
  status: options.status ?? "ready",
  ...(options.executionTier === undefined
    ? {}
    : { executionTier: options.executionTier }),
  ...(options.spec === undefined ? {} : { spec: options.spec }),
  blockedBy: options.blockedBy ?? [],
  body: options.body ?? "Document.\n",
  path,
});

test("tracker documents round-trip plain marker lines", () => {
  const path = "[READY] LFI-15 — implement-task-parser.md";
  const source = "Type: task\nBlocked by: LFI-12\nTier: deep\n\n## What to build\n\nParse a task.\n";
  const parsed = parseTrackerDocument(source, path);
  assert.deepEqual(parsed, {
    id: "LFI-15",
    number: 15,
    type: "task",
    title: "Implement task parser",
    status: "ready",
    executionTier: "deep",
    blockedBy: ["LFI-12"],
    body: "## What to build\n\nParse a task.\n",
    path,
  });
  const serialized = serializeTrackerDocument(parsed);
  assert.doesNotMatch(serialized, /^---$/mu);
  assert.deepEqual(parseTrackerDocument(serialized, path), parsed);
});

test("task rendering keeps readable relationships outside marker lines", () => {
  const spec = document(14, "spec", "Local first", "[SPEC] LFI-14 — local-first.md");
  const blocker = document(12, "task", "Prerequisite", "[DONE] LFI-12 — prerequisite.md", {
    status: "completed",
  });
  const task = document(15, "task", "Implement parser", "[READY] LFI-15 — implement-parser.md", {
    blockedBy: ["LFI-12"],
    body: "## What to build\n\nParse a task.\n",
    executionTier: "deep",
    spec: "LFI-14",
  });
  const rendered = withLocalRelationships(task, {
    documents: [spec, blocker, task],
    tasks: [blocker, task],
    specs: [spec],
  });

  assert.match(rendered, /^> \*\*Task complexity:\*\* `deep`/u);
  assert.match(rendered, /## Specification[\s\S]*LFI-14/u);
  assert.match(rendered, /## Blocked by[\s\S]*LFI-12/u);
  assert.equal(withoutLocalRelationships(rendered), "## What to build\n\nParse a task.");
});

test("tracker validates blockers and cycles and shares one ID sequence", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-tracker-"));
  const scratch = join(root, ".scratch");
  await mkdir(scratch, { recursive: true });
  const donePath = join(scratch, "[DONE] LFI-12 — prerequisite.md");
  const taskPath = join(scratch, "[READY] LFI-15 — parser.md");
  await writeFile(donePath, serializeTrackerDocument(document(12, "task", "Prerequisite", donePath, {
    status: "completed",
  })));
  await writeFile(taskPath, serializeTrackerDocument(document(15, "task", "Parser", taskPath, {
    blockedBy: ["LFI-12"],
  })));

  const tracker = await loadLocalTracker(scratch);
  assert.equal(nextLfiId(tracker.documents), "LFI-16");

  await writeFile(donePath, serializeTrackerDocument(document(12, "task", "Prerequisite", donePath, {
    blockedBy: ["LFI-15"],
    status: "completed",
  })));
  await assert.rejects(loadLocalTracker(scratch), /cycle/u);
});

test("repository ID allocation includes a canonical filename found only in history", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-id-history-"));
  const scratch = join(root, ".scratch");
  await mkdir(scratch, { recursive: true });
  const path = join(scratch, "[DONE] LFI-9 — deleted.md");
  await writeFile(path, "Type: task\nBlocked by: None\n\nDeleted.\n");
  const git = async (...args: string[]) => {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
  };
  await git("init", "-b", "main");
  await git("config", "user.name", "LFI Test");
  await git("config", "user.email", "lfi@example.test");
  await git("add", ".");
  await git("commit", "-m", "docs: add task");
  await rm(path);
  await git("add", "-u");
  await git("commit", "-m", "docs: remove task");

  assert.equal(await nextRepositoryLfiId(root, []), "LFI-10");
});

test("status comes from filename and reconciliation keeps status prefixes", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-status-filenames-"));
  const feature = join(root, ".scratch", "feature");
  const tasks = join(feature, "issues");
  await mkdir(tasks, { recursive: true });
  const specPath = join(feature, "[SPEC] LFI-1 — feature.md");
  const firstPath = join(tasks, "[READY] LFI-2 — first-task.md");
  const secondPath = join(tasks, "[READY] LFI-3 — second-task.md");
  await writeFile(specPath, serializeTrackerDocument(document(1, "spec", "Feature", specPath)));
  await writeFile(firstPath, serializeTrackerDocument(document(2, "task", "First task", firstPath, {
    spec: "LFI-1",
  })));
  await writeFile(secondPath, serializeTrackerDocument(document(3, "task", "Second task", secondPath, {
    blockedBy: ["LFI-2"],
    spec: "LFI-1",
  })));

  const tracker = await loadLocalTracker(join(root, ".scratch"));
  assert.equal(tracker.tasks[0]?.status, "ready");
  await reconcileTrackerFilenames(tracker, new Set(["LFI-2"]));
  assert.deepEqual((await readdir(tasks)).sort(), [
    "[BLOCKED] LFI-3 — second-task.md",
    "[RUNNING] LFI-2 — first-task.md",
  ]);
  const reloaded = await loadLocalTracker(join(root, ".scratch"));
  assert.equal(reloaded.tasks.find((task) => task.id === "LFI-2")?.status, "ready");
});

test("feature placement supplies the specification relationship", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-feature-placement-"));
  const feature = join(root, ".scratch", "feature");
  const tasks = join(feature, "issues");
  await mkdir(tasks, { recursive: true });
  await writeFile(join(feature, "diagram.png"), "not an image");
  await writeFile(join(feature, "[SPEC] LFI-1 — feature.md"), "Type: spec\nBlocked by: None\n\nFeature.\n");
  await writeFile(join(tasks, "[READY] LFI-2 — task.md"), "Type: task\nBlocked by: None\nTier: standard\n\nTask.\n");

  const tracker = await loadLocalTracker(join(root, ".scratch"));
  assert.equal(tracker.tasks[0]?.spec, "LFI-1");
  await rm(join(feature, "[SPEC] LFI-1 — feature.md"));
  await assert.rejects(loadLocalTracker(join(root, ".scratch")), /exactly one specification/u);
});

test("reconciliation preserves the feature directory after a specification title change", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-layout-change-"));
  const feature = join(root, ".scratch", "feature");
  const tasks = join(feature, "issues");
  await mkdir(tasks, { recursive: true });
  const specPath = join(feature, "[SPEC] LFI-1 — feature.md");
  const taskPath = join(tasks, "[READY] LFI-2 — task.md");
  await writeFile(specPath, serializeTrackerDocument(document(1, "spec", "Feature", specPath)));
  await writeFile(taskPath, serializeTrackerDocument(document(2, "task", "Task", taskPath, {
    spec: "LFI-1",
  })));

  const tracker = await loadLocalTracker(join(root, ".scratch"));
  tracker.specs[0]!.title = "Renamed feature";
  await reconcileTrackerFilenames(tracker, new Set());
  const reconciled = await loadReconciledLocalTracker(join(root, ".scratch"));
  assert.equal(reconciled.specs[0]?.title, "Renamed feature");
  assert.equal(reconciled.specs[0]?.path, join(feature, "[SPEC] LFI-1 — renamed-feature.md"));
  assert.equal(reconciled.tasks[0]?.path, taskPath);
  assert.match(await readFile(reconciled.tasks[0]!.path, "utf8"), /LFI-1 — Renamed feature/u);
});

test("status output groups features and localizes blockers", () => {
  const spec = document(1, "spec", "Feature", "[SPEC] LFI-1 — feature.md");
  const blocker = document(2, "task", "Blocker", "[READY] LFI-2 — blocker.md", {
    spec: "LFI-1",
  });
  const blocked = document(3, "task", "Blocked", "[BLOCKED] LFI-3 — blocked.md", {
    blockedBy: ["LFI-2"],
    spec: "LFI-1",
  });
  const done = document(4, "task", "Done", "[DONE] LFI-4 — done.md", {
    spec: "LFI-1",
    status: "completed",
  });
  const tracker = {
    documents: [spec, blocker, blocked, done],
    tasks: [blocker, blocked, done],
    specs: [spec],
  };

  assert.deepEqual(formatLocalStatus(tracker, new Set(), { language: "ru" }), [
    "Функция: LFI-1 — Feature",
    "[SPEC] LFI-1 — Feature",
    "[READY] LFI-2 — Blocker",
    "[BLOCKED] LFI-3 — Blocked · заблокирована задачами LFI-2",
    "[DONE] LFI-4 — Done",
  ]);
});

test("reconciliation marks a feature directory whose tasks are all closed", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-feature-done-"));
  const feature = join(root, ".scratch", "task-board");
  const tasks = join(feature, "issues");
  await mkdir(tasks, { recursive: true });
  await writeFile(join(feature, "notes.md.txt"), "user material");
  await writeFile(
    join(feature, "[SPEC] LFI-69 — task-board.md"),
    "Type: spec\nBlocked by: None\n\nBoard.\n",
  );
  await writeFile(
    join(tasks, "[DONE] LFI-70 — board-read.md"),
    "Type: task\nBlocked by: None\nTier: standard\n\nRead.\n",
  );
  await writeFile(
    join(tasks, "[CANCELLED] LFI-71 — board-filters.md"),
    "Type: task\nBlocked by: None\nTier: light\n\nFilters.\n",
  );

  const reconciled = await loadReconciledLocalTracker(join(root, ".scratch"));
  const completedFeature = join(root, ".scratch", "[DONE 69-71] task-board");
  assert.deepEqual(await readdir(join(root, ".scratch")), ["[DONE 69-71] task-board"]);
  assert.deepEqual((await readdir(completedFeature)).sort(), [
    "[SPEC] LFI-69 — task-board.md",
    "issues",
    "notes.md.txt",
  ]);
  assert.equal(
    reconciled.specs[0]?.path,
    join(completedFeature, "[SPEC] LFI-69 — task-board.md"),
  );
  assert.equal(
    reconciled.tasks.find((task) => task.id === "LFI-70")?.path,
    join(completedFeature, "issues", "[DONE] LFI-70 — board-read.md"),
  );
});

test("a feature directory loses its completion mark when open work returns", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-feature-reopened-"));
  const feature = join(root, ".scratch", "[DONE 69-70] task-board");
  const tasks = join(feature, "issues");
  await mkdir(tasks, { recursive: true });
  await writeFile(
    join(feature, "[SPEC] LFI-69 — task-board.md"),
    "Type: spec\nBlocked by: None\n\nBoard.\n",
  );
  await writeFile(
    join(tasks, "[DONE] LFI-70 — board-read.md"),
    "Type: task\nBlocked by: None\nTier: standard\n\nRead.\n",
  );
  await writeFile(
    join(tasks, "[READY] LFI-81 — board-export.md"),
    "Type: task\nBlocked by: None\nTier: standard\n\nExport.\n",
  );

  await loadReconciledLocalTracker(join(root, ".scratch"));
  assert.deepEqual(await readdir(join(root, ".scratch")), ["task-board"]);

  const reopened = join(root, ".scratch", "task-board", "issues");
  await rm(join(reopened, "[READY] LFI-81 — board-export.md"));
  await writeFile(
    join(reopened, "[DONE] LFI-81 — board-export.md"),
    "Type: task\nBlocked by: None\nTier: standard\n\nExport.\n",
  );
  await loadReconciledLocalTracker(join(root, ".scratch"));
  assert.deepEqual(await readdir(join(root, ".scratch")), ["[DONE 69-81] task-board"]);
});

test("an open manual check keeps a feature directory unmarked after its tasks close", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-feature-check-"));
  const feature = join(root, ".scratch", "task-board");
  const tasks = join(feature, "issues");
  await mkdir(tasks, { recursive: true });
  await writeFile(
    join(feature, "[SPEC] LFI-69 — task-board.md"),
    "Type: spec\nBlocked by: None\n\nBoard.\n",
  );
  await writeFile(
    join(tasks, "[DONE] LFI-70 — board-read.md"),
    "Type: task\nBlocked by: None\nTier: standard\n\nRead.\n",
  );
  await writeFile(
    join(tasks, "[READY] LFI-71 — browser-check-board.md"),
    "Type: check\nBlocked by: LFI-70\n\nCheck.\n",
  );

  await loadReconciledLocalTracker(join(root, ".scratch"));
  assert.deepEqual(await readdir(join(root, ".scratch")), ["task-board"]);

  await rm(join(tasks, "[READY] LFI-71 — browser-check-board.md"));
  await writeFile(
    join(tasks, "[DONE] LFI-71 — browser-check-board.md"),
    "Type: check\nBlocked by: LFI-70\n\nCheck.\n",
  );
  await loadReconciledLocalTracker(join(root, ".scratch"));
  assert.deepEqual(await readdir(join(root, ".scratch")), ["[DONE 69-71] task-board"]);
});

test("a specification without tasks is never marked complete", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-feature-empty-"));
  const feature = join(root, ".scratch", "task-board");
  await mkdir(feature, { recursive: true });
  await writeFile(
    join(feature, "[SPEC] LFI-69 — task-board.md"),
    "Type: spec\nBlocked by: None\n\nBoard.\n",
  );

  await loadReconciledLocalTracker(join(root, ".scratch"));
  assert.deepEqual(await readdir(join(root, ".scratch")), ["task-board"]);
});

test("status marks a feature whose tasks are all closed", () => {
  const spec = document(69, "spec", "Task board", "[SPEC] LFI-69 — task-board.md");
  const done = document(70, "task", "Board read", "[DONE] LFI-70 — board-read.md", {
    spec: "LFI-69",
    status: "completed",
  });
  const cancelled = document(71, "task", "Filters", "[CANCELLED] LFI-71 — filters.md", {
    spec: "LFI-69",
    status: "cancelled",
  });
  const tracker = {
    documents: [spec, done, cancelled],
    tasks: [done, cancelled],
    specs: [spec],
  };

  assert.deepEqual(formatLocalStatus(tracker, new Set(), { all: true }), [
    "Feature: [DONE] LFI-69 — Task board",
    "[SPEC] LFI-69 — Task board",
    "[DONE] LFI-70 — Board read",
    "LFI-71 — Filters · cancelled",
  ]);
});

test("reconciliation replaces a hand-written completion mark instead of stacking one", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-feature-remark-"));
  const feature = join(root, ".scratch", "[DONE] task-board");
  const tasks = join(feature, "issues");
  await mkdir(tasks, { recursive: true });
  await writeFile(join(feature, "diagram.png"), "not an image");
  await writeFile(
    join(feature, "[SPEC] LFI-69 — task-board.md"),
    "Type: spec\nBlocked by: None\n\nBoard.\n",
  );
  await writeFile(
    join(tasks, "[DONE] LFI-70 — board-read.md"),
    "Type: task\nBlocked by: None\nTier: standard\n\nRead.\n",
  );

  await loadReconciledLocalTracker(join(root, ".scratch"));
  assert.deepEqual(await readdir(join(root, ".scratch")), ["[DONE 69-70] task-board"]);
  assert.ok(
    (await readdir(join(root, ".scratch", "[DONE 69-70] task-board")))
      .includes("diagram.png"),
  );
});

test("a colliding feature directory is refused before anything moves", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-feature-collision-"));
  const scratch = join(root, ".scratch");
  const feature = join(scratch, "task-board");
  await mkdir(join(feature, "issues"), { recursive: true });
  await mkdir(join(scratch, "[DONE 69-70] task-board"), { recursive: true });
  await writeFile(
    join(feature, "[SPEC] LFI-69 — task-board.md"),
    "Type: spec\nBlocked by: None\n\nBoard.\n",
  );
  await writeFile(
    join(feature, "issues", "[DONE] LFI-70 — board-read.md"),
    "Type: task\nBlocked by: None\nTier: standard\n\nRead.\n",
  );

  await assert.rejects(
    loadReconciledLocalTracker(scratch),
    /tracker directory already exists/u,
  );
  assert.deepEqual((await readdir(scratch)).sort(), [
    "[DONE 69-70] task-board",
    "task-board",
  ]);
});

test("the tracker walk skips the archive at its root but not inside a feature", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-tracker-archive-"));
  const scratch = join(root, ".scratch");
  const archivedFeature = join(scratch, "archive", "[DONE 8-9] old-feature", "issues");
  await mkdir(archivedFeature, { recursive: true });
  await writeFile(
    join(scratch, "archive", "[DONE] LFI-7 — standalone.md"),
    "Type: task\nBlocked by: None\n\nArchived task.\n",
  );
  await writeFile(
    join(archivedFeature, "..", "[SPEC] LFI-8 — old-feature.md"),
    "Type: spec\nBlocked by: None\n\nArchived feature.\n",
  );
  await writeFile(
    join(archivedFeature, "[DONE] LFI-9 — old-task.md"),
    "Type: task\nBlocked by: None\n\nArchived task.\n",
  );
  const feature = join(scratch, "feature");
  await mkdir(join(feature, "issues"), { recursive: true });
  await writeFile(
    join(feature, "[SPEC] LFI-1 — feature.md"),
    "Type: spec\nBlocked by: None\n\nFeature.\n",
  );
  await writeFile(
    join(feature, "issues", "[READY] LFI-2 — task.md"),
    "Type: task\nBlocked by: None\n\nTask.\n",
  );

  const tracker = await loadLocalTracker(scratch);
  assert.deepEqual(tracker.documents.map((item) => item.id).sort(), ["LFI-1", "LFI-2"]);

  await mkdir(join(feature, "archive"), { recursive: true });
  await writeFile(
    join(feature, "archive", "[READY] LFI-3 — nested.md"),
    "Type: task\nBlocked by: None\n\nNested task.\n",
  );
  await assert.rejects(loadLocalTracker(scratch), /invalid tracker document placement/u);
});

test("the tracker walk skips research directories inside features", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-tracker-research-"));
  const scratch = join(root, ".scratch");
  const feature = join(scratch, "feature");
  await mkdir(join(feature, "issues"), { recursive: true });
  await mkdir(join(feature, "research", "nested"), { recursive: true });
  await writeFile(
    join(feature, "[SPEC] LFI-1 — feature.md"),
    "Type: spec\nBlocked by: None\n\nFeature.\n",
  );
  await writeFile(
    join(feature, "issues", "[READY] LFI-2 — task.md"),
    "Type: task\nBlocked by: None\n\nTask.\n",
  );
  await writeFile(
    join(feature, "research", "LFI-2-notes.md"),
    "# Free-form research report\n",
  );
  await writeFile(
    join(feature, "research", "nested", "appendix.md"),
    "# Nested appendix\n",
  );

  const tracker = await loadLocalTracker(scratch);
  assert.deepEqual(tracker.documents.map((item) => item.id).sort(), ["LFI-1", "LFI-2"]);
});

test("a decision ticket can block other documents until it is closed", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-decision-blocker-"));
  const scratch = join(root, ".scratch");
  await mkdir(scratch, { recursive: true });
  const researchPath = join(scratch, "[READY] LFI-1 — research.md");
  await writeFile(researchPath, "Type: research\nBlocked by: None\n\nInvestigate.\n");
  await writeFile(
    join(scratch, "[BLOCKED] LFI-2 — grilling.md"),
    "Type: grilling\nBlocked by: LFI-1\n\nDecide.\n",
  );
  await writeFile(
    join(scratch, "[BLOCKED] LFI-3 — task.md"),
    "Type: task\nBlocked by: LFI-1\nTier: standard\n\nBuild.\n",
  );

  const open = await loadLocalTracker(scratch);
  const grilling = open.documents.find((item) => item.id === "LFI-2")!;
  assert.equal(trackerDisplayState(grilling, open, new Set()), "blocked");
  assert.deepEqual(runnableLocalTasks(open).runnable.map((task) => task.id), []);

  await rename(researchPath, join(scratch, "[DONE] LFI-1 — research.md"));
  const closed = await loadLocalTracker(scratch);
  const unblocked = closed.documents.find((item) => item.id === "LFI-2")!;
  assert.equal(trackerDisplayState(unblocked, closed, new Set()), "ready");
  assert.deepEqual(runnableLocalTasks(closed).runnable.map((task) => task.id), ["LFI-3"]);
});

test("a specification cannot be a blocker", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-spec-blocker-"));
  const scratch = join(root, ".scratch");
  const feature = join(scratch, "feature");
  await mkdir(join(feature, "issues"), { recursive: true });
  await writeFile(join(feature, "[SPEC] LFI-1 — spec.md"), "Type: spec\nBlocked by: None\n\nSpec.\n");
  await writeFile(
    join(feature, "issues", "[BLOCKED] LFI-2 — task.md"),
    "Type: task\nBlocked by: LFI-1\nTier: standard\n\nBuild.\n",
  );
  await assert.rejects(loadLocalTracker(scratch), /missing blocker/u);
});
