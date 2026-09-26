import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_CONFIG, serializeEnvConfig } from "../src/config.js";
import { serializeTrackerDocument } from "../src/local-tracker.js";
import { runCommand } from "../src/process.js";
import { runLfi } from "../src/runner.js";
import {
  codexCompletionEvent,
  completeReviewWithNoFindings,
} from "./helpers/agent-events.js";
import { useFixtureSkillRoot } from "./support.js";

useFixtureSkillRoot();

const initializeRepository = async (
  taskIds: readonly number[],
  maxStages = 3,
): Promise<{ root: string; tools: string }> => {
  const root = await mkdtemp(join(tmpdir(), "lfi-staged-run-"));
  const lfiRoot = join(root, ".lfi");
  const tasksRoot = join(root, ".scratch");
  const tools = join(root, "tools");
  await mkdir(tasksRoot, { recursive: true });
  await mkdir(lfiRoot, { recursive: true });
  await mkdir(tools);
  await writeFile(join(root, ".gitignore"), ".lfi/*\n");
  await writeFile(
    join(lfiRoot, "config.env"),
    serializeEnvConfig({
      ...DEFAULT_CONFIG,
      ISOLATION_PROVIDER: "none",
      MAX_PARALLEL: 3,
      MAX_STAGES: maxStages,
      VALIDATE_COMMAND: "true",
    }),
  );
  await writeFile(join(lfiRoot, "task-prompt.md"), "Implement the task.\n");
  for (const number of taskIds) {
    const id = `LFI-${number}`;
    const path = join(tasksRoot, `[READY] ${id} — staged-task.md`);
    await writeFile(
      path,
      serializeTrackerDocument({
        id,
        number,
        type: "task",
        title: `Staged task ${number}`,
        status: "ready",
        executionTier: "standard",
        blockedBy: [],
        body: `Implement ${id}.\n`,
        path,
      }),
    );
  }
  await writeFile(
    join(tools, "codex"),
    `#!/bin/sh
${completeReviewWithNoFindings(codexCompletionEvent("completed", "reviewed"))}
printf 'implemented\\n' > "implemented-$(basename "$PWD").txt"
git add --all
git commit -m 'agent: implement staged task'
${codexCompletionEvent("completed", "implemented")}
`,
  );
  await chmod(join(tools, "codex"), 0o755);
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.name", "LFI Test"],
    ["config", "user.email", "lfi@example.test"],
    ["add", "."],
    ["commit", "-m", "test: initialize staged repository"],
  ]) {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
  }
  const remote = await mkdtemp(join(tmpdir(), "lfi-staged-run-origin-"));
  const initialized = await runCommand("git", ["init", "--bare", remote]);
  assert.equal(initialized.exitCode, 0, initialized.stderr);
  for (const args of [
    ["remote", "add", "origin", remote],
    ["push", "-u", "origin", "main"],
  ]) {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
  }
  return { root, tools };
};

test("run delivers an earlier stage before starting the next one", async () => {
  const fixture = await initializeRepository([1, 2, 3]);
  const originalPath = process.env.PATH;
  process.env.PATH = `${fixture.tools}:${originalPath ?? ""}`;
  try {
    assert.equal(
      await runLfi(fixture.root, "en", [["LFI-1"], ["LFI-2", "LFI-3"]]),
      0,
    );
  } finally {
    process.env.PATH = originalPath;
  }
  const runLog = await readFile(
    join(fixture.root, ".lfi", "logs", "run.log"),
    "utf8",
  );
  assert.deepEqual(
    [...runLog.matchAll(/Runnable: (.+)/gu)].map((match) => match[1]),
    ["LFI-1", "LFI-2, LFI-3"],
  );
  // Waiting for an earlier stage of the same run is the plan, not an error.
  assert.doesNotMatch(runLog, /is blocked by/u);
});

test("a stage the run never reached leaves it unresolved", async () => {
  const fixture = await initializeRepository([1, 2], 1);
  const originalPath = process.env.PATH;
  process.env.PATH = `${fixture.tools}:${originalPath ?? ""}`;
  try {
    assert.equal(await runLfi(fixture.root, "en", [["LFI-1"], ["LFI-2"]]), 1);
  } finally {
    process.env.PATH = originalPath;
  }
  const runLog = await readFile(
    join(fixture.root, ".lfi", "logs", "run.log"),
    "utf8",
  );
  assert.match(runLog, /LFI-2.*not started/u);
});
