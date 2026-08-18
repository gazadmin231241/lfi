import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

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

