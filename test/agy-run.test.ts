import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { serializeTrackerDocument } from "../src/local-tracker.js";
import { runCommand } from "../src/process.js";
import { runLfi } from "../src/runner.js";
import { codexCompletionEvent, completeReviewWithNoFindings } from "./helpers/agent-events.js";
import { fakeIsolationExecutable, useFixtureSkillRoot } from "./support.js";

useFixtureSkillRoot();

test("a local run accepts an Antigravity task reviewed by Codex", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "lfi-agy-run-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, "project");
  const tools = join(directory, "bin");
  const codexHome = join(directory, "codex-home");
  const isolationCalls = join(directory, "isolation.log");
  await mkdir(join(root, ".scratch"), { recursive: true });
  await mkdir(join(root, ".lfi"));
  await mkdir(tools);
  await mkdir(codexHome);

  const git = async (...args: string[]): Promise<string> => {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout;
  };
  await git("init", "-b", "main");
  await git("config", "user.name", "LFI Test");
  await git("config", "user.email", "lfi@example.test");
  await writeFile(join(root, ".gitignore"), ".lfi/*\n");
  await writeFile(join(root, ".lfi", "config.env"), [
    "DEFAULT_MODEL=agy:gemini-4-neon-low:low",
    "REVIEWER_MODEL=codex:review-model:medium",
    "REVIEW_ENABLED=true",
    "ISOLATION_PROVIDER=local",
    "VALIDATE_COMMAND=grep -qx implemented delivered.txt",
    "MAX_PARALLEL=1",
    "MAX_STAGES=1",
  ].join("\n"));
  const taskPath = join(root, ".scratch", "[READY] LFI-1 — agy.md");
  await writeFile(taskPath, serializeTrackerDocument({
    id: "LFI-1",
    number: 1,
    type: "task",
    title: "Antigravity task",
    status: "ready",
    blockedBy: [],
    body: "Create delivered.txt containing the line `implemented`.\n",
    path: taskPath,
  }));
  await git("add", ".");
  await git("commit", "-m", "test: initialize repository");
  const remote = join(directory, "origin.git");
  await git("init", "--bare", remote);
  await git("remote", "add", "origin", remote);
  await git("push", "-u", "origin", "main");

  const completion = {
    event: "result",
    result: {
      status: "SUCCESS",
      response: '<lfi:completion>\n{"status":"completed","summary":"Implemented."}\n</lfi:completion>',
    },
  };
  const worktree = join(root, ".lfi", "worktrees", "lfi-1");
  const ignoreFile = join(worktree, ".gitignore");
  const deliveredFile = join(worktree, "delivered.txt");
  const readFileWithSemicolon = join(worktree, "docs", "Research;Notes.md");
  const editFileWithAmpersands = join(worktree, "docs", "Research&&Notes.md");
  const tracker = join(worktree, ".scratch");
  const absoluteQuery = join(worktree, "schema");
  const longQuery = "a".repeat(150);
  const password = "fixture-first-word fixture-second-word";
  const token = "glpat-EXAMPLE_0123456789";
  const toolSteps = [
    { name: "read_file", parameters: { Path: ignoreFile, StartLine: 1, EndLine: 2 } },
    { name: "read_file", parameters: { Path: ignoreFile } },
    { name: "read_file", parameters: { Path: readFileWithSemicolon, StartLine: 12, EndLine: 40 } },
    { name: "write_file", parameters: { Path: deliveredFile, Content: "body omitted from logs" } },
    { name: "edit_file", parameters: { Path: deliveredFile } },
    { name: "edit_file", parameters: { Path: editFileWithAmpersands } },
    { name: "grep_search", parameters: { Query: "LFI-1 && READY", SearchPath: tracker } },
    { name: "grep_search", parameters: { Query: absoluteQuery, SearchPath: tracker } },
    { name: "grep_search", parameters: { Query: longQuery, SearchPath: tracker } },
    { name: "grep_search", parameters: { Query: `password=${password}`, SearchPath: tracker } },
    { name: "grep_search", parameters: { Query: "password=unlisted-first-word unlisted-second-word", SearchPath: tracker } },
    { name: "grep_search", parameters: { Query: token, SearchPath: tracker } },
    { name: "find_by_name", parameters: { Pattern: "*.md", SearchDirectory: tracker } },
    { name: "run_command", parameters: { CommandLine: "git status && git diff" } },
    { name: "run_command", parameters: { CommandLine: `echo password=${password} && git status` } },
  ];
  const toolEvents = toolSteps.flatMap(({ name, parameters }, index) =>
    ["ACTIVE", "DONE"].map((state) => ({
      event: "step_update",
      step_update: {
        step_index: index + 1,
        state,
        step_type: "tool",
        tool_name: name,
        tool_info: { name, parameters, output: "tool output omitted from logs" },
      },
    })),
  );
  await writeFile(join(tools, "agy"), `#!/bin/sh
set -eu
grep -q '<lfi:completion>'
printf 'implemented\\n' > delivered.txt
cat <<'EVENTS'
${[...toolEvents, completion].map((event) => JSON.stringify(event)).join("\n")}
EVENTS
`, { mode: 0o755 });
  await writeFile(join(tools, "codex"), `#!/bin/sh
test -f delivered.txt || exit 1
${completeReviewWithNoFindings(codexCompletionEvent("completed", "Reviewed."))}
exit 1
`, { mode: 0o755 });
  for (const executable of ["bwrap", "sandbox-exec"]) {
    await writeFile(join(tools, executable), fakeIsolationExecutable(isolationCalls), { mode: 0o755 });
  }

  const previousPath = process.env.PATH;
  const previousCodexHome = process.env.CODEX_HOME;
  const previousPassword = process.env.LFI_TEST_FIXTURE_PASSWORD;
  process.env.PATH = `${tools}:${previousPath ?? ""}`;
  process.env.CODEX_HOME = codexHome;
  process.env.LFI_TEST_FIXTURE_PASSWORD = password;
  try {
    assert.equal(await runLfi(root, "en"), 0);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    if (previousPassword === undefined) delete process.env.LFI_TEST_FIXTURE_PASSWORD;
    else process.env.LFI_TEST_FIXTURE_PASSWORD = previousPassword;
  }
  assert.equal(await git("show", "origin/main:delivered.txt"), "implemented\n");
  const logDirectory = join(root, ".lfi", "logs");
  const runLog = await readFile(join(logDirectory, "run.log"), "utf8");
  const taskLog = await readFile(join(logDirectory, "LFI-1.log"), "utf8");
  const shownAbsoluteQuery = [...absoluteQuery].length <= 97
    ? absoluteQuery
    : [...absoluteQuery].slice(0, 96).join("") + "…";
  assert.deepEqual(
    runLog.split("\n").filter((line) => line.startsWith("[lfi-1:task] $")),
    [
      "[lfi-1:task] $ read_file .gitignore:1-2",
      "[lfi-1:task] $ read_file .gitignore",
      "[lfi-1:task] $ read_file docs/Research;Notes.md:12-40",
      "[lfi-1:task] $ write_file delivered.txt",
      "[lfi-1:task] $ edit_file delivered.txt",
      "[lfi-1:task] $ edit_file docs/Research&&Notes.md",
      '[lfi-1:task] $ grep_search "LFI-1 && READY" .scratch',
      `[lfi-1:task] $ grep_search ${JSON.stringify(shownAbsoluteQuery)} .scratch`,
      `[lfi-1:task] $ grep_search "${longQuery.slice(0, 96)}…" .scratch`,
      '[lfi-1:task] $ grep_search "[REDACTED]" .scratch',
      '[lfi-1:task] $ grep_search "[REDACTED]" .scratch',
      '[lfi-1:task] $ grep_search "[REDACTED]" .scratch',
      '[lfi-1:task] $ find_by_name "*.md" .scratch',
      "[lfi-1:task] $ git status (+1)",
      "[lfi-1:task] $ echo password=[REDACTED] (+1)",
    ],
  );
  assert.deepEqual(taskLog.split("\n").filter((line) => line.startsWith("$ ")), [
    `$ read_file ${ignoreFile}:1-2`,
    `$ read_file ${ignoreFile}`,
    `$ read_file ${readFileWithSemicolon}:12-40`,
    `$ write_file ${deliveredFile}`,
    `$ edit_file ${deliveredFile}`,
    `$ edit_file ${editFileWithAmpersands}`,
    `$ grep_search "LFI-1 && READY" ${tracker}`,
    `$ grep_search ${JSON.stringify(absoluteQuery)} ${tracker}`,
    `$ grep_search "${longQuery}" ${tracker}`,
    `$ grep_search "[REDACTED]" ${tracker}`,
    `$ grep_search "[REDACTED]" ${tracker}`,
    `$ grep_search "[REDACTED]" ${tracker}`,
    `$ find_by_name "*.md" ${tracker}`,
    "$ git status && git diff",
    "$ echo password=[REDACTED] && git status",
  ]);
  assert.doesNotMatch(runLog + taskLog, /omitted from logs|(?:fixture|unlisted)-(?:first|second)-word|glpat-/u);
  const calls = (await readFile(isolationCalls, "utf8")).split("\n");
  const review = calls.find((line) => line.includes(" -- codex "));
  assert.match(review ?? "", / --model review-model/u);
  assert.ok(review?.includes(codexHome), "Codex review has write access to its own state");
});
