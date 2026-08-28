import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_CONFIG, serializeEnvConfig } from "../src/config.js";
import { serializeTrackerDocument } from "../src/local-tracker.js";
import { runCommand } from "../src/process.js";

const cliPath = join(process.cwd(), "src", "cli.ts");
const tsxPath = join(process.cwd(), "node_modules", ".bin", "tsx");

test("init command outputs onboarding next steps only when project is newly created", async () => {
  for (const [language, createdTitle, nextPrefix] of [
    ["en", "LFI initialized.", "Next:"],
    ["ru", "LFI инициализирован.", "Далее:"],
  ] as const) {
    const cwd = await mkdtemp(join(tmpdir(), "lfi-cli-init-"));
    await runCommand("git", ["init", "-b", "main"], { cwd });

    const initialRun = await runCommand(
      tsxPath,
      [cliPath, "--lang", language, "init", "--yes"],
      { cwd, env: { ...process.env, XDG_CONFIG_HOME: cwd } },
    );

    assert.equal(initialRun.exitCode, 0, `initialRun stderr: ${initialRun.stderr}`);
    assert.match(initialRun.stdout, new RegExp(createdTitle, "u"));
    assert.match(initialRun.stdout, new RegExp(`^${nextPrefix} codex login`, "mu"));

    const subsequentRun = await runCommand(
      tsxPath,
      [cliPath, "--lang", language, "init", "--yes"],
      { cwd, env: { ...process.env, XDG_CONFIG_HOME: cwd } },
    );

    assert.equal(subsequentRun.exitCode, 0, `subsequentRun stderr: ${subsequentRun.stderr}`);
    assert.equal(subsequentRun.stdout.trim(), "");
  }
});

test("CLI terminates with exit code on completion", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lfi-cli-exit-"));
  await runCommand("git", ["init", "-b", "main"], { cwd });

  const result = await runCommand(
    tsxPath,
    [cliPath, "--version"],
    { cwd, env: { ...process.env, XDG_CONFIG_HOME: cwd } },
  );
  assert.equal(result.exitCode, 0);
});


test("run takes --archive-days as a value and refuses a negative threshold", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lfi-cli-archive-days-"));
  await mkdir(join(cwd, ".lfi"), { recursive: true });
  await mkdir(join(cwd, ".scratch"), { recursive: true });
  await writeFile(
    join(cwd, ".lfi", "config.env"),
    serializeEnvConfig(DEFAULT_CONFIG),
  );
  const taskPath = join(cwd, ".scratch", "[READY] LFI-7 — do-the-thing.md");
  await writeFile(
    taskPath,
    serializeTrackerDocument({
      id: "LFI-7",
      number: 7,
      type: "task",
      title: "Do the thing",
      status: "ready",
      blockedBy: [],
      body: "Build it.\n",
      path: taskPath,
    }),
  );
  const env = { ...process.env, XDG_CONFIG_HOME: cwd };

  const plan = await runCommand(
    tsxPath,
    [cliPath, "--lang", "en", "run", "--archive-days", "14", "--dry-run"],
    { cwd, env },
  );

  assert.equal(plan.exitCode, 0, `plan stderr: ${plan.stderr}`);
  assert.match(plan.stdout, /Runnable: LFI-7 Do the thing/u);

  const refused = await runCommand(
    tsxPath,
    [cliPath, "--lang", "en", "run", "--archive-days", "-1", "--dry-run"],
    { cwd, env },
  );

  assert.equal(refused.exitCode, 1);
  assert.match(refused.stderr, /--archive-days/u);
});
