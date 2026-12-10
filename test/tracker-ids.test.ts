import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { configureTrackerContract } from "../src/local-setup.js";
import { runCommand } from "../src/process.js";
import { localStatusLines } from "../src/status.js";
import {
  allocateLfiIds,
  checkTracker,
  DEFAULT_RESERVATION_TTL_MS,
} from "../src/tracker-ids.js";

const git = async (cwd: string, ...args: string[]): Promise<void> => {
  const result = await runCommand("git", args, { cwd });
  assert.equal(result.exitCode, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
};

const initGitRepo = async (prefix: string): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), prefix));
  await git(root, "init", "-b", "main");
  await git(root, "config", "user.name", "LFI Test");
  await git(root, "config", "user.email", "lfi@example.test");
  return root;
};

const writeDoc = async (
  root: string,
  relativePath: string,
  content: string,
): Promise<string> => {
  const fullPath = join(root, relativePath);
  await mkdir(dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content);
  return fullPath;
};

test("allocates monotonic LFI-N across active scratch, archive, and git history", async () => {
  const root = await initGitRepo("lfi-id-alloc-");
  await writeDoc(
    root,
    ".scratch/[READY] LFI-4 — active-task.md",
    "Type: task\nBlocked by: None\nTier: light\n\nActive.\n",
  );
  await writeDoc(
    root,
    ".scratch/archive/[DONE] LFI-9 — archived-task.md",
    "Type: task\nBlocked by: None\nTier: light\n\nArchived.\n",
  );
  const deletedPath = await writeDoc(
    root,
    ".scratch/[DONE] LFI-12 — deleted-task.md",
    "Type: task\nBlocked by: None\nTier: light\n\nDeleted.\n",
  );
  await git(root, "add", ".");
  await git(root, "commit", "-m", "docs: seed tracker");
  await rm(deletedPath);
  await git(root, "add", "-u");
  await git(root, "commit", "-m", "docs: delete LFI-12");

  const single = await allocateLfiIds(root, { now: 1_000 });
  assert.deepEqual(single.ids, ["LFI-13"]);
  assert.equal(single.expiresAt, 1_000 + DEFAULT_RESERVATION_TTL_MS);

  const batch = await allocateLfiIds(root, { count: 3, now: 2_000 });
  assert.deepEqual(batch.ids, ["LFI-14", "LFI-15", "LFI-16"]);
});

test("abandoned reservations expire after TTL while materialized files remain taken", async () => {
  const root = await initGitRepo("lfi-id-ttl-");
  await writeDoc(
    root,
    ".scratch/[READY] LFI-5 — existing.md",
    "Type: task\nBlocked by: None\nTier: light\n\nExisting.\n",
  );

  const first = await allocateLfiIds(root, { count: 2, now: 10_000, ttlMs: 1_000 });
  assert.deepEqual(first.ids, ["LFI-6", "LFI-7"]);

  // Only LFI-6 is actually written; LFI-7 is abandoned.
  await writeDoc(
    root,
    ".scratch/[READY] LFI-6 — created.md",
    "Type: task\nBlocked by: None\nTier: light\n\nCreated.\n",
  );

  // Before expiry, LFI-7 is still reserved.
  const beforeExpiry = await allocateLfiIds(root, {
    now: 10_500,
    ttlMs: 1_000,
    reserve: false,
  });
  assert.deepEqual(beforeExpiry.ids, ["LFI-8"]);

  // After expiry, abandoned LFI-7 is released, while LFI-6 stays taken on disk.
  const afterExpiry = await allocateLfiIds(root, { now: 11_001, ttlMs: 1_000 });
  assert.deepEqual(afterExpiry.ids, ["LFI-7"]);
});

test("concurrent allocations and linked worktrees share one reservation ledger without duplicates", async () => {
  const root = await initGitRepo("lfi-id-concurrent-");
  await writeDoc(
    root,
    ".scratch/[READY] LFI-10 — seed.md",
    "Type: task\nBlocked by: None\nTier: light\n\nSeed.\n",
  );
  await git(root, "add", ".");
  await git(root, "commit", "-m", "docs: seed");

  const worktreePath = join(root, "..", `lfi-id-wt-${Date.now()}`);
  await git(root, "worktree", "add", "-b", "wt-branch", worktreePath);
  try {
    const results = await Promise.all([
      allocateLfiIds(root, { count: 2 }),
      allocateLfiIds(worktreePath, { count: 2 }),
      allocateLfiIds(root, { count: 1 }),
      allocateLfiIds(worktreePath, { count: 1 }),
    ]);
    const allIds = results.flatMap((result) => result.ids);
    assert.equal(new Set(allIds).size, 6);
    assert.deepEqual(
      allIds.sort((a, b) => Number(a.slice(4)) - Number(b.slice(4))),
      ["LFI-11", "LFI-12", "LFI-13", "LFI-14", "LFI-15", "LFI-16"],
    );
  } finally {
    await git(root, "worktree", "remove", "--force", worktreePath);
  }
});

test("rejects non-positive or non-integer allocation counts", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-id-invalid-"));
  await assert.rejects(allocateLfiIds(root, { count: 0 }), /positive integer/u);
  await assert.rejects(allocateLfiIds(root, { count: -3 }), /positive integer/u);
  await assert.rejects(
    allocateLfiIds(root, { count: 1.5, language: "ru" }),
    /целым положительным/u,
  );
});

test("staged check skips code-only commits and allows status renames, archiving, and research notes", async () => {
  const root = await initGitRepo("lfi-check-allow-");
  await writeDoc(
    root,
    ".scratch/demo/[SPEC] LFI-10 — demo.md",
    "Type: spec\nBlocked by: None\n\nDemo.\n",
  );
  const readyPath = await writeDoc(
    root,
    ".scratch/demo/issues/[READY] LFI-11 — work.md",
    "Type: task\nBlocked by: None\nTier: light\n\nWork.\n",
  );
  // Pre-existing legacy duplicate inside archive must never block unrelated work.
  await writeDoc(
    root,
    ".scratch/archive/a/[SPEC] LFI-255 — old-a.md",
    "Type: spec\nBlocked by: None\n\nOld A.\n",
  );
  await writeDoc(
    root,
    ".scratch/archive/b/[SPEC] LFI-255 — old-b.md",
    "Type: spec\nBlocked by: None\n\nOld B.\n",
  );
  await git(root, "add", ".");
  await git(root, "commit", "-m", "docs: initial tracker");

  // 1. Code-only staged change.
  await writeDoc(root, "src/index.ts", "export const x = 1;\n");
  await git(root, "add", "src/index.ts");
  const codeOnly = await checkTracker(root, { staged: true });
  assert.equal(codeOnly.ok, true);
  assert.equal(codeOnly.checkedFiles, 0);

  // 2. Rename [READY] -> [DONE] with heavy body change + add research note sharing LFI-11.
  await rm(readyPath);
  await writeDoc(
    root,
    ".scratch/demo/issues/[DONE] LFI-11 — work.md",
    "Type: task\nBlocked by: None\nTier: light\n\nCompletely rewritten resolution notes.\n",
  );
  await writeDoc(
    root,
    ".scratch/demo/research/LFI-11-notes.md",
    "# Supporting research for LFI-11\n",
  );
  await git(root, "add", "-A", ".scratch");
  const statusRename = await checkTracker(root, { staged: true });
  assert.equal(statusRename.ok, true, JSON.stringify(statusRename.issues));
  assert.equal(statusRename.checkedFiles, 2);

  // 3. Full check also passes even with legacy LFI-255 duplicate inside archive.
  const full = await checkTracker(root);
  assert.equal(full.ok, true, JSON.stringify(full.issues));
});

test("staged check rejects invalid filenames, active/archive/history duplicates, and bad placement", async () => {
  const root = await initGitRepo("lfi-check-reject-");
  await writeDoc(
    root,
    ".scratch/feat/[SPEC] LFI-20 — feat.md",
    "Type: spec\nBlocked by: None\n\nFeat.\n",
  );
  await writeDoc(
    root,
    ".scratch/feat/issues/[READY] LFI-21 — active.md",
    "Type: task\nBlocked by: None\nTier: standard\n\nActive.\n",
  );
  await writeDoc(
    root,
    ".scratch/archive/[DONE] LFI-15 — archived.md",
    "Type: task\nBlocked by: None\nTier: light\n\nArchived.\n",
  );
  const deletedPath = await writeDoc(
    root,
    ".scratch/[DONE] LFI-25 — deleted.md",
    "Type: task\nBlocked by: None\nTier: light\n\nDeleted.\n",
  );
  await git(root, "add", ".");
  await git(root, "commit", "-m", "docs: baseline");
  await rm(deletedPath);
  await git(root, "add", "-u");
  await git(root, "commit", "-m", "docs: delete LFI-25");

  // Stage 5 distinct violations at once.
  await writeDoc(
    root,
    ".scratch/feat/issues/01-raw-ticket.md",
    "Type: task\nBlocked by: None\nTier: light\n\nRaw.\n",
  );
  await writeDoc(
    root,
    ".scratch/[READY] LFI-21 — dup-active.md",
    "Type: task\nBlocked by: None\nTier: light\n\nDup active.\n",
  );
  await writeDoc(
    root,
    ".scratch/[READY] LFI-15 — dup-archive.md",
    "Type: task\nBlocked by: None\nTier: light\n\nDup archive.\n",
  );
  await writeDoc(
    root,
    ".scratch/[READY] LFI-25 — dup-history.md",
    "Type: task\nBlocked by: None\nTier: light\n\nDup history.\n",
  );
  await writeDoc(
    root,
    ".scratch/feat/[READY] LFI-26 — wrong-place.md",
    "Type: task\nBlocked by: None\nTier: light\n\nWrong place.\n",
  );
  await git(root, "add", ".scratch");

  const result = await checkTracker(root, { staged: true, language: "ru" });
  assert.equal(result.ok, false);
  const kinds = new Set(result.issues.map((issue) => issue.kind));
  assert.ok(kinds.has("invalid-document"), `missing invalid-document: ${JSON.stringify(result.issues)}`);
  assert.ok(kinds.has("duplicate-active"), `missing duplicate-active: ${JSON.stringify(result.issues)}`);
  assert.ok(kinds.has("duplicate-archive"), `missing duplicate-archive: ${JSON.stringify(result.issues)}`);
  assert.ok(kinds.has("duplicate-history"), `missing duplicate-history: ${JSON.stringify(result.issues)}`);
  assert.ok(kinds.has("invalid-placement"), `missing invalid-placement: ${JSON.stringify(result.issues)}`);
  assert.equal(result.nextAvailableId, "LFI-27");
});

test("check rejects broken blockers and dependency cycles", async () => {
  const root = await initGitRepo("lfi-check-graph-");
  await writeDoc(
    root,
    ".scratch/[READY] LFI-30 — a.md",
    "Type: task\nBlocked by: LFI-31\nTier: light\n\nA.\n",
  );
  await writeDoc(
    root,
    ".scratch/[READY] LFI-31 — b.md",
    "Type: task\nBlocked by: LFI-30\nTier: light\n\nB.\n",
  );
  await git(root, "add", ".scratch");

  const result = await checkTracker(root, { staged: true });
  assert.equal(result.ok, false);
  assert.ok(
    result.issues.some((issue) => issue.kind === "graph-error"),
    JSON.stringify(result.issues),
  );
});

test("staged check catches staged deletion of a blocker and ignores unstaged files after git rm --cached", async () => {
  const root = await initGitRepo("lfi-check-staged-index-");
  const blockerPath = await writeDoc(
    root,
    ".scratch/[READY] LFI-40 — blocker.md",
    "Type: task\nBlocked by: None\nTier: light\n\nBlocker.\n",
  );
  await writeDoc(
    root,
    ".scratch/[BLOCKED] LFI-41 — dependent.md",
    "Type: task\nBlocked by: LFI-40\nTier: light\n\nDependent.\n",
  );
  await git(root, "add", ".");
  await git(root, "commit", "-m", "docs: seed");

  // 1. Stage deletion of LFI-40 while LFI-41 still depends on it -> must fail.
  await git(root, "rm", "--cached", ".scratch/[READY] LFI-40 — blocker.md");
  const brokenBlocker = await checkTracker(root, { staged: true });
  assert.equal(brokenBlocker.ok, false);
  assert.ok(
    brokenBlocker.issues.some((issue) => issue.kind === "graph-error"),
    JSON.stringify(brokenBlocker.issues),
  );

  // 2. Replace LFI-40 cleanly in index while leaving the old file unstaged on disk -> must pass.
  await writeDoc(
    root,
    ".scratch/[DONE] LFI-40 — blocker.md",
    "Type: task\nBlocked by: None\nTier: light\n\nBlocker done.\n",
  );
  await git(root, "add", ".scratch/[DONE] LFI-40 — blocker.md");
  // Old blockerPath still exists on disk unstaged, but index only has [DONE] LFI-40.
  assert.ok(blockerPath.endsWith("[READY] LFI-40 — blocker.md"));
  const cleanIndex = await checkTracker(root, { staged: true });
  assert.equal(cleanIndex.ok, true, JSON.stringify(cleanIndex.issues));
});

test("localStatusLines rejects active tracker document colliding with archive", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-status-archive-dup-"));
  await writeDoc(
    root,
    ".scratch/archive/[DONE] LFI-8 — old.md",
    "Type: task\nBlocked by: None\nTier: light\n\nOld.\n",
  );
  await writeDoc(
    root,
    ".scratch/[READY] LFI-8 — duplicate.md",
    "Type: task\nBlocked by: None\nTier: light\n\nDup.\n",
  );

  await assert.rejects(
    localStatusLines(root, { language: "ru" }),
    /LFI-8.*архив/u,
  );
});

test("tracker contract instructs agents to allocate IDs with lfi id next and validate with lfi check", async () => {
  for (const language of ["en", "ru"] as const) {
    const root = await mkdtemp(join(tmpdir(), `lfi-contract-${language}-`));
    await configureTrackerContract(root, language);
    const guide = await readFile(
      join(root, "docs", "agents", "issue-tracker.md"),
      "utf8",
    );
    assert.match(guide, /lfi id next/u);
    assert.match(guide, /lfi check/u);
  }
});
