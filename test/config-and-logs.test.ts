import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  DEFAULT_CONFIG,
  agentModelKey,
  parseAgentModel,
  parseEnvConfig,
  resolveIntegrationModel,
  resolveReviewerModel,
  resolveWorkerModel,
  serializeEnvConfig,
  validateConfig,
} from "../src/config.js";
import { initializeProject } from "../src/init.js";
import { runDoctor } from "../src/doctor.js";
import { resolveIsolationMechanism } from "../src/isolation-provider.js";
import { configureTrackerContract } from "../src/local-setup.js";
import { appendRunLog, pruneExpiredRunLogs } from "../src/logs.js";
import { runCommand } from "../src/process.js";
import {
  defaultMergePrompt,
  defaultRemediationPrompt,
  defaultReReviewPrompt,
  defaultReviewPrompt,
  defaultTaskPrompt,
  loadPromptTemplates,
} from "../src/prompts.js";

test("config round-trips defaults", () => {
  const serialized = serializeEnvConfig(DEFAULT_CONFIG);
  const parsed = parseEnvConfig(serialized);

  assert.equal(parsed.REASONING_EFFORT, "medium");
  assert.equal(parsed.LIGHT_MODEL, "");
  assert.equal(parsed.STANDARD_MODEL, "");
  assert.equal(parsed.DEEP_MODEL, "");
  assert.equal(parsed.MAX_PARALLEL, 3);
  assert.equal(parsed.MAX_STAGES, 10);
  assert.equal(parsed.LOG_RETENTION_DAYS, 3);
  assert.equal(parsed.ISOLATION_PROVIDER, "local");
  assert.equal(parsed.REVIEW_ENABLED, true);
  assert.equal(parsed.MAX_REMEDIATION_ROUNDS, 1);
  assert.equal(parsed.VALIDATION_RETRY_COUNT, 1);
  assert.equal(parsed.VALIDATION_REPAIR_ATTEMPTS, 2);
  assert.equal("TASK_SOURCE" in parsed, false);
  assert.equal("GITHUB_REPO" in parsed, false);
  assert.match(serialized, /# Agent and model routing/u);
  assert.match(serialized, /# Format: <cli>:<model>:<reasoning>.*codex:gpt-5\.6-luna:medium/u);
});

test("an excluded tool denylist round-trips through the serialized configuration", () => {
  const parsed = parseEnvConfig(
    serializeEnvConfig({
      ...DEFAULT_CONFIG,
      EXCLUDED_TOOLS: ["clarify_prompt", "subagent"],
    }),
  );

  assert.deepEqual(parsed.EXCLUDED_TOOLS, ["clarify_prompt", "subagent"]);
  assert.deepEqual(
    parseEnvConfig("EXCLUDED_TOOLS= clarify_prompt , , subagent ,clarify_prompt")
      .EXCLUDED_TOOLS,
    ["clarify_prompt", "subagent"],
  );
  assert.deepEqual(parseEnvConfig("EXCLUDED_TOOLS=").EXCLUDED_TOOLS, []);
});

test("config comments follow the project language", () => {
  const serialized = serializeEnvConfig(DEFAULT_CONFIG, "ru");

  assert.match(serialized, /# Маршрутизация агентов и моделей/u);
  assert.match(serialized, /# Формат: <cli>:<модель>:<reasoning>.*codex:gpt-5\.6-luna:medium/u);
  assert.deepEqual(parseEnvConfig(serialized), DEFAULT_CONFIG);
});

test("serialized configuration follows reading order and describes every key", () => {
  const english = serializeEnvConfig(DEFAULT_CONFIG);
  const russian = serializeEnvConfig(DEFAULT_CONFIG, "ru");
  const assignmentLines = (source: string): string[] =>
    source.split("\n").filter((line) => /^[A-Z_]+=/u.test(line));
  const keys = (source: string): string[] =>
    assignmentLines(source).map((line) => line.slice(0, line.indexOf("=")));

  assert.ok(english.indexOf("# Project commands") < english.indexOf("# Agent and model routing"));
  assert.ok(english.indexOf("# Agent and model routing") < english.indexOf("# Execution"));
  assert.ok(english.indexOf("# Execution") < english.indexOf("# Isolation"));
  assert.ok(english.indexOf("MAX_STAGES=") < english.indexOf("REVIEW_ENABLED="));
  assert.ok(english.indexOf("REVIEW_ENABLED=") < english.indexOf("MAX_REMEDIATION_ROUNDS="));
  assert.ok(english.indexOf("MAX_REMEDIATION_ROUNDS=") < english.indexOf("VALIDATION_RETRY_COUNT="));
  assert.ok(english.indexOf("VALIDATION_RETRY_COUNT=") < english.indexOf("VALIDATION_REPAIR_ATTEMPTS="));
  assert.ok(english.indexOf("VALIDATION_REPAIR_ATTEMPTS=") < english.indexOf("LOG_RETENTION_DAYS="));
  assert.ok(english.indexOf("LOG_RETENTION_DAYS=") < english.indexOf("LOG_MAX_FILE_MB="));
  assert.equal(
    assignmentLines(english).every((line) => /=.* # \S/u.test(line)),
    true,
  );
  assert.deepEqual(keys(russian), keys(english));
  assert.equal(
    assignmentLines(russian).every((line) => /=.* # \S/u.test(line)),
    true,
  );
  assert.equal(
    english.split("\n").filter((line) => /^# .*<cli>:/u.test(line)).length,
    1,
  );
});

test("configuration ignores whitespace-prefixed trailing comments", () => {
  const withoutComments = parseEnvConfig(
    "DEFAULT_MODEL=codex:gpt-test\nMAX_PARALLEL=7\n",
  );
  const withComments = parseEnvConfig(
    "DEFAULT_MODEL=codex:gpt-test # shared model\nMAX_PARALLEL=7 # tasks at once\n",
  );

  assert.equal(withComments.DEFAULT_MODEL, withoutComments.DEFAULT_MODEL);
  assert.equal(withComments.MAX_PARALLEL, withoutComments.MAX_PARALLEL);
  assert.equal(Number.isNaN(withComments.MAX_PARALLEL), false);
});

test("configuration preserves hashes inside values and trims comment-adjacent whitespace", () => {
  const config = parseEnvConfig(
    "VALIDATE_COMMAND=pnpm validate#ci   # run before merge\n",
  );

  assert.equal(config.VALIDATE_COMMAND, "pnpm validate#ci");
});

test("configuration round-trips non-default values", () => {
  const config = {
    ...DEFAULT_CONFIG,
    DEFAULT_MODEL: "codex:default:high",
    LIGHT_MODEL: "codex:light:high",
    STANDARD_MODEL: "codex:standard:high",
    DEEP_MODEL: "codex:deep:high",
    REASONING_EFFORT: "high" as const,
    MERGER_MODEL: "codex:merger:xhigh",
    MERGER_REASONING_EFFORT: "xhigh" as const,
    REVIEWER_MODEL: "pi:reviewer:high",
    REVIEWER_REASONING_EFFORT: "high" as const,
    MAX_PARALLEL: 7,
    MAX_STAGES: 12,
    LOG_RETENTION_DAYS: 9,
    IDLE_TIMEOUT_MINUTES: 30,
    BASE_BRANCH: "trunk",
    VALIDATE_COMMAND: "pnpm validate#ci",
    WORKTREE_SETUP_COMMAND: "pnpm install --frozen-lockfile",
    ISOLATION_PROVIDER: "none" as const,
  };

  assert.deepEqual(parseEnvConfig(serializeEnvConfig(config)), config);
});

test("configuration keeps a distinct reasoning effort for every tier", () => {
  const config = parseEnvConfig(
    [
      "LIGHT_MODEL=pi:openai-codex/gpt-5.6-luna:high",
      "STANDARD_MODEL=pi:openai-codex/gpt-5.6-luna:xhigh",
      "DEEP_MODEL=pi:openai-codex/gpt-5.6-sol:medium",
      "",
    ].join("\n"),
  );

  assert.deepEqual(resolveWorkerModel(config, "light"), {
    agent: "pi",
    model: "openai-codex/gpt-5.6-luna",
    reasoning: "high",
  });
  assert.deepEqual(resolveWorkerModel(config, "standard"), {
    agent: "pi",
    model: "openai-codex/gpt-5.6-luna",
    reasoning: "xhigh",
  });
  assert.deepEqual(resolveWorkerModel(config, "deep"), {
    agent: "pi",
    model: "openai-codex/gpt-5.6-sol",
    reasoning: "medium",
  });
});

test("isolation defaults to local and supports an explicit opt-out", () => {
  assert.equal(parseEnvConfig("").ISOLATION_PROVIDER, "local");
  assert.equal(
    parseEnvConfig("ISOLATION_PROVIDER=none\n").ISOLATION_PROVIDER,
    "none",
  );
  assert.throws(
    () => parseEnvConfig("ISOLATION_PROVIDER=container\n"),
    /ISOLATION_PROVIDER/u,
  );
});

test("execution tiers resolve worker and integration agent-model pairs without changing reasoning", () => {
  const config = {
    ...DEFAULT_CONFIG,
    DEFAULT_MODEL: "legacy",
    LIGHT_MODEL: "luna",
    STANDARD_MODEL: "terra",
    DEEP_MODEL: "sol",
    REASONING_EFFORT: "low" as const,
  };

  assert.deepEqual(resolveWorkerModel(config, "light"), { agent: "codex", model: "luna", reasoning: "low" });
  assert.deepEqual(resolveWorkerModel(config, "standard"), { agent: "codex", model: "terra", reasoning: "low" });
  assert.deepEqual(resolveWorkerModel(config, "deep"), { agent: "codex", model: "sol", reasoning: "low" });
  assert.deepEqual(resolveWorkerModel({ ...config, LIGHT_MODEL: "" }, "light"), {
    agent: "codex",
    model: "legacy",
    reasoning: "low",
  });
  assert.deepEqual(resolveIntegrationModel(config), { agent: "codex", model: "terra", reasoning: "medium" });
  assert.deepEqual(
    resolveIntegrationModel({ ...config, MERGER_MODEL: "integrator" }),
    { agent: "codex", model: "integrator", reasoning: "medium" },
  );
  assert.deepEqual(resolveReviewerModel(config), {
    agent: "codex",
    model: "terra",
    reasoning: "low",
  });
  assert.deepEqual(resolveReviewerModel(config, "deep"), {
    agent: "codex",
    model: "sol",
    reasoning: "low",
  });
  assert.deepEqual(
    resolveReviewerModel({
      ...config,
      REVIEWER_MODEL: "pi:reviewer:high",
      REVIEWER_REASONING_EFFORT: "medium",
    }),
    { agent: "pi", model: "reviewer", reasoning: "high" },
  );
  assert.equal(config.REASONING_EFFORT, "low");
});

test("configuration reads agent prefixes, preserves model syntax, and rewrites deprecated keys", () => {
  assert.deepEqual(parseAgentModel("gpt-5.6"), {
    agent: "codex",
    model: "gpt-5.6",
    reasoning: "medium",
  });
  assert.deepEqual(parseAgentModel("codex:gpt-5.6:high"), {
    agent: "codex",
    model: "gpt-5.6",
    reasoning: "high",
  });
  assert.deepEqual(parseAgentModel("pi:openai/gpt-5.6:high"), {
    agent: "pi",
    model: "openai/gpt-5.6",
    reasoning: "high",
  });
  assert.deepEqual(parseAgentModel("claude:sonnet:xhigh"), {
    agent: "claude",
    model: "sonnet",
    reasoning: "xhigh",
  });
  // The model reaches the harness verbatim; LFI validates neither its shape
  // nor its membership in DeepSeek's catalog.
  assert.deepEqual(parseAgentModel("dsh:deepseek-v4-pro:max"), {
    agent: "dsh",
    model: "deepseek-v4-pro",
    reasoning: "max",
  });
  assert.deepEqual(parseAgentModel("dsh:deepseek-v4-flash:xhigh"), {
    agent: "dsh",
    model: "deepseek-v4-flash",
    reasoning: "xhigh",
  });
  // The model part reaches the CLI verbatim, aliases and full names alike.
  assert.deepEqual(parseAgentModel("claude:claude-opus-5:max"), {
    agent: "claude",
    model: "claude-opus-5",
    reasoning: "max",
  });
  assert.deepEqual(
    resolveWorkerModel(
      parseEnvConfig("LIGHT_MODEL=codex:provider:model:thinking \n"),
      "light",
    ),
    { agent: "codex", model: "provider:model:thinking", reasoning: "medium" },
  );
  assert.equal(
    agentModelKey({ agent: "codex", model: "gpt-5.6:high" }),
    "codex\0gpt-5.6:high",
  );
  const parsed = parseEnvConfig(
    "CODEX_MODEL=legacy\nCODEX_REASONING_EFFORT=low\n",
  );
  assert.equal(parsed.DEFAULT_MODEL, "legacy");
  assert.equal(parsed.REASONING_EFFORT, "low");
  const rewritten = serializeEnvConfig(parsed);
  assert.match(rewritten, /^DEFAULT_MODEL=codex:legacy:low # /mu);
  assert.doesNotMatch(rewritten, /^REASONING_EFFORT=/mu);
  assert.doesNotMatch(rewritten, /CODEX_(?:MODEL|REASONING_EFFORT)/u);
  assert.throws(
    () => parseEnvConfig("LIGHT_MODEL=unknown:model\n"),
    /Unknown agent.*unknown:model/u,
  );
});

test("configuration rejects reasoning Pi does not accept", () => {
  assert.throws(
    () => parseEnvConfig("LIGHT_MODEL=pi:openai/gpt-test\nREASONING_EFFORT=ultra\n"),
    /Agent pi cannot honour reasoning=ultra/u,
  );
  assert.equal(
    parseEnvConfig("LIGHT_MODEL=pi:openai/gpt-test\nREASONING_EFFORT=xhigh\n").REASONING_EFFORT,
    "xhigh",
  );
});

test("configuration rejects reasoning Claude does not accept", () => {
  assert.throws(
    () => parseEnvConfig("LIGHT_MODEL=claude:sonnet\nREASONING_EFFORT=ultra\n"),
    /Agent claude cannot honour reasoning=ultra/u,
  );
  assert.equal(
    parseEnvConfig("LIGHT_MODEL=claude:sonnet:max\n").REASONING_EFFORT,
    "max",
  );
});

test("configuration rejects reasoning DeepSeek does not accept", () => {
  assert.throws(
    () => parseEnvConfig("LIGHT_MODEL=dsh:deepseek-v4-pro\nREASONING_EFFORT=ultra\n"),
    /Agent dsh cannot honour reasoning=ultra/u,
  );
  assert.equal(
    parseEnvConfig("LIGHT_MODEL=dsh:deepseek-v4-pro:max\n").REASONING_EFFORT,
    "max",
  );
});

test("doctor requires the commands used by GitHub code delivery", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-doctor-codex-"));
  const tools = join(root, "bin");
  await mkdir(tools);
  for (const command of ["git", "gh", "codex"]) {
    const path = join(tools, command);
    await writeFile(path, "#!/bin/sh\nprintf 'SECRET_TOKEN\n'\n");
    await chmod(path, 0o755);
  }
  const checks = await runDoctor(process.cwd(), "en", {
    ...DEFAULT_CONFIG,
    ISOLATION_PROVIDER: "none",
  }, {
    ...process.env,
    PATH: tools,
  });
  const commands = checks.filter((check) => !check.name.startsWith("$"));

  assert.deepEqual(commands.map((check) => check.name), ["git", "gh", "codex"]);
  assert.equal(commands.every((check) => check.required), true);
});

test("doctor checks only configured agents and never reports command output", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-doctor-tools-"));
  const tools = join(root, "bin");
  await mkdir(tools);
  for (const command of ["git", "gh", "pi", "which"]) {
    const path = join(tools, command);
    await writeFile(path, "#!/bin/sh\nprintf 'SECRET_TOKEN\n'\n");
    await chmod(path, 0o755);
  }
  const config = {
    ...DEFAULT_CONFIG,
    LIGHT_MODEL: "pi:cheap",
    STANDARD_MODEL: "pi:standard",
    DEEP_MODEL: "pi:deep",
    MERGER_MODEL: "pi:merge",
    ISOLATION_PROVIDER: "none" as const,
  };

  const checks = await runDoctor(process.cwd(), "en", config, {
    ...process.env,
    PATH: tools,
  });
  const required = checks.filter((check) => check.required);

  assert.deepEqual(required.map((check) => check.name), ["git", "gh", "pi"]);
  assert.equal(checks.some((check) => check.name === "$implement"), false);
  assert.equal(checks.some((check) => check.detail.includes("SECRET_TOKEN")), false);
  assert.equal(required.every((check) => check.ok), true);
});

test("doctor requires the Claude CLI only when an agent is routed to it", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-doctor-claude-"));
  const tools = join(root, "bin");
  await mkdir(tools);
  for (const command of ["git", "gh", "claude", "which"]) {
    const path = join(tools, command);
    await writeFile(path, "#!/bin/sh\nprintf 'SECRET_TOKEN\n'\n");
    await chmod(path, 0o755);
  }
  const config = {
    ...DEFAULT_CONFIG,
    LIGHT_MODEL: "claude:sonnet",
    STANDARD_MODEL: "claude:sonnet",
    DEEP_MODEL: "claude:opus",
    MERGER_MODEL: "claude:sonnet",
    ISOLATION_PROVIDER: "none" as const,
  };

  const checks = await runDoctor(process.cwd(), "en", config, {
    ...process.env,
    PATH: tools,
  });
  const required = checks.filter((check) => check.required);

  assert.deepEqual(required.map((check) => check.name), ["git", "gh", "claude"]);
  assert.equal(checks.some((check) => check.detail.includes("SECRET_TOKEN")), false);
  assert.equal(required.every((check) => check.ok), true);
});

test("doctor requires the DeepSeek Harness only when an agent is routed to dsh", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-doctor-dsh-"));
  const tools = join(root, "bin");
  await mkdir(tools);
  for (const command of ["git", "gh", "which"]) {
    const path = join(tools, command);
    await writeFile(path, "#!/bin/sh\nprintf 'SECRET_TOKEN\n'\n");
    await chmod(path, 0o755);
  }
  // `dsh --version` is read directly, unlike the other commands, so its
  // output belongs in the check detail rather than being a leak.
  await writeFile(join(tools, "dsh"), "#!/bin/sh\nprintf '0.0.0-fake\n'\n");
  await chmod(join(tools, "dsh"), 0o755);
  const config = {
    ...DEFAULT_CONFIG,
    LIGHT_MODEL: "dsh:deepseek-v4-pro",
    STANDARD_MODEL: "dsh:deepseek-v4-pro",
    DEEP_MODEL: "dsh:deepseek-v4-pro",
    MERGER_MODEL: "dsh:deepseek-v4-pro",
    ISOLATION_PROVIDER: "none" as const,
  };

  const checks = await runDoctor(process.cwd(), "en", config, {
    ...process.env,
    PATH: tools,
  });
  const commands = checks.filter((check) => !check.name.startsWith("dsh "));

  assert.deepEqual(
    commands.filter((check) => check.required).map((check) => check.name),
    ["git", "gh", "dsh"],
  );
  assert.equal(checks.some((check) => check.name === "codex"), false);
  assert.equal(checks.some((check) => check.name === "pi"), false);
  assert.equal(checks.some((check) => check.name === "claude"), false);
  // The harness is a developer preview LFI pins exactly, so both checks are
  // present even though this fake `dsh` cannot satisfy them.
  assert.equal(checks.some((check) => check.name === "dsh version"), true);
  assert.equal(checks.some((check) => check.name === "dsh profile lfi"), true);
  assert.equal(checks.some((check) => check.detail.includes("SECRET_TOKEN")), false);
  assert.equal(
    commands.filter((check) => check.required).every((check) => check.ok),
    true,
  );
});

test("doctor checks local isolation and keeps its message actionable", async () => {
  // The lighter provider is one boundary built by two mechanisms, so the check
  // it requires is the one this platform can actually answer for.
  const mechanism = resolveIsolationMechanism(DEFAULT_CONFIG.ISOLATION_PROVIDER);
  const expected = mechanism === "seatbelt" ? "sandbox-exec" : "bwrap";
  const checks = await runDoctor(process.cwd(), "en", DEFAULT_CONFIG);
  const isolation = checks.find((check) => check.name === expected);

  assert.ok(isolation);
  assert.equal(isolation.required, true);
  assert.match(isolation.detail, new RegExp(expected, "u"));
  assert.equal(
    checks.some((check) => check.name === (expected === "bwrap" ? "sandbox-exec" : "bwrap")),
    false,
  );
});

test("config rejects unsafe concurrency and invalid numeric values", () => {
  assert.throws(
    () => validateConfig({ ...DEFAULT_CONFIG, MAX_PARALLEL: 0 }),
    /MAX_PARALLEL/u,
  );
  assert.throws(
    () => validateConfig({ ...DEFAULT_CONFIG, LOG_RETENTION_DAYS: Number.NaN }),
    /LOG_RETENTION_DAYS/u,
  );
  assert.throws(
    () => parseEnvConfig("CODEX_REASONING_EFFORT=extreme\n"),
    /unsupported/u,
  );
  assert.throws(
    () => parseEnvConfig("REVIEW_ENABLED=maybe\n"),
    /REVIEW_ENABLED/u,
  );
  assert.throws(
    () => parseEnvConfig("MAX_REMEDIATION_ROUNDS=-1\n"),
    /MAX_REMEDIATION_ROUNDS/u,
  );
  assert.throws(
    () => parseEnvConfig("MAX_REMEDIATION_ROUNDS=1.5\n"),
    /MAX_REMEDIATION_ROUNDS/u,
  );
  assert.throws(
    () => parseEnvConfig("VALIDATION_RETRY_COUNT=-1\n"),
    /VALIDATION_RETRY_COUNT/u,
  );
  assert.throws(
    () => parseEnvConfig("VALIDATION_REPAIR_ATTEMPTS=1.5\n"),
    /VALIDATION_REPAIR_ATTEMPTS/u,
  );
});

test("log pruning removes expired runs but preserves active run", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-logs-"));
  const oldRun = join(root, "old");
  const activeRun = join(root, "active");
  await mkdir(oldRun);
  await mkdir(activeRun);
  await writeFile(join(oldRun, "worker.log"), "old");
  await writeFile(join(activeRun, "worker.log"), "active");
  const old = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000);
  await utimes(oldRun, old, old);

  const removed = await pruneExpiredRunLogs(root, {
    retentionDays: 3,
    activeRunName: "active",
    now: new Date(),
  });

  assert.deepEqual(removed, ["old"]);
  await assert.rejects(stat(oldRun));
  assert.equal(await readFile(join(activeRun, "worker.log"), "utf8"), "active");
});

test("log pruning removes expired flat-log sections and failure artifacts", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-flat-logs-"));
  const failures = join(root, "failures");
  await mkdir(failures);
  const taskLog = join(root, "LFI-2.log");
  await writeFile(
    taskLog,
    `
--- Run started: 2026-07-20T10:00:00.000Z; iteration: 1 ---
old command

--- Run started: 2026-07-29T10:00:00.000Z; iteration: 2 ---
new message
`,
  );
  const oldFailure = join(
    failures,
    "LFI-2--2026-07-20T10-00-00.000Z--iteration-1.jsonl.gz",
  );
  const newFailure = join(
    failures,
    "LFI-2--2026-07-29T10-00-00.000Z--iteration-2.jsonl.gz",
  );
  await writeFile(oldFailure, "old");
  await writeFile(newFailure, "new");
  await utimes(oldFailure, new Date("2026-07-20T10:00:00.000Z"), new Date("2026-07-20T10:00:00.000Z"));
  await utimes(newFailure, new Date("2026-07-29T10:00:00.000Z"), new Date("2026-07-29T10:00:00.000Z"));

  await pruneExpiredRunLogs(root, {
    retentionDays: 3,
    now: new Date("2026-07-30T12:00:00.000Z"),
  });

  const retained = await readFile(taskLog, "utf8");
  assert.doesNotMatch(retained, /old command/u);
  assert.match(retained, /new message/u);
  await assert.rejects(stat(oldFailure));
  assert.equal(await readFile(newFailure, "utf8"), "new");

  await pruneExpiredRunLogs(root, {
    retentionDays: 3,
    now: new Date("2026-08-10T12:00:00.000Z"),
  });
  await assert.rejects(stat(failures));
});

test("a log over its byte budget drops whole oldest runs and keeps the newest", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-log-size-"));
  const log = {
    directory: root,
    startedAt: "2026-07-30T10:00:00.000Z",
    iteration: 1,
    maxFileBytes: 2048,
  };
  const path = await appendRunLog(log, "integration", ["a".repeat(1500)]);
  await appendRunLog({ ...log, iteration: 2 }, "integration", ["b".repeat(1500)]);

  const retained = await readFile(path, "utf8");
  assert.doesNotMatch(retained, /a{1500}/u);
  assert.match(retained, /b{1500}/u);
  assert.equal(
    retained.split("--- Run started: ").length - 1,
    1,
  );
});

test("a newest run larger than the budget survives whole", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-log-single-"));
  const path = await appendRunLog(
    {
      directory: root,
      startedAt: "2026-07-30T10:00:00.000Z",
      iteration: 1,
      maxFileBytes: 128,
    },
    "integration",
    ["c".repeat(4000)],
  );

  assert.match(await readFile(path, "utf8"), /c{4000}/u);
});

test("log pruning trims oversized logs and expires review artifacts", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-log-artifacts-"));
  const taskLog = join(root, "integration.log");
  await writeFile(
    taskLog,
    [
      "",
      "--- Run started: 2026-07-29T10:00:00.000Z; iteration: 1 ---",
      "x".repeat(1500),
      "",
      "--- Run started: 2026-07-29T11:00:00.000Z; iteration: 2 ---",
      "y".repeat(1500),
      "",
    ].join("\n"),
  );
  const oldFindings = join(root, "lfi-2-review-findings.json");
  const oldVerdicts = join(root, "lfi-2-verification-verdicts.json");
  const newFindings = join(root, "lfi-3-review-findings.json");
  const unrelated = join(root, "notes.json");
  await writeFile(oldFindings, "[]");
  await writeFile(oldVerdicts, "[]");
  await writeFile(newFindings, "[]");
  await writeFile(unrelated, "{}");
  const old = new Date("2026-07-20T10:00:00.000Z");
  await utimes(oldFindings, old, old);
  await utimes(oldVerdicts, old, old);
  await utimes(unrelated, old, old);

  const removed = await pruneExpiredRunLogs(root, {
    retentionDays: 3,
    maxFileBytes: 2048,
    now: new Date("2026-07-30T12:00:00.000Z"),
  });

  const retained = await readFile(taskLog, "utf8");
  assert.doesNotMatch(retained, /x{1500}/u);
  assert.match(retained, /y{1500}/u);
  assert.deepEqual(removed, [
    "lfi-2-review-findings.json",
    "lfi-2-verification-verdicts.json",
  ]);
  assert.equal(await readFile(newFindings, "utf8"), "[]");
  assert.equal(await readFile(unrelated, "utf8"), "{}");
});

test("a size ceiling still applies when retention keeps runs forever", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-log-forever-"));
  const taskLog = join(root, "integration.log");
  await writeFile(
    taskLog,
    [
      "",
      "--- Run started: 2020-01-01T10:00:00.000Z; iteration: 1 ---",
      "x".repeat(1500),
      "",
      "--- Run started: 2026-07-29T11:00:00.000Z; iteration: 2 ---",
      "y".repeat(1500),
      "",
    ].join("\n"),
  );
  const findings = join(root, "lfi-2-review-findings.json");
  await writeFile(findings, "[]");
  const old = new Date("2020-01-01T10:00:00.000Z");
  await utimes(findings, old, old);

  const removed = await pruneExpiredRunLogs(root, {
    retentionDays: 0,
    maxFileBytes: 2048,
    now: new Date("2026-07-30T12:00:00.000Z"),
  });

  const retained = await readFile(taskLog, "utf8");
  assert.doesNotMatch(retained, /x{1500}/u);
  assert.match(retained, /y{1500}/u);
  assert.deepEqual(removed, []);
  assert.equal(await readFile(findings, "utf8"), "[]");
});

test("init creates an ignored, runnable project configuration from detected defaults", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-init-"));
  const bin = join(root, "bin");
  const ghMarker = join(root, "gh-called");
  await mkdir(bin);
  await writeFile(
    join(bin, "gh"),
    `#!/bin/sh
printf '%s\n' "$*" > "${ghMarker}"
printf '%s\n' '{"nameWithOwner":"acme/widgets","defaultBranchRef":{"name":"trunk"}}'
`,
  );
  await chmod(join(bin, "gh"), 0o755);
  await runCommand("git", ["init", "-b", "main"], { cwd: root });
  await runCommand(
    "git",
    ["remote", "add", "origin", "https://github.com/acme/widgets.git"],
    { cwd: root },
  );
  await writeFile(join(root, "pnpm-lock.yaml"), "");
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ scripts: { "validate:all": "node validate.js" } }),
  );
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath}`;
  try {
    const result = await initializeProject({
      cwd: root,
      language: "en",
      retentionDays: 7,
      yes: true,
      model: "gpt-test",
      reasoning: "high",
    });
    assert.equal(result, "created");
  } finally {
    process.env.PATH = previousPath;
  }

  const config = parseEnvConfig(
    await readFile(join(root, ".lfi", "config.env"), "utf8"),
  );
  assert.match(
    await readFile(join(root, ".lfi", "config.env"), "utf8"),
    /# Agent and model routing/u,
  );
  assert.equal(config.BASE_BRANCH, "trunk");
  assert.equal(config.DEFAULT_MODEL, "codex:gpt-test:high");
  assert.equal(config.LIGHT_MODEL, "codex:gpt-test:high");
  assert.equal(config.STANDARD_MODEL, "codex:gpt-test:high");
  assert.equal(config.DEEP_MODEL, "codex:gpt-test:high");
  assert.equal(resolveWorkerModel(config, "light").reasoning, "high");
  assert.equal(config.LOG_RETENTION_DAYS, 7);
  assert.equal(config.VALIDATE_COMMAND, "pnpm validate:all");
  assert.equal(config.WORKTREE_SETUP_COMMAND, "pnpm install --frozen-lockfile");
  const gitignore = await readFile(join(root, ".gitignore"), "utf8");
  assert.match(gitignore, /^\.lfi\/\*$/mu);
  assert.doesNotMatch(gitignore, /!\.lfi\/tasks/u);
  const defaultTemplates = {
    "task.md": defaultTaskPrompt("en"),
    "review.md": defaultReviewPrompt("en"),
    "remediation.md": defaultRemediationPrompt("en"),
    "re-review.md": defaultReReviewPrompt("en"),
    "merge.md": defaultMergePrompt("en"),
  };
  for (const [filename, defaultTemplate] of Object.entries(defaultTemplates)) {
    const template = await readFile(join(root, ".lfi", "prompts", filename), "utf8");
    assert.equal(template, defaultTemplate);
    assert.doesNotMatch(template, /<lfi:completion>|Findings file:/u);
  }
  const stock = await loadPromptTemplates(join(root, "missing-lfi"), "en");
  const initialized = await loadPromptTemplates(join(root, ".lfi"), "en");
  assert.deepEqual(
    Object.fromEntries(Object.entries(initialized).map(([phase, template]) => [phase, template.content])),
    Object.fromEntries(Object.entries(stock).map(([phase, template]) => [phase, template.content])),
  );
  const workerDockerfile = await readFile(join(root, "Dockerfile.lfi"), "utf8");
  assert.match(workerDockerfile, /belongs to your project/u);
  assert.match(workerDockerfile, /must end as root/u);
  assert.match(workerDockerfile, /Agent CLI tooling is supplied by LFI/u);
  const trackerGuide = await readFile(
    join(root, "docs", "agents", "issue-tracker.md"),
    "utf8",
  );
  assert.match(trackerGuide, /Type: spec/u);
  assert.match(trackerGuide, /Type: task/u);
  assert.match(trackerGuide, /Tier: light/u);
  assert.match(trackerGuide, /missing `Type:` line is an error/u);
  assert.match(trackerGuide, /## Wayfinding operations/u);
  assert.match(trackerGuide, /\.scratch\/<effort-slug>\/\[STATUS\] LFI-N — map-<slug>\.md/u);
  assert.match(trackerGuide, /\.scratch\/<effort-slug>\/issues\/\[STATUS\] LFI-N — <slug>\.md/u);
  assert.match(trackerGuide, /<!-- lfi:tracker-contract -->/u);
  assert.doesNotMatch(trackerGuide, /GitHub Issues|lfi:(?:spec|task|tier)/u);
  assert.match(await readFile(ghMarker, "utf8"), /repo view/u);
  const agentInstructions = await readFile(join(root, "AGENTS.md"), "utf8");
  assert.match(agentInstructions, /LFI Local Markdown/u);
  assert.equal((agentInstructions.match(/lfi:agent-tracker:begin/gu) ?? []).length, 1);
});

test("init preserves customized prompt templates when it runs again", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-init-prompts-"));
  const lfiRoot = join(root, ".lfi");
  await mkdir(lfiRoot, { recursive: true });
  await writeFile(join(lfiRoot, "config.env"), serializeEnvConfig(DEFAULT_CONFIG));
  await mkdir(join(lfiRoot, "prompts"));
  await writeFile(join(lfiRoot, "prompts", "review.md"), "Customized review.\n");

  assert.equal(
    await initializeProject({ cwd: root, language: "ru", retentionDays: 3, yes: true }),
    "exists",
  );

  assert.equal(
    await readFile(join(lfiRoot, "prompts", "review.md"), "utf8"),
    "Customized review.\n",
  );
  assert.equal(
    await readFile(join(lfiRoot, "prompts", "task.md"), "utf8"),
    defaultTaskPrompt("ru"),
  );
  assert.equal(
    await readFile(join(lfiRoot, "prompts", "remediation.md"), "utf8"),
    defaultRemediationPrompt("ru"),
  );
  assert.equal(
    await readFile(join(lfiRoot, "prompts", "re-review.md"), "utf8"),
    defaultReReviewPrompt("ru"),
  );
  assert.equal(
    await readFile(join(lfiRoot, "prompts", "merge.md"), "utf8"),
    defaultMergePrompt("ru"),
  );
});

test("tracker contract upgrades preserve text around the legacy marker", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-guide-upgrade-"));
  const directory = join(root, "docs", "agents");
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "issue-tracker.md"),
    `User preface.

<!-- lfi:tracker-contract -->
# Issue tracker: LFI

Old managed contract. Specifications are never executable.

User appendix.
`,
  );
  await writeFile(join(root, "AGENTS.md"), "User agent instructions.\n");

  await configureTrackerContract(root, "en");
  const guide = await readFile(join(directory, "issue-tracker.md"), "utf8");
  assert.match(guide, /^User preface\./u);
  assert.match(guide, /User appendix\.\s*$/u);
  assert.match(guide, /lfi:tracker-contract:begin/u);

  await configureTrackerContract(root, "en");
  const agents = await readFile(join(root, "AGENTS.md"), "utf8");
  assert.match(agents, /^User agent instructions\./u);
  assert.match(agents, /LFI Local Markdown/u);
  assert.equal((agents.match(/lfi:agent-tracker:begin/gu) ?? []).length, 1);
  assert.doesNotMatch(agents, /Tasks and specs use GitHub Issues/u);
});

test("tracker contract replaces a previous managed block with the scratch-hosted layout", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-guide-managed-upgrade-"));
  const directory = join(root, "docs", "agents");
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "issue-tracker.md"),
    `User preface.

<!-- lfi:tracker-contract:begin -->
<!-- lfi:tracker-contract -->
# Issue tracker: LFI

Specifications are flat files in \`.lfi/specs/\`; completed tasks move to
\`.lfi/tasks/completed/\`.
<!-- lfi:tracker-contract:end -->

User appendix.
`,
  );

  await configureTrackerContract(root, "en");

  const guide = await readFile(join(directory, "issue-tracker.md"), "utf8");
  assert.equal((guide.match(/lfi:tracker-contract:begin/gu) ?? []).length, 1);
  assert.match(guide, /\.scratch\/<feature-slug>\//u);
  assert.match(guide, /\.scratch\/<feature-slug>\/issues\//u);
  assert.match(guide, /without a specification.*\.scratch\//su);
  assert.doesNotMatch(guide, /\.lfi\/(?:specs|tasks)/u);
  assert.match(guide, /^User preface\./u);
  assert.match(guide, /User appendix\.\s*$/u);
});

test("init uses GitHub only for repository detection and tracks tasks locally", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-local-init-"));
  const bin = join(root, "bin");
  await mkdir(bin);
  const ghMarker = join(root, "gh-called");
  await writeFile(
    join(bin, "gh"),
    `#!/bin/sh
printf '%s\n' "$*" > '${ghMarker}'
printf '%s\n' '{"nameWithOwner":"acme/widgets","defaultBranchRef":{"name":"main"}}'
`,
  );
  await chmod(join(bin, "gh"), 0o755);
  await runCommand("git", ["init", "-b", "main"], { cwd: root });
  await runCommand(
    "git",
    ["remote", "add", "origin", "https://github.com/acme/widgets.git"],
    { cwd: root },
  );
  await mkdir(join(root, "docs", "agents"), { recursive: true });
  await writeFile(join(root, ".gitignore"), "# custom\n\nbuild/\n");
  await writeFile(
    join(root, "docs", "agents", "issue-tracker.md"),
    "custom tracker guide\n",
  );
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath}`;
  try {
    await writeFile(join(root, "package.json"), JSON.stringify({ scripts: {} }));
    await initializeProject({
      cwd: root,
      language: "ru",
      retentionDays: 3,
      yes: true,
    });
  } finally {
    process.env.PATH = previousPath;
  }

  const config = parseEnvConfig(
    await readFile(join(root, ".lfi", "config.env"), "utf8"),
  );
  assert.match(
    await readFile(join(root, ".lfi", "config.env"), "utf8"),
    /# Маршрутизация агентов и моделей/u,
  );
  assert.equal(config.BASE_BRANCH, "main");
  assert.equal(config.LIGHT_MODEL, "");
  assert.equal(config.STANDARD_MODEL, "");
  assert.equal(config.DEEP_MODEL, "");
  assert.equal(await stat(join(root, ".scratch")).then((item) => item.isDirectory()), true);
  await assert.rejects(stat(join(root, ".lfi", "tasks")));
  await assert.rejects(stat(join(root, ".lfi", "specs")));
  const gitignore = await readFile(join(root, ".gitignore"), "utf8");
  assert.match(gitignore, /^# custom\n\nbuild\//u);
  assert.match(gitignore, /\.lfi\/\*/u);
  assert.doesNotMatch(gitignore, /!\.lfi\/(?:specs|tasks)/u);

  await writeFile(
    join(root, ".gitignore"),
    `# custom

build/
# LFI local tracker: begin
.lfi/*
!.lfi/tasks/
!.lfi/tasks/*.md
!.lfi/tasks/completed/
!.lfi/tasks/completed/*.md
!.lfi/specs/
!.lfi/specs/*.md
# LFI local tracker: end
`,
  );
  assert.equal(
    await initializeProject({
      cwd: root,
      language: "ru",
      retentionDays: 3,
      yes: true,
    }),
    "exists",
  );
  const upgradedGitignore = await readFile(join(root, ".gitignore"), "utf8");
  assert.match(upgradedGitignore, /\.lfi\/\*/u);
  assert.doesNotMatch(upgradedGitignore, /!\.lfi\/(?:specs|tasks)/u);
  const localGuide = await readFile(
    join(root, "docs", "agents", "issue-tracker.md"),
    "utf8",
  );
  assert.match(localGuide, /^custom tracker guide/mu);
  assert.match(localGuide, /\.scratch\/<feature-slug>\//u);
  assert.doesNotMatch(localGuide, /\.lfi\/(?:specs|tasks)/u);
  assert.doesNotMatch(localGuide, /GitHub Issues|lfi:(?:spec|task|tier)/u);
  assert.match(localGuide, /Tier: standard/u);
  assert.doesNotMatch(localGuide, /ready-for-agent|model:sol/u);
  assert.match(await readFile(join(root, "AGENTS.md"), "utf8"), /Трекер задач/u);
  assert.match(await readFile(ghMarker, "utf8"), /repo view/u);
});

test("init falls back to local repository metadata when no git remote exists", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-init-without-remote-"));
  const bin = join(root, "bin");
  const ghMarker = join(root, "gh-called");
  await mkdir(bin);
  await writeFile(
    join(bin, "gh"),
    `#!/bin/sh
printf '%s\n' "$*" > '${ghMarker}'
exit 1
`,
  );
  await chmod(join(bin, "gh"), 0o755);
  await runCommand("git", ["init", "-b", "local-main"], { cwd: root });

  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath}`;
  try {
    await initializeProject({
      cwd: root,
      language: "en",
      retentionDays: 3,
      yes: true,
    });
  } finally {
    process.env.PATH = previousPath;
  }

  const config = parseEnvConfig(
    await readFile(join(root, ".lfi", "config.env"), "utf8"),
  );
  assert.equal(config.BASE_BRANCH, "local-main");
  await assert.rejects(stat(ghMarker));
});

test("doctor looks for skills under LFI_SKILL_ROOT when it is set", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-doctor-skill-root-"));
  const tools = join(root, "bin");
  const skills = join(root, "skills");
  await mkdir(tools);
  for (const command of ["git", "gh", "codex"]) {
    const path = join(tools, command);
    await writeFile(path, "#!/bin/sh\nexit 0\n");
    await chmod(path, 0o755);
  }
  await mkdir(join(skills, "implement", "agents"), { recursive: true });
  await writeFile(join(skills, "implement", "SKILL.md"), "---\nname: implement\n---\n");
  await writeFile(join(skills, "implement", "agents", "openai.yaml"), "name: implement\n");
  const original = process.env.LFI_SKILL_ROOT;
  process.env.LFI_SKILL_ROOT = skills;
  let checks;
  try {
    checks = await runDoctor(process.cwd(), "en", {
      ...DEFAULT_CONFIG,
      ISOLATION_PROVIDER: "none",
    }, { ...process.env, PATH: tools });
  } finally {
    if (original === undefined) delete process.env.LFI_SKILL_ROOT;
    else process.env.LFI_SKILL_ROOT = original;
  }

  // Only the skill installed under the override is found, and the check names
  // that directory rather than the default ~/.agents/skills.
  const implement = checks.find((check) => check.name === "$implement");
  assert.equal(implement?.ok, true);
  assert.equal(implement?.detail, join(skills, "implement"));
  assert.equal(checks.find((check) => check.name === "$tdd")?.ok, false);
});

test("tracker archiving is off until the threshold is configured", () => {
  const serialized = serializeEnvConfig(DEFAULT_CONFIG);

  assert.equal(DEFAULT_CONFIG.TRACKER_ARCHIVE_DAYS, 0);
  assert.ok(
    serialized.indexOf("LOG_MAX_FILE_MB=") <
      serialized.indexOf("TRACKER_ARCHIVE_DAYS="),
  );
  assert.equal(parseEnvConfig("TRACKER_ARCHIVE_DAYS=14\n").TRACKER_ARCHIVE_DAYS, 14);
  assert.equal(
    parseEnvConfig(serializeEnvConfig({ ...DEFAULT_CONFIG, TRACKER_ARCHIVE_DAYS: 14 }))
      .TRACKER_ARCHIVE_DAYS,
    14,
  );
  assert.throws(
    () => parseEnvConfig("TRACKER_ARCHIVE_DAYS=-1\n"),
    /TRACKER_ARCHIVE_DAYS/u,
  );
  assert.throws(
    () => parseEnvConfig("TRACKER_ARCHIVE_DAYS=fortnight\n"),
    /TRACKER_ARCHIVE_DAYS/u,
  );
});
