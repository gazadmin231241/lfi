import assert from "node:assert/strict";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_CONFIG, serializeEnvConfig } from "../src/config.js";
import {
  serializeTrackerDocument,
  type LocalTracker,
  type TrackerDocument,
} from "../src/local-tracker.js";
import { runCommand } from "../src/process.js";
import {
  formatStagePlanCommand,
  planStages,
  readStagePlan,
  selectPlanUnits,
  stagePlanSelection,
  type PlanUnit,
} from "../src/stage-plan.js";
import { parseTaskSelectors } from "../src/task-selector.js";
import { fakeIsolationExecutable } from "./support.js";

const document = (
  number: number,
  fields: Partial<TrackerDocument> & { slug?: string } = {},
): TrackerDocument => {
  const { slug = `document-${number}`, ...rest } = fields;
  return {
    id: `LFI-${number}`,
    number,
    type: "task",
    title: slug,
    status: "ready",
    executionTier: "standard",
    blockedBy: [],
    body: `Body of LFI-${number}.\n`,
    path: `/tracker/[READY] LFI-${number} — ${slug}.md`,
    ...rest,
  };
};

const trackerOf = (documents: TrackerDocument[]): LocalTracker => ({
  documents,
  tasks: documents.filter((item) => item.type === "task"),
  specs: documents.filter((item) => item.type === "spec"),
});

// Two features and a standalone task. LFI-10 is half done; LFI-20 depends on
// LFI-10 through one of its tasks; LFI-30 is finished; LFI-40 stands alone.
const sampleTracker = (): LocalTracker =>
  trackerOf([
    document(10, { type: "spec", slug: "tournament" }),
    document(11, { spec: "LFI-10", status: "completed" }),
    document(12, { spec: "LFI-10" }),
    document(20, { type: "spec", slug: "promotion" }),
    document(21, { spec: "LFI-20", blockedBy: ["LFI-12"] }),
    document(30, { type: "spec", slug: "finished" }),
    document(31, { spec: "LFI-30", status: "completed" }),
    document(32, { spec: "LFI-30", status: "cancelled" }),
    document(40, { slug: "standalone" }),
    document(50, { type: "research", slug: "research" }),
  ]);

test("without a selection every open unit is planned and closed units are skipped", () => {
  const selection = selectPlanUnits(sampleTracker(), []);
  assert.deepEqual(
    selection.units.map((unit) => unit.id),
    ["LFI-10", "LFI-20", "LFI-40"],
  );
  assert.deepEqual(selection.skipped, [{ id: "LFI-30", reason: "closed" }]);
  const partial = selection.units[0]!;
  // A half-done specification is shown whole, finished tasks included.
  assert.deepEqual(
    partial.tasks.map((task) => [task.id, task.status]),
    [["LFI-11", "completed"], ["LFI-12", "ready"]],
  );
  assert.deepEqual(partial.runIds, ["LFI-10"]);
  assert.deepEqual(selection.units[1]!.blockedBy, ["LFI-10"]);
  assert.equal(selection.units[2]!.kind, "task");
});

test("a named closed unit is skipped with a reason", () => {
  const selection = selectPlanUnits(sampleTracker(), ["LFI-30", "LFI-40"]);
  assert.deepEqual(selection.units.map((unit) => unit.id), ["LFI-40"]);
  assert.deepEqual(selection.skipped, [{ id: "LFI-30", reason: "closed" }]);
});

test("a task named explicitly becomes a unit of its own, apart from its specification", () => {
  const tracker = trackerOf([
    document(10, { type: "spec", slug: "tournament" }),
    document(11, { spec: "LFI-10" }),
    document(12, { spec: "LFI-10", blockedBy: ["LFI-11"] }),
  ]);
  const selection = selectPlanUnits(tracker, ["LFI-10", "LFI-12"]);
  assert.deepEqual(selection.units.map((unit) => unit.id), ["LFI-10", "LFI-12"]);
  const [spec, task] = selection.units;
  // The specification no longer carries the task named apart from it, so a
  // run of its identifier could not pull that task into the wrong stage.
  assert.deepEqual(spec!.tasks.map((item) => item.id), ["LFI-11"]);
  assert.deepEqual(spec!.runIds, ["LFI-11"]);
  assert.deepEqual(task!.runIds, ["LFI-12"]);
  assert.deepEqual(task!.blockedBy, ["LFI-10"]);
});

const units = (): PlanUnit[] => selectPlanUnits(sampleTracker(), []).units;

const answer = (value: unknown): string =>
  `Thinking done.\n<lfi:plan>\n${JSON.stringify(value)}\n</lfi:plan>\n`;

const reasons = {
  "LFI-10": "Introduces the tournament.",
  "LFI-20": "Builds on the tournament.",
  "LFI-40": "Independent.",
};

test("a plan naming every unit once in an order its blockers allow is accepted", () => {
  const reading = readStagePlan(
    answer({ stages: [["LFI-10", "LFI-40"], ["LFI-20"]], reasons }),
    units(),
    "en",
  );
  assert.equal(reading.ok, true);
  assert.deepEqual(reading.ok && reading.plan.stages, [["LFI-10", "LFI-40"], ["LFI-20"]]);
});

test("a blocker and the unit it blocks may share a stage", () => {
  const reading = readStagePlan(
    answer({ stages: [["LFI-10", "LFI-20", "LFI-40"]], reasons }),
    units(),
    "en",
  );
  assert.equal(reading.ok, true);
});

const violationsOf = (value: unknown): string[] => {
  const reading = readStagePlan(
    typeof value === "string" ? value : answer(value),
    units(),
    "en",
  );
  assert.equal(reading.ok, false);
  return reading.ok ? [] : reading.violations;
};

test("an answer that misplaces units is refused with every violation named", () => {
  assert.deepEqual(
    violationsOf({
      stages: [["LFI-20", "LFI-99"], [], ["LFI-10", "LFI-20"]],
      reasons,
    }),
    [
      "LFI-99 is not a unit of this plan.",
      "Stage 2 is empty.",
      "LFI-20 appears more than once.",
      "LFI-40 is missing.",
      "LFI-20 is in stage 1, earlier than LFI-10 in stage 3 that blocks it.",
    ],
  );
  assert.deepEqual(
    violationsOf({ stages: [["LFI-20", "LFI-40"], ["LFI-10"]], reasons }),
    ["LFI-20 is in stage 1, earlier than LFI-10 in stage 2 that blocks it."],
  );
  assert.deepEqual(
    violationsOf({
      stages: [["LFI-10", "LFI-20", "LFI-40"]],
      reasons: { "LFI-10": "x", "LFI-20": " " },
    }),
    ["LFI-20 has no explanation.", "LFI-40 has no explanation."],
  );
});

test("an answer that is not a strict plan block is refused", () => {
  assert.deepEqual(violationsOf("No plan here."), [
    "The answer has no <lfi:plan> block.",
  ]);
  assert.deepEqual(violationsOf("<lfi:plan>{stages:</lfi:plan>"), [
    "The <lfi:plan> block is not valid JSON.",
  ]);
  assert.deepEqual(
    violationsOf({ stages: [["LFI-10"]], reasons, extra: true }),
    [
      'The plan must be an object with exactly "stages" (an array of arrays of ids) and "reasons" (an object of strings).',
    ],
  );
});

test("the printed command selects exactly the stages the plan runs", () => {
  const tracker = trackerOf([
    document(10, { type: "spec", slug: "tournament" }),
    document(11, { spec: "LFI-10" }),
    document(12, { spec: "LFI-10" }),
    document(20, { type: "spec", slug: "promotion" }),
    document(21, { spec: "LFI-20" }),
  ]);
  const selected = selectPlanUnits(tracker, ["LFI-10", "LFI-12", "LFI-20"]);
  const selection = stagePlanSelection(
    { stages: [["LFI-10", "LFI-20"], ["LFI-12"]], reasons: new Map() },
    selected.units,
  );
  assert.deepEqual(selection, [["LFI-11", "LFI-20"], ["LFI-12"]]);
  const command = formatStagePlanCommand(selection);
  assert.equal(command, "lfi run 11 20 then 12");
  assert.deepEqual(parseTaskSelectors(command.split(" ").slice(2)), selection);
});

interface Fixture {
  root: string;
  calls: string;
  answers: string;
}

const agentMessage = (text: string): string =>
  JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } });

const completion = "<lfi:completion>\n{\"status\":\"completed\",\"summary\":\"planned\"}\n</lfi:completion>";

/** One agent turn answering with the given plan, as the fake codex prints it. */
const planTurn = (value: unknown): string =>
  `${agentMessage(`${answer(value)}${completion}`)}\n`;

const initializeRepository = async (
  numbers: readonly number[],
  config: Partial<typeof DEFAULT_CONFIG> = {},
): Promise<Fixture> => {
  const root = await mkdtemp(join(tmpdir(), "lfi-stage-plan-"));
  const tools = join(root, "..", `${root.split("/").at(-1)}-tools`);
  const calls = `${tools}/calls`;
  const answers = `${tools}/answers`;
  await mkdir(join(root, ".lfi"), { recursive: true });
  await mkdir(join(root, ".scratch"), { recursive: true });
  await mkdir(answers, { recursive: true });
  await writeFile(join(root, ".gitignore"), ".lfi/*\n");
  await writeFile(
    join(root, ".lfi", "config.env"),
    serializeEnvConfig({
      ...DEFAULT_CONFIG,
      ISOLATION_PROVIDER: "none",
      STANDARD_MODEL: "codex:standard-model",
      DEEP_MODEL: "codex:deep-model",
      ...config,
    }),
  );
  for (const number of numbers) {
    const path = join(root, ".scratch", `[READY] LFI-${number} — task-${number}.md`);
    await writeFile(
      path,
      serializeTrackerDocument(
        document(number, { slug: `task-${number}`, path, body: `Implement LFI-${number}.\n` }),
      ),
    );
  }
  // Each turn is numbered; the fake answers with the matching file, or fails
  // the way a provider does when there is none.
  await writeFile(
    join(tools, "codex"),
    `#!/bin/sh
count=$(( $(cat "${tools}/count" 2>/dev/null || echo 0) + 1 ))
echo "$count" > "${tools}/count"
cat > "${tools}/prompt-$count"
printf '%s|%s\\n' "$PWD" "$*" >> "${calls}"
if [ ! -f "${answers}/$count" ]; then
  echo "provider unavailable" >&2
  exit 1
fi
cat "${answers}/$count"
`,
  );
  await chmod(join(tools, "codex"), 0o755);
  // Whichever executable the platform's boundary reaches for records the call.
  for (const name of ["bwrap", "sandbox-exec"]) {
    await writeFile(join(tools, name), fakeIsolationExecutable(join(tools, "isolation-calls")));
    await chmod(join(tools, name), 0o755);
  }
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.name", "LFI Test"],
    ["config", "user.email", "lfi@example.test"],
    ["add", "."],
    ["commit", "-m", "test: initialize plan repository"],
  ]) {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
  }
  return { root, calls, answers };
};

const withTools = async <Result>(
  fixture: Fixture,
  use: () => Promise<Result>,
): Promise<Result> => {
  const originalPath = process.env.PATH;
  process.env.PATH = `${join(fixture.calls, "..")}:${originalPath ?? ""}`;
  try {
    return await use();
  } finally {
    process.env.PATH = originalPath;
  }
};

interface Outcome {
  code: number;
  lines: string[];
  runs: (readonly (readonly string[])[])[];
}

const plan = async (
  fixture: Fixture,
  options: {
    selectedIds?: string[];
    yes?: boolean;
    interactive?: boolean;
    confirm?: boolean;
    runFails?: string;
  } = {},
): Promise<Outcome> => {
  const lines: string[] = [];
  const runs: (readonly (readonly string[])[])[] = [];
  const code = await withTools(fixture, () =>
    planStages({
      cwd: fixture.root,
      language: "en",
      selectedIds: options.selectedIds ?? [],
      yes: options.yes ?? false,
      interactive: options.interactive ?? false,
      confirm: async () => options.confirm ?? false,
      run: async (selection) => {
        runs.push(selection);
        if (options.runFails) throw new Error(options.runFails);
        return 0;
      },
      output: {
        log: (message) => lines.push(message),
        error: (message) => lines.push(message),
      },
    }),
  );
  return { code, lines, runs };
};

const agentCalls = async (fixture: Fixture): Promise<string[]> =>
  (await readFile(fixture.calls, "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean);

const threeUnitPlan = {
  stages: [["LFI-1"], ["LFI-2", "LFI-3"]],
  reasons: {
    "LFI-1": "Introduces what the others rely on.",
    "LFI-2": "Independent of LFI-3.",
    "LFI-3": "Independent of LFI-2.",
  },
};

test("plan asks a deep agent on a snapshot of HEAD and prints stages, reasons, and the command", async () => {
  const fixture = await initializeRepository([1, 2, 3]);
  await writeFile(join(fixture.answers, "1"), planTurn(threeUnitPlan));
  const outcome = await plan(fixture);
  assert.equal(outcome.code, 0);
  const calls = await agentCalls(fixture);
  assert.equal(calls.length, 1);
  const [cwd, args] = calls[0]!.split("|");
  assert.match(args!, /--model deep-model/u);
  // The agent reads a throwaway checkout, never the operator's working tree,
  // and the checkout is gone once the plan is made.
  assert.notEqual(cwd, fixture.root);
  await assert.rejects(access(cwd!));
  // Nor is it handed the repository's Git directory, which the boundary would
  // leave writable.
  assert.equal(args!.includes(join(fixture.root, ".git")), false);
  const prompt = await readFile(join(fixture.calls, "..", "prompt-1"), "utf8");
  assert.match(prompt, /Implement LFI-2\./u);
  const printed = outcome.lines.join("\n");
  assert.match(printed, /Stage 1 {2}LFI-1 task-1\n {11}Introduces what the others rely on\./u);
  assert.match(printed, /Stage 2 {2}LFI-2 task-2/u);
  assert.match(printed, /Command: lfi run 1 then 2 3/u);
  // Neither a non-interactive terminal nor a plan alone starts anything.
  assert.deepEqual(outcome.runs, []);
  // The tracker is exactly as it was.
  const status = await runCommand("git", ["status", "--porcelain"], { cwd: fixture.root });
  assert.equal(status.stdout, "");
  const log = await readFile(join(fixture.root, ".lfi", "logs", "plan.log"), "utf8");
  assert.match(log, /lfi run 1 then 2 3/u);
  assert.match(log, /Introduces what the others rely on\./u);
  assert.deepEqual(await readdir(join(fixture.root, ".scratch")), [
    "[READY] LFI-1 — task-1.md",
    "[READY] LFI-2 — task-2.md",
    "[READY] LFI-3 — task-3.md",
  ]);
});

test("plan runs the agent inside LFI's isolation boundary", async () => {
  const fixture = await initializeRepository([1, 2, 3], { ISOLATION_PROVIDER: "local" });
  await writeFile(join(fixture.answers, "1"), planTurn(threeUnitPlan));
  const outcome = await plan(fixture);
  assert.equal(outcome.code, 0, outcome.lines.join("\n"));
  const isolated = await readFile(join(fixture.calls, "..", "isolation-calls"), "utf8");
  assert.match(isolated, /codex/u);
  assert.match(isolated, /plan-/u);
});

test("an invalid answer gets one revision naming its violations", async () => {
  const fixture = await initializeRepository([1, 2, 3]);
  await writeFile(
    join(fixture.answers, "1"),
    planTurn({ stages: [["LFI-1"], ["LFI-2"]], reasons: threeUnitPlan.reasons }),
  );
  await writeFile(join(fixture.answers, "2"), planTurn(threeUnitPlan));
  const outcome = await plan(fixture);
  assert.equal(outcome.code, 0);
  assert.equal((await agentCalls(fixture)).length, 2);
  const revision = await readFile(join(fixture.calls, "..", "prompt-2"), "utf8");
  assert.match(revision, /LFI-3 is missing\./u);
  assert.match(outcome.lines.join("\n"), /lfi run 1 then 2 3/u);
});

test("a second invalid answer fails without a fallback plan", async () => {
  const fixture = await initializeRepository([1, 2, 3]);
  const invalid = planTurn({ stages: [["LFI-1"]], reasons: threeUnitPlan.reasons });
  await writeFile(join(fixture.answers, "1"), invalid);
  await writeFile(join(fixture.answers, "2"), invalid);
  const outcome = await plan(fixture, { yes: true });
  assert.equal(outcome.code, 1);
  assert.equal((await agentCalls(fixture)).length, 2);
  assert.doesNotMatch(outcome.lines.join("\n"), /lfi run/u);
  assert.deepEqual(outcome.runs, []);
});

test("a failing provider ends the plan with an error", async () => {
  const fixture = await initializeRepository([1, 2]);
  const outcome = await plan(fixture, { yes: true });
  assert.equal(outcome.code, 1);
  assert.equal((await agentCalls(fixture)).length, 1);
  assert.match(outcome.lines.join("\n"), /Planning agent failed/u);
  assert.deepEqual(outcome.runs, []);
});

test("a single unit needs no agent and zero units need no plan", async () => {
  const single = await initializeRepository([1]);
  const one = await plan(single);
  assert.equal(one.code, 0);
  assert.deepEqual(await agentCalls(single), []);
  assert.deepEqual(one.lines, ["Command: lfi run 1"]);
  assert.match(
    await readFile(join(single.root, ".lfi", "logs", "plan.log"), "utf8"),
    /Command: lfi run 1/u,
  );

  const empty = await initializeRepository([]);
  const none = await plan(empty);
  assert.equal(none.code, 0);
  assert.deepEqual(await agentCalls(empty), []);
  assert.deepEqual(none.lines, ["Nothing to plan."]);
});

test("--yes runs the same stages the printed command names", async () => {
  const fixture = await initializeRepository([1, 2, 3]);
  await writeFile(join(fixture.answers, "1"), planTurn(threeUnitPlan));
  const outcome = await plan(fixture, { yes: true });
  assert.equal(outcome.code, 0);
  assert.deepEqual(outcome.runs, [
    parseTaskSelectors(["1", "then", "2", "3"]),
  ]);
});

test("an interactive answer decides whether the plan runs", async () => {
  const declined = await initializeRepository([1, 2]);
  await writeFile(
    join(declined.answers, "1"),
    planTurn({ stages: [["LFI-1", "LFI-2"]], reasons: { "LFI-1": "a", "LFI-2": "b" } }),
  );
  assert.deepEqual((await plan(declined, { interactive: true })).runs, []);

  const accepted = await initializeRepository([1]);
  const outcome = await plan(accepted, { interactive: true, confirm: true });
  assert.deepEqual(outcome.runs, [[["LFI-1"]]]);
});

test("a run that cannot start leaves the command on screen", async () => {
  const fixture = await initializeRepository([1]);
  const outcome = await plan(fixture, {
    yes: true,
    runFails: "Another LFI run appears to be active.",
  });
  assert.equal(outcome.code, 1);
  assert.deepEqual(outcome.lines.slice(-2), [
    "Another LFI run appears to be active.",
    "Command: lfi run 1",
  ]);
});
