import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_CONFIG } from "../src/config.js";
import { integrateAttempts } from "../src/integration.js";
import { runCommand } from "../src/process.js";
import { codexCompletionEvent } from "./helpers/agent-events.js";
import { useFixtureSkillRoot } from "./support.js";

// Prompt rendering inlines skill bodies, so stock templates need a skill root
// that does not depend on what this machine has installed.
useFixtureSkillRoot();

const NOTES = "alpha\nbravo\ncharlie\ndelta\necho\nfoxtrot\nomega\n";
const NOTES_DELIVERED = NOTES.replace("alpha", "alpha worker");

/**
 * A repository whose fast-forward delivery is about to be obstructed: the
 * worker branch adds `worker.txt` and edits the first line of `notes.txt`,
 * and each test plants a local file or edit on one of those paths before
 * delivery.
 */
const obstructedRepository = async (prefix: string) => {
  const root = await mkdtemp(join(tmpdir(), `lfi-${prefix}-`));
  const worktreesRoot = join(root, ".lfi", "worktrees");
  const logs = join(root, ".lfi", "logs");
  await mkdir(worktreesRoot, { recursive: true });
  await mkdir(logs, { recursive: true });
  const git = async (...args: string[]) => {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
  };
  await git("init", "-b", "main");
  await git("config", "user.name", "LFI Test");
  await git("config", "user.email", "lfi@example.test");
  await writeFile(join(root, ".gitignore"), ".lfi/*\n");
  await writeFile(join(root, "notes.txt"), NOTES);
  await git("add", ".");
  await git("commit", "-m", "test: initialize repository");
  const remote = await mkdtemp(join(tmpdir(), `lfi-${prefix}-origin-`));
  const initialized = await runCommand("git", ["init", "--bare", remote]);
  assert.equal(initialized.exitCode, 0, initialized.stderr);
  await git("remote", "add", "origin", remote);
  await git("push", "-u", "origin", "main");
  await git("switch", "-c", "lfi/lfi-1");
  await writeFile(join(root, "worker.txt"), "worker\n");
  await writeFile(join(root, "notes.txt"), NOTES_DELIVERED);
  await git("add", "worker.txt", "notes.txt");
  await git("commit", "-m", "feat: worker result");
  await git("switch", "main");
  return { root, worktreesRoot, logs, git };
};

const recordCompletion = async (integrationPath: string) => {
  await mkdir(join(integrationPath, ".scratch"), { recursive: true });
  await writeFile(
    join(integrationPath, ".scratch", "[DONE] LFI-1 — task.md"),
    "Type: task\nBlocked by: None\nTier: light\n\nDone.\n",
  );
  const added = await runCommand("git", ["add", ".scratch"], {
    cwd: integrationPath,
  });
  assert.equal(added.exitCode, 0, added.stderr);
  const committed = await runCommand(
    "git",
    ["commit", "-m", "chore(lfi): complete LFI-1"],
    { cwd: integrationPath },
  );
  assert.equal(committed.exitCode, 0, committed.stderr);
};

const runIntegration = (
  fixture: Awaited<ReturnType<typeof obstructedRepository>>,
  options: {
    runId: string;
    language: "en" | "ru";
    beforeHostUpdate: () => Promise<void>;
  },
) =>
  integrateAttempts({
    cwd: fixture.root,
    worktreesRoot: fixture.worktreesRoot,
    baseRef: "main",
    baseBranch: "main",
    runId: options.runId,
    log: {
      directory: fixture.logs,
      startedAt: new Date().toISOString(),
      iteration: 1,
    },
    attempts: [
      {
        task: {
          id: "LFI-1",
          number: 1,
          title: "Deliver worker result",
          sourcePath: join(fixture.root, "task.md"),
          body: "Deliver the result.",
        },
        accepted: true,
        summary: "implemented",
        worktreePath: fixture.root,
        branch: "lfi/lfi-1",
      },
    ],
    config: {
      ...DEFAULT_CONFIG,
      ISOLATION_PROVIDER: "none",
      VALIDATION_RETRY_COUNT: 0,
      VALIDATION_REPAIR_ATTEMPTS: 0,
      VALIDATE_COMMAND: "true",
    },
    gitDirectory: join(fixture.root, ".git"),
    language: options.language,
    beforeDelivery: recordCompletion,
    beforeHostUpdate: options.beforeHostUpdate,
  });

const stashCount = async (root: string): Promise<number> => {
  const list = await runCommand("git", ["stash", "list"], { cwd: root });
  return list.stdout.split("\n").filter(Boolean).length;
};

test("an untracked byte-identical copy on a delivered path is cleared and the work delivered", async () => {
  const fixture = await obstructedRepository("obstruction-identical");

  const result = await runIntegration(fixture, {
    runId: "obstruction-identical",
    language: "en",
    // The very bytes the integration branch delivers, left behind untracked —
    // the trace of a worker that touched the host tree before failing.
    beforeHostUpdate: async () => {
      await writeFile(join(fixture.root, "worker.txt"), "worker\n");
    },
  });

  assert.equal(result.delivered, true);
  assert.equal(result.preserveIntegration, false);
  assert.equal(result.deliveryNote, undefined);
  const delivered = await runCommand("git", ["log", "--format=%s", "main"], {
    cwd: fixture.root,
  });
  assert.match(delivered.stdout, /chore\(lfi\): complete LFI-1/u);
  assert.equal(
    await readFile(join(fixture.root, "worker.txt"), "utf8"),
    "worker\n",
  );
  assert.equal(await stashCount(fixture.root), 0);
});

test("an untracked file with different content is kept in the stash and the work delivered", async () => {
  const fixture = await obstructedRepository("obstruction-differing");

  const result = await runIntegration(fixture, {
    runId: "obstruction-differing",
    language: "ru",
    beforeHostUpdate: async () => {
      await writeFile(join(fixture.root, "worker.txt"), "local\n");
    },
  });

  assert.equal(result.delivered, true);
  // The delivered content stands; the differing local version waits in the
  // stash instead of blocking the whole delivery.
  assert.equal(
    await readFile(join(fixture.root, "worker.txt"), "utf8"),
    "worker\n",
  );
  assert.match(result.deliveryNote ?? "", /сохранены в git stash/u);
  assert.match(result.deliveryNote ?? "", /worker\.txt/u);
  assert.equal(await stashCount(fixture.root), 1);
  const shown = await runCommand(
    "git",
    ["show", "stash@{0}^3:worker.txt"],
    { cwd: fixture.root },
  );
  assert.equal(shown.stdout, "local\n");
});

test("local edits away from the delivered lines are reapplied on top of the delivery", async () => {
  const fixture = await obstructedRepository("obstruction-reapply");

  const result = await runIntegration(fixture, {
    runId: "obstruction-reapply",
    language: "ru",
    // The worker edits the first line of notes.txt; the operator's draft edits
    // the last one, so the reapply merges cleanly.
    beforeHostUpdate: async () => {
      await writeFile(
        join(fixture.root, "notes.txt"),
        NOTES.replace("omega", "omega local"),
      );
    },
  });

  assert.equal(result.delivered, true);
  assert.match(result.deliveryNote ?? "", /наложены обратно/u);
  const notes = await readFile(join(fixture.root, "notes.txt"), "utf8");
  assert.match(notes, /alpha worker/u);
  assert.match(notes, /omega local/u);
  // The reapplied edit is uncommitted local work again, and the stash entry
  // was consumed by the clean pop.
  const status = await runCommand(
    "git",
    ["status", "--porcelain", "--", "notes.txt"],
    { cwd: fixture.root },
  );
  assert.match(status.stdout, /^ M notes\.txt/u);
  assert.equal(await stashCount(fixture.root), 0);
});

test("a conflicting reapply is resolved in place by the merge agent without a commit", async () => {
  const fixture = await obstructedRepository("obstruction-agent");
  const tools = join(fixture.root, ".lfi", "tools");
  await mkdir(tools, { recursive: true });
  const merged = NOTES.replace("alpha", "alpha merged");
  await writeFile(
    join(tools, "codex"),
    `#!/bin/sh
printf '%b' '${merged.replace(/\n/g, "\\n")}' > notes.txt
${codexCompletionEvent("completed", "resolved delivery conflict")}
`,
  );
  await chmod(join(tools, "codex"), 0o755);

  const originalPath = process.env.PATH;
  process.env.PATH = `${tools}:${originalPath ?? ""}`;
  let result;
  try {
    result = await runIntegration(fixture, {
      runId: "obstruction-agent",
      language: "ru",
      // Both sides edit the first line of notes.txt: the reapply conflicts.
      beforeHostUpdate: async () => {
        await writeFile(
          join(fixture.root, "notes.txt"),
          NOTES.replace("alpha", "alpha local"),
        );
      },
    });
  } finally {
    process.env.PATH = originalPath;
  }

  assert.equal(result.delivered, true);
  assert.match(result.deliveryNote ?? "", /агент слияния разрешил конфликт/u);
  assert.equal(
    await readFile(join(fixture.root, "notes.txt"), "utf8"),
    merged,
  );
  // The host branch is exactly the delivered revision; the resolution is
  // uncommitted local work, and the original draft is still in the stash.
  const head = await runCommand("git", ["log", "-1", "--format=%s"], {
    cwd: fixture.root,
  });
  assert.equal(head.stdout.trim(), "chore(lfi): complete LFI-1");
  const status = await runCommand(
    "git",
    ["status", "--porcelain", "--", "notes.txt"],
    { cwd: fixture.root },
  );
  assert.match(status.stdout, /^ M notes\.txt/u);
  assert.equal(await stashCount(fixture.root), 1);
});
