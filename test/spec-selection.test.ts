import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadLocalTracker, runnableLocalTasks } from "../src/local-tracker.js";
import { TRACKER_ISSUES_DIRECTORY } from "../src/tracker-layout.js";

const trackerWithFeature = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "lfi-spec-selection-"));
  const scratch = join(root, ".scratch");
  const feature = join(scratch, "leverage-class-parity");
  const issues = join(feature, TRACKER_ISSUES_DIRECTORY);
  await mkdir(issues, { recursive: true });
  await writeFile(
    join(feature, "[SPEC] LFI-475 — leverage-class-parity.md"),
    "Type: spec\nBlocked by: None\n\nSpecification.\n",
  );
  await writeFile(
    join(issues, "[READY] LFI-476 — explicit-tradfi-predicate.md"),
    "Type: task\nBlocked by: None\nTier: standard\n\nWork.\n",
  );
  await writeFile(
    join(issues, "[BLOCKED] LFI-478 — stock-asset-class.md"),
    "Type: task\nBlocked by: LFI-476\nTier: standard\n\nWork.\n",
  );
  await writeFile(
    join(scratch, "[READY] LFI-500 — unrelated.md"),
    "Type: task\nBlocked by: None\nTier: light\n\nElsewhere.\n",
  );
  return scratch;
};

test("a specification selector stands for the tasks that implement it", async () => {
  const tracker = await loadLocalTracker(await trackerWithFeature());
  const plan = runnableLocalTasks(tracker, [["LFI-475"]]);
  assert.deepEqual(plan.runnable.map((task) => task.id), ["LFI-476"]);
  assert.deepEqual(plan.blocked.map((task) => task.id), ["LFI-478"]);
});

test("a specification without tasks selects nothing, never everything", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-spec-empty-"));
  const scratch = join(root, ".scratch");
  await mkdir(join(scratch, "empty-feature"), { recursive: true });
  await writeFile(
    join(scratch, "empty-feature", "[SPEC] LFI-1 — empty-feature.md"),
    "Type: spec\nBlocked by: None\n\nSpecification.\n",
  );
  await writeFile(
    join(scratch, "[READY] LFI-2 — unrelated.md"),
    "Type: task\nBlocked by: None\nTier: light\n\nElsewhere.\n",
  );
  const tracker = await loadLocalTracker(scratch);
  assert.deepEqual(runnableLocalTasks(tracker, [["LFI-1"]]).runnable, []);
});

test("naming tasks directly is unchanged", async () => {
  const tracker = await loadLocalTracker(await trackerWithFeature());
  assert.deepEqual(
    runnableLocalTasks(tracker, [["LFI-500"]]).runnable.map((task) => task.id),
    ["LFI-500"],
  );
  assert.deepEqual(
    runnableLocalTasks(tracker).runnable.map((task) => task.id).sort(),
    ["LFI-476", "LFI-500"],
  );
});
