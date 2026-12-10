import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_CONFIG } from "../src/config.js";
import { createIntegrationWorktree } from "../src/git.js";
import { openRunLogStream } from "../src/logs.js";
import { runCommand } from "../src/process.js";
import { formatIntegrationPhase } from "../src/run-display.js";
import {
  validateIntegration,
  type IntegrationPhaseEvent,
} from "../src/runner-support.js";

test("formatIntegrationPhase renders step counters and recovery phases in EN and RU", () => {
  assert.equal(
    formatIntegrationPhase("ru", {
      kind: "worktree-setup",
      phase: "combined",
    }),
    "    Подготовка worktree для интеграции...",
  );
  assert.equal(
    formatIntegrationPhase("ru", {
      kind: "setup",
      phase: "combined",
      step: 1,
      totalSteps: 2,
    }),
    "    [1/2] Обновление общего worktree...",
  );
  assert.equal(
    formatIntegrationPhase("ru", {
      kind: "validate",
      phase: "combined",
      step: 2,
      totalSteps: 2,
    }),
    "    [2/2] Проверка объединённых изменений...",
  );
  assert.equal(
    formatIntegrationPhase("ru", {
      kind: "retry",
      phase: "combined",
      retry: 1,
      maxRetries: 2,
    }),
    "    Повтор проверки (1/2)...",
  );
  assert.equal(
    formatIntegrationPhase("ru", { kind: "baseline-start" }),
    "    Проверка базовой ревизии (baseline)...",
  );
  assert.equal(
    formatIntegrationPhase("ru", {
      kind: "validate",
      phase: "baseline",
      step: 2,
      totalSteps: 2,
    }),
    "      [2/2] Базовая ревизия: проверка...",
  );
  assert.equal(
    formatIntegrationPhase("ru", {
      kind: "repair",
      repairAttempt: 1,
      maxRepairs: 2,
    }),
    "    Ремонт проверки (merger 1/2)...",
  );
  assert.equal(
    formatIntegrationPhase("ru", {
      kind: "post-repair",
      repairAttempt: 1,
      maxRepairs: 2,
    }),
    "    Повторная проверка после ремонта (1/2)...",
  );
  assert.equal(
    formatIntegrationPhase("ru", {
      kind: "retry",
      phase: "combined",
      retry: 1,
      maxRetries: 1,
      repairAttempt: 1,
      maxRepairs: 2,
    }),
    "    Повтор проверки после ремонта 1/2 (повтор 1/1)...",
  );

  assert.equal(
    formatIntegrationPhase("en", {
      kind: "worktree-setup",
      phase: "combined",
    }),
    "    Preparing worktree for integration...",
  );
  assert.equal(
    formatIntegrationPhase("en", {
      kind: "setup",
      phase: "combined",
      step: 1,
      totalSteps: 2,
    }),
    "    [1/2] Refreshing integration worktree...",
  );
  assert.equal(
    formatIntegrationPhase("en", {
      kind: "validate",
      phase: "combined",
      step: 2,
      totalSteps: 2,
    }),
    "    [2/2] Validating combined changes...",
  );
  assert.equal(
    formatIntegrationPhase("en", {
      kind: "repair",
      repairAttempt: 2,
      maxRepairs: 2,
    }),
    "    Repairing validation with merger (2/2)...",
  );
});

test("openRunLogStream appends redacted lines before close and writes footer on close", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lfi-log-stream-"));
  const stream = await openRunLogStream(
    {
      directory: dir,
      startedAt: "2026-11-24T14:00:00.000Z",
      iteration: 1,
    },
    "integration",
    ["phase=combined; validation-run=1", "$ pnpm validate:all"],
  );

  stream.writeLine("running step 1");
  stream.writeLine("token=supersecretvalue123");
  await stream.close(["exit=0"]);

  const content = await readFile(stream.path, "utf8");
  assert.match(content, /--- Run started: 2026-11-24T14:00:00\.000Z; iteration: 1 ---/u);
  assert.match(content, /running step 1/u);
  assert.match(content, /token=\[REDACTED\]/u);
  assert.doesNotMatch(content, /supersecretvalue123/u);
  assert.match(content, /exit=0\n$/u);
});

test("validateIntegration emits phase events and streams output to integration.log while running", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-validate-stream-"));
  const logsDir = join(root, "logs");
  await mkdir(logsDir, { recursive: true });
  const gitInit = await runCommand("git", ["init", "-b", "main"], { cwd: root });
  assert.equal(gitInit.exitCode, 0, gitInit.stderr);

  const events: IntegrationPhaseEvent[] = [];
  const logPath = join(logsDir, "integration.log");
  const flagPath = join(root, "attempt-count.txt");
  await writeFile(flagPath, "0", "utf8");

  // Command echoes a marker line, verifies it is already flushed to integration.log
  // while still running, fails on first 2 runs (initial + retry), and passes after repair.
  const validateScript = [
    `count=$(cat "${flagPath}")`,
    `next=$((count + 1))`,
    `printf '%s' "$next" > "${flagPath}"`,
    `echo "live-marker-run-$next"`,
    // Give the async appendFile queue a brief tick and verify the line is on disk mid-run.
    `for i in 1 2 3 4 5 6 7 8 9 10; do grep -q "live-marker-run-$next" "${logPath}" && break; sleep 0.05; done`,
    `grep -q "live-marker-run-$next" "${logPath}"`,
    `if [ "$next" -le 2 ]; then echo "failing-run-$next" >&2; exit 1; fi`,
  ].join("; ");

  let diagnosed = false;
  let repaired = false;

  await validateIntegration({
    cwd: root,
    config: {
      ...DEFAULT_CONFIG,
      ISOLATION_PROVIDER: "none",
      WORKTREE_SETUP_COMMAND: "echo setup-live-line",
      VALIDATE_COMMAND: validateScript,
      VALIDATION_RETRY_COUNT: 1,
      VALIDATION_REPAIR_ATTEMPTS: 1,
    },
    gitDirectory: join(root, ".git"),
    language: "ru",
    log: {
      directory: logsDir,
      startedAt: "2026-11-24T14:05:00.000Z",
      iteration: 2,
    },
    phase: "combined",
    onPhase: (event) => {
      events.push(event);
    },
    diagnose: async () => {
      diagnosed = true;
      events.push({ kind: "baseline-start" });
    },
    repair: async () => {
      repaired = true;
    },
  });

  assert.equal(diagnosed, true);
  assert.equal(repaired, true);
  assert.deepEqual(events, [
    { kind: "setup", phase: "combined", step: 1, totalSteps: 2 },
    { kind: "validate", phase: "combined", step: 2, totalSteps: 2 },
    { kind: "retry", phase: "combined", retry: 1, maxRetries: 1 },
    { kind: "baseline-start" },
    { kind: "repair", repairAttempt: 1, maxRepairs: 1 },
    { kind: "post-repair", repairAttempt: 1, maxRepairs: 1 },
  ]);

  const logText = await readFile(logPath, "utf8");
  assert.match(logText, /phase=combined; step=setup/u);
  assert.match(logText, /setup-live-line/u);
  assert.match(logText, /live-marker-run-1/u);
  assert.match(logText, /live-marker-run-2/u);
  assert.match(logText, /live-marker-run-3/u);
  assert.match(logText, /phase=combined; validation-final=passed/u);
});

test("createIntegrationWorktree streams setup command output line by line", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-create-wt-stream-"));
  const worktreesRoot = join(root, "worktrees");
  const git = async (...args: string[]) => {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
  };
  await git("init", "-b", "main");
  await git("config", "user.name", "LFI Test");
  await git("config", "user.email", "lfi@example.test");
  await writeFile(join(root, "README.md"), "hello\n", "utf8");
  await git("add", ".");
  await git("commit", "-m", "init");

  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  await createIntegrationWorktree({
    repoRoot: root,
    worktreesRoot,
    baseRef: "HEAD",
    runId: "stream-1",
    setupCommand: "echo setup-out-1; echo setup-err-1 >&2",
    gitDirectory: join(root, ".git"),
    isolationProvider: "none",
    onStdoutLine: (line) => stdoutLines.push(line),
    onStderrLine: (line) => stderrLines.push(line),
  });

  assert.deepEqual(stdoutLines, ["setup-out-1"]);
  assert.deepEqual(stderrLines, ["setup-err-1"]);
});
