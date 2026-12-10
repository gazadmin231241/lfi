import assert from "node:assert/strict";
import { access, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createIntegrationWorktree,
  gitCommonDirectory,
} from "../src/git.js";
import { runCommand } from "../src/process.js";

/**
 * Merges commit in the integration worktree and validation runs there, so it
 * needs the same `WORKTREE_SETUP_COMMAND` preparation as a task worktree.
 * Without it, pre-commit hooks and project commands meet a worktree whose
 * dependencies were never installed.
 */

const initRepo = async (root: string) => {
  const git = async (...args: string[]) => {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
  };
  await git("init", "-b", "main");
  await git("config", "user.name", "LFI Test");
  await git("config", "user.email", "lfi@example.test");
  await writeFile(join(root, "README.md"), "base\n");
  await git("add", ".");
  await git("commit", "-m", "test: initialize repository");
};

test("integration worktree runs the configured setup command", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-integration-setup-"));
  try {
    await initRepo(root);
    const worktreesRoot = join(root, ".lfi", "worktrees");
    const marker = join(root, "setup-calls");
    const integration = await createIntegrationWorktree({
      repoRoot: root,
      worktreesRoot,
      baseRef: "main",
      runId: "run-1",
      setupCommand: `pwd >> "${marker}"`,
      gitDirectory: await gitCommonDirectory(root),
      isolationProvider: "none",
    });
    assert.equal(
      (await readFile(marker, "utf8")).trim(),
      // The shell reports the directory it resolved, and on macOS a temporary
      // directory reaches it through the /private firmlink.
      await realpath(integration.path),
      "setup must run inside the integration worktree",
    );
    await access(`${integration.path}.setup-complete`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("integration worktree without a setup command is created as before", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-integration-nosetup-"));
  try {
    await initRepo(root);
    const integration = await createIntegrationWorktree({
      repoRoot: root,
      worktreesRoot: join(root, ".lfi", "worktrees"),
      baseRef: "main",
      runId: "run-1",
      setupCommand: "",
      gitDirectory: await gitCommonDirectory(root),
      isolationProvider: "none",
    });
    await access(join(integration.path, "README.md"));
    await assert.rejects(access(`${integration.path}.setup-complete`));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("integration worktree creation fails loudly when setup fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-integration-setupfail-"));
  try {
    await initRepo(root);
    await assert.rejects(
      createIntegrationWorktree({
        repoRoot: root,
        worktreesRoot: join(root, ".lfi", "worktrees"),
        baseRef: "main",
        runId: "run-1",
        setupCommand: "echo boom >&2; exit 3",
        gitDirectory: await gitCommonDirectory(root),
        isolationProvider: "none",
      }),
      /Worktree setup failed/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
