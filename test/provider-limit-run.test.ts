import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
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

// End to end over the whole run: an exhausted provider allowance travels from
// the agent's own output through the attempt to the run's stop policy, and the
// work the same stage already earned is still delivered on the way out.

useFixtureSkillRoot();

const limitMessage = "You've hit your usage limit. Resets 3:40pm (Europe/Moscow)";

/**
 * Two ready tasks running in one stage, with a fake `codex` that implements
 * LFI-1 normally and refuses LFI-2 with its provider's usage-limit error.
 */
const initializeLimitRepository = async (
  options: { taskCount?: number; maxParallel?: number; limitTask?: string } = {},
): Promise<{
  root: string;
  tools: string;
  calls: string;
}> => {
  const taskCount = options.taskCount ?? 2;
  const maxParallel = options.maxParallel ?? 2;
  const limitTask = options.limitTask ?? "LFI-2";
  const root = await mkdtemp(join(tmpdir(), "lfi-provider-limit-run-"));
  const lfiRoot = join(root, ".lfi");
  const tasksRoot = join(root, ".scratch");
  const tools = join(root, "tools");
  const calls = join(root, "codex-calls");
  await mkdir(tasksRoot, { recursive: true });
  await mkdir(lfiRoot, { recursive: true });
  await mkdir(tools);
  await writeFile(join(root, ".gitignore"), ".lfi/*\n");
  await writeFile(
    join(lfiRoot, "config.env"),
    serializeEnvConfig({
      ...DEFAULT_CONFIG,
      ISOLATION_PROVIDER: "none",
      MAX_PARALLEL: maxParallel,
      // More than one stage is allowed on purpose: the run must stop on the
      // limit rather than because it ran out of stages.
      MAX_STAGES: 3,
      VALIDATE_COMMAND: "true",
    }),
  );
  await writeFile(join(lfiRoot, "task-prompt.md"), "Implement {{TASK_ID}}.\n");
  for (let number = 1; number <= taskCount; number++) {
    const id = `LFI-${number}`;
    const path = join(tasksRoot, `[READY] ${id} — limit-task.md`);
    await writeFile(
      path,
      serializeTrackerDocument({
        id,
        number,
        type: "task",
        title: `Limit task ${number}`,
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
task=unknown
for candidate in ${Array.from({ length: taskCount }, (_item, index) => `LFI-${index + 1}`).join(" ")}; do
  if printf '%s\\n' "$prompt" | grep -q "$candidate"; then task=$candidate; fi
done
printf '%s\\n' "$task" >> "${calls}"
if [ "$task" = "${limitTask}" ]; then
  echo "${limitMessage}" >&2
  exit 1
fi
printf 'implemented\\n' > implemented.txt
${codexCompletionEvent("completed", "implemented the task")}
`,
  );
  await chmod(join(tools, "codex"), 0o755);
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.name", "LFI Test"],
    ["config", "user.email", "lfi@example.test"],
    ["add", "."],
    ["commit", "-m", "test: initialize provider limit repository"],
  ]) {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
  }
  const remote = await mkdtemp(join(tmpdir(), "lfi-provider-limit-origin-"));
  const initialized = await runCommand("git", ["init", "--bare", remote]);
  assert.equal(initialized.exitCode, 0, initialized.stderr);
  for (const args of [
    ["remote", "add", "origin", remote],
    ["push", "-u", "origin", "main"],
  ]) {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
  }
  return { root, tools, calls };
};

test("a provider limit stops the run after delivering what the stage accepted", async () => {
  const fixture = await initializeLimitRepository();
  const originalPath = process.env.PATH;
  process.env.PATH = `${fixture.tools}:${originalPath ?? ""}`;
  try {
    await runLfi(fixture.root, "en");
  } finally {
    process.env.PATH = originalPath;
  }

  const summary = JSON.parse(
    await readFile(join(fixture.root, ".lfi", "state", "last-run.json"), "utf8"),
  ) as {
    completed: string[];
    providerLimitReached?: { taskId: string; resetHint?: string };
  };

  // The limit is recorded with the provider's own reset text, and the task
  // that hit it is named.
  assert.deepEqual(summary.providerLimitReached, {
    taskId: "LFI-2",
    resetHint: "3:40pm (Europe/Moscow)",
  });
  // The work the stage earned before the limit is still delivered.
  assert.deepEqual(summary.completed, ["LFI-1"]);

  const runLog = await readFile(
    join(fixture.root, ".lfi", "logs", "run.log"),
    "utf8",
  );
  assert.match(runLog, /Provider usage limit reached; the run is stopping/u);
  assert.match(runLog, /It resets 3:40pm \(Europe\/Moscow\)\./u);

  // No further stage was started: each task was attempted exactly once, and
  // LFI-1's document is the only one marked done.
  const attemptedTasks = (await readFile(fixture.calls, "utf8"))
    .split("\n")
    .filter(Boolean)
    .filter((task) => task === "LFI-2");
  assert.deepEqual(attemptedTasks, ["LFI-2"]);
  const documents = await readdir(join(fixture.root, ".scratch"));
  assert.ok(
    documents.some((name) => name.startsWith("[DONE] LFI-1")),
    `LFI-1 was not marked done: ${documents.join(", ")}`,
  );
  assert.ok(
    documents.some((name) => name.startsWith("[READY] LFI-2")),
    `LFI-2 should still be ready: ${documents.join(", ")}`,
  );
});

test("a provider limit stops the rest of the same stage from ever starting", async () => {
  // One worker at a time and three ready tasks: the first attempt hits the
  // limit, so the two behind it in the very same batch must never be started.
  const fixture = await initializeLimitRepository({
    taskCount: 3,
    maxParallel: 1,
    limitTask: "LFI-1",
  });
  const originalPath = process.env.PATH;
  process.env.PATH = `${fixture.tools}:${originalPath ?? ""}`;
  try {
    await runLfi(fixture.root, "en");
  } finally {
    process.env.PATH = originalPath;
  }

  const attempted = (await readFile(fixture.calls, "utf8"))
    .split("\n")
    .filter(Boolean);
  assert.deepEqual(attempted, ["LFI-1"]);

  const summary = JSON.parse(
    await readFile(join(fixture.root, ".lfi", "state", "last-run.json"), "utf8"),
  ) as {
    completed: string[];
    providerLimitReached?: { taskId: string; resetHint?: string };
  };
  assert.deepEqual(summary.providerLimitReached, {
    taskId: "LFI-1",
    resetHint: "3:40pm (Europe/Moscow)",
  });
  assert.deepEqual(summary.completed, []);

  const documents = await readdir(join(fixture.root, ".scratch"));
  for (const id of ["LFI-1", "LFI-2", "LFI-3"]) {
    assert.ok(
      documents.some((name) => name.startsWith(`[READY] ${id}`)),
      `${id} should still be ready: ${documents.join(", ")}`,
    );
  }
});
