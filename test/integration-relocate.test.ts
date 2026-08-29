import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_CONFIG } from "../src/config.js";
import { integrateAttempts } from "../src/integration.js";
import { runCommand } from "../src/process.js";
import { createRunMetrics, type RunMetrics } from "../src/run-metrics.js";
import { codexCompletionEvent } from "./helpers/agent-events.js";
import { useFixtureSkillRoot } from "./support.js";

// Prompt rendering inlines skill bodies, so stock templates need a skill root
// that does not depend on what this machine has installed.
useFixtureSkillRoot();

/**
 * A repository whose local base branch is about to move while a run is in
 * flight: one worker branch carries the validated result, and the validation
 * command records every invocation so tests can tell a re-check apart from the
 * original run.
 */
const relocationRepository = async (prefix: string) => {
  const root = await mkdtemp(join(tmpdir(), `lfi-${prefix}-`));
  const worktreesRoot = join(root, ".lfi", "worktrees");
  const logs = join(root, ".lfi", "logs");
  const validationRuns = join(root, ".lfi", "validation-runs");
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
  await writeFile(join(root, "base.txt"), "worker base\n");
  await git("add", "worker.txt", "base.txt");
  await git("commit", "-m", "feat: worker result");
  await git("switch", "main");
  return { root, worktreesRoot, logs, remote, validationRuns, git };
};

const countValidationRuns = async (path: string): Promise<number> => {
  const recorded = await readFile(path, "utf8").catch(() => "");
  return recorded.split("\n").filter(Boolean).length;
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
  fixture: Awaited<ReturnType<typeof relocationRepository>>,
  options: {
    runId: string;
    validateCommand: string;
    language: "en" | "ru";
    beforeHostUpdate?: () => Promise<void>;
    metrics?: RunMetrics;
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
      VALIDATE_COMMAND: options.validateCommand,
    },
    gitDirectory: join(fixture.root, ".git"),
    language: options.language,
    beforeDelivery: recordCompletion,
    ...(options.metrics ? { metrics: options.metrics } : {}),
    ...(options.beforeHostUpdate
      ? { beforeHostUpdate: options.beforeHostUpdate }
      : {}),
  });

test("a base branch that moved ahead is relocated onto, re-validated and delivered", async () => {
  const fixture = await relocationRepository("relocate-delivered");

  const result = await runIntegration(fixture, {
    runId: "relocate-delivered",
    language: "en",
    validateCommand: `printf 'run\\n' >> ${fixture.validationRuns}`,
    beforeHostUpdate: async () => {
      await writeFile(join(fixture.root, "host.txt"), "host\n");
      await fixture.git("add", "host.txt");
      await fixture.git("commit", "-m", "test: advance host branch");
    },
  });

  assert.equal(result.delivered, true);
  assert.equal(result.preserveIntegration, false);
  // The re-check runs exactly once on top of the new base.
  assert.equal(await countValidationRuns(fixture.validationRuns), 2);
  const delivered = await runCommand(
    "git",
    ["log", "--format=%s", "main"],
    { cwd: fixture.root },
  );
  assert.match(delivered.stdout, /chore\(lfi\): complete LFI-1/u);
  assert.match(delivered.stdout, /test: advance host branch/u);
  assert.equal(
    await readFile(join(fixture.root, "worker.txt"), "utf8"),
    "worker\n",
  );
  assert.equal(
    await readFile(join(fixture.root, "host.txt"), "utf8"),
    "host\n",
  );
});

test("a red re-check after relocation preserves the validated branch untouched", async () => {
  const fixture = await relocationRepository("relocate-red");

  await assert.rejects(
    runIntegration(fixture, {
      runId: "relocate-red",
      language: "ru",
      // Green for the original validation, red for the re-check after relocation.
      validateCommand:
        `printf 'run\\n' >> ${fixture.validationRuns}; test "$(wc -l < ${fixture.validationRuns})" -lt 2`,
      beforeHostUpdate: async () => {
        await writeFile(join(fixture.root, "host.txt"), "host\n");
        await fixture.git("add", "host.txt");
        await fixture.git("commit", "-m", "test: advance host branch");
      },
    }),
    (error: Error) => {
      assert.match(error.message, /работа не доставлена/u);
      assert.match(
        error.message,
        /перенесён на обновлённую базу[\s\S]*повторная проверка не прошла/u,
      );
      return true;
    },
  );

  assert.equal(await countValidationRuns(fixture.validationRuns), 2);
  const hostHead = await runCommand("git", ["log", "-1", "--format=%s"], {
    cwd: fixture.root,
  });
  assert.equal(hostHead.stdout.trim(), "test: advance host branch");
  // The preserved branch still holds exactly the validated work, with no
  // relocation merge commit on top of it.
  const preserved = await runCommand(
    "git",
    ["log", "-1", "--format=%s", "lfi/integration-relocate-red-1"],
    { cwd: fixture.root },
  );
  assert.equal(preserved.stdout.trim(), "chore(lfi): complete LFI-1");
});

test("a fast-forward blocked by the host worktree is delivered without relocation", async () => {
  const fixture = await relocationRepository("relocate-dirty");

  const result = await runIntegration(fixture, {
    runId: "relocate-dirty",
    language: "en",
    validateCommand: `printf 'run\\n' >> ${fixture.validationRuns}`,
    beforeHostUpdate: async () => {
      // The base did not move; a differing untracked file obstructs the
      // fast-forward and is set aside into the stash, not relocated over.
      await writeFile(join(fixture.root, "worker.txt"), "local edit\n");
    },
  });

  assert.equal(result.delivered, true);
  assert.match(result.deliveryNote ?? "", /kept in git stash/u);
  // No re-check: the original validation is the only run — nothing relocated.
  assert.equal(await countValidationRuns(fixture.validationRuns), 1);
  assert.equal(
    await readFile(join(fixture.root, "worker.txt"), "utf8"),
    "worker\n",
  );
});

test("a conflicting relocation is resolved by the integration merge agent", async () => {
  const fixture = await relocationRepository("relocate-conflict");
  const tools = join(fixture.root, ".lfi", "tools");
  await mkdir(tools, { recursive: true });
  await writeFile(
    join(tools, "codex"),
    `#!/bin/sh
printf 'resolved base\n' > base.txt
git add base.txt
${codexCompletionEvent("completed", "resolved relocation")}
`,
  );
  await chmod(join(tools, "codex"), 0o755);

  const metrics = createRunMetrics("relocate-conflict");
  const originalPath = process.env.PATH;
  process.env.PATH = `${tools}:${originalPath ?? ""}`;
  let result;
  try {
    result = await runIntegration(fixture, {
      runId: "relocate-conflict",
      language: "en",
      metrics,
      validateCommand: `printf 'run\\n' >> ${fixture.validationRuns}`,
      beforeHostUpdate: async () => {
        // The base moved ahead and touched the same file as the worker branch.
        await writeFile(join(fixture.root, "base.txt"), "host base\n");
        await fixture.git("commit", "-am", "test: advance host branch");
      },
    });
  } finally {
    process.env.PATH = originalPath;
  }

  assert.equal(result.delivered, true);
  assert.equal(await countValidationRuns(fixture.validationRuns), 2);
  assert.equal(
    await readFile(join(fixture.root, "base.txt"), "utf8"),
    "resolved base\n",
  );
  const delivered = await runCommand("git", ["log", "--format=%s", "main"], {
    cwd: fixture.root,
  });
  assert.match(delivered.stdout, /chore\(lfi\): complete LFI-1/u);

  // Relocation spends a real model call resolving conflicts, so the run's
  // usage must show it rather than reporting a cheaper run than happened.
  const report = metrics.report();
  const relocation = report.measurements.find(
    (measurement) =>
      measurement.taskId === "integration" &&
      measurement.stage === "integration",
  );
  assert.ok(relocation, "the relocation call is booked as a run measurement");
  assert.equal(relocation.outcome, "completed");
  assert.ok(
    report.byStage.some((stage) => stage.stage === "integration"),
    "the relocation call reaches the run's per-stage totals",
  );
  assert.ok(report.totals.calls >= 1);
});
