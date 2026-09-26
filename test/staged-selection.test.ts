import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadLocalTracker, runnableLocalTasks } from "../src/local-tracker.js";
import { TRACKER_ISSUES_DIRECTORY } from "../src/tracker-layout.js";

const feature = async (
  scratch: string,
  slug: string,
  spec: number,
  tasks: readonly { number: number; status: string; blockedBy?: number }[],
): Promise<void> => {
  const issues = join(scratch, slug, TRACKER_ISSUES_DIRECTORY);
  await mkdir(issues, { recursive: true });
  await writeFile(
    join(scratch, slug, `[SPEC] LFI-${spec} — ${slug}.md`),
    "Type: spec\nBlocked by: None\n\nSpecification.\n",
  );
  for (const task of tasks) {
    await writeFile(
      join(issues, `[${task.status}] LFI-${task.number} — ${slug}-${task.number}.md`),
      `Type: task\nBlocked by: ${task.blockedBy === undefined ? "None" : `LFI-${task.blockedBy}`}\nTier: standard\n\nWork.\n`,
    );
  }
};

const trackerWithFeatures = async (
  firstFeatureDone = false,
): Promise<string> => {
  const scratch = join(await mkdtemp(join(tmpdir(), "lfi-staged-")), ".scratch");
  await feature(scratch, "free-addons", 616, [
    { number: 617, status: firstFeatureDone ? "DONE" : "READY" },
    { number: 618, status: firstFeatureDone ? "DONE" : "BLOCKED", blockedBy: 617 },
  ]);
  await feature(scratch, "referral", 607, [
    { number: 608, status: "READY" },
    { number: 609, status: "BLOCKED", blockedBy: 608 },
  ]);
  await feature(scratch, "tournament", 610, [{ number: 611, status: "READY" }]);
  return scratch;
};

test("a later stage waits until every task of the earlier stages is done", async () => {
  const tracker = await loadLocalTracker(await trackerWithFeatures());
  const plan = runnableLocalTasks(tracker, [["LFI-616"], ["LFI-607", "LFI-610"]]);
  assert.deepEqual(plan.runnable.map((task) => task.id), ["LFI-617"]);
  assert.deepEqual(
    plan.blocked.map((task) => [task.id, task.blockedBy]).sort(),
    [
      ["LFI-608", ["LFI-617", "LFI-618"]],
      ["LFI-609", ["LFI-608", "LFI-617", "LFI-618"]],
      ["LFI-611", ["LFI-617", "LFI-618"]],
      ["LFI-618", ["LFI-617"]],
    ].sort(),
  );
});

test("a later stage runs in parallel once the earlier stages are done", async () => {
  const tracker = await loadLocalTracker(await trackerWithFeatures(true));
  const plan = runnableLocalTasks(tracker, [["LFI-616"], ["LFI-607", "LFI-610"]]);
  assert.deepEqual(plan.runnable.map((task) => task.id).sort(), ["LFI-608", "LFI-611"]);
  assert.deepEqual(plan.blocked.map((task) => [task.id, task.blockedBy]), [
    ["LFI-609", ["LFI-608"]],
  ]);
});

test("a task named in an earlier stage belongs to that stage alone", async () => {
  const tracker = await loadLocalTracker(await trackerWithFeatures());
  const plan = runnableLocalTasks(tracker, [["LFI-608"], ["LFI-607", "LFI-616"]]);
  assert.deepEqual(plan.runnable.map((task) => task.id), ["LFI-608"]);
  assert.deepEqual(
    plan.blocked.map((task) => task.id).sort(),
    ["LFI-609", "LFI-617", "LFI-618"],
  );
});

test("a cancelled task of an earlier stage holds nothing back", async () => {
  const scratch = await trackerWithFeatures();
  await writeFile(
    join(scratch, "[CANCELLED] LFI-700 — dropped.md"),
    "Type: task\nBlocked by: None\nTier: light\n\nDropped.\n",
  );
  const tracker = await loadLocalTracker(scratch);
  const plan = runnableLocalTasks(tracker, [["LFI-700"], ["LFI-610"]]);
  assert.deepEqual(plan.runnable.map((task) => task.id), ["LFI-611"]);
});
