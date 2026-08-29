import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_CONFIG } from "../src/config.js";
import { integrateAttempts } from "../src/integration.js";
import { runCommand } from "../src/process.js";
import { useFixtureSkillRoot } from "./support.js";

// Prompt rendering inlines skill bodies, so stock templates need a skill root
// that does not depend on what this machine has installed.
useFixtureSkillRoot();

/**
 * A repository whose fast-forward delivery is about to be obstructed: the
 * worker branch adds `worker.txt`, and each test plants a local file at that
 * path on the host before delivery.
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
  await writeFile(join(root, "base.txt"), "base\n");
  await git("add", ".");
  await git("commit", "-m", "test: initialize repository");
  const remote = await mkdtemp(join(tmpdir(), `lfi-${prefix}-origin-`));
  const initialized = await runCommand("git", ["init", "--bare", remote]);
  assert.equal(initialized.exitCode, 0, initialized.stderr);
  await git("remote", "add", "origin", remote);
  await git("push", "-u", "origin", "main");
  await git("switch", "-c", "lfi/lfi-1");
  await writeFile(join(root, "worker.txt"), "worker\n");
  await git("add", "worker.txt");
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
  const delivered = await runCommand("git", ["log", "--format=%s", "main"], {
    cwd: fixture.root,
  });
  assert.match(delivered.stdout, /chore\(lfi\): complete LFI-1/u);
  assert.equal(
    await readFile(join(fixture.root, "worker.txt"), "utf8"),
    "worker\n",
  );
  const clean = await runCommand(
    "git",
    ["status", "--porcelain", "--", "worker.txt"],
    { cwd: fixture.root },
  );
  assert.equal(clean.stdout.trim(), "");
});

test("an untracked file with different content blocks delivery and is named in the failure", async () => {
  const fixture = await obstructedRepository("obstruction-differing");

  await assert.rejects(
    runIntegration(fixture, {
      runId: "obstruction-differing",
      language: "ru",
      beforeHostUpdate: async () => {
        await writeFile(join(fixture.root, "worker.txt"), "local\n");
      },
    }),
    (error: Error) => {
      assert.match(
        error.message,
        /локальные изменения или неотслеживаемые файлы: worker\.txt/u,
      );
      assert.doesNotMatch(error.message, /расходящиеся локальные коммиты/u);
      return true;
    },
  );

  // The differing local file is untouched, and nothing reached main.
  assert.equal(
    await readFile(join(fixture.root, "worker.txt"), "utf8"),
    "local\n",
  );
  const hostHead = await runCommand("git", ["log", "-1", "--format=%s"], {
    cwd: fixture.root,
  });
  assert.equal(hostHead.stdout.trim(), "test: initialize repository");
  // The preserved integration worktree still exists for the manual retry.
  const preserved = await runCommand(
    "git",
    ["branch", "--list", "lfi/integration-*"],
    { cwd: fixture.root },
  );
  assert.notEqual(preserved.stdout.trim(), "");
  await access(fixture.worktreesRoot);
});
