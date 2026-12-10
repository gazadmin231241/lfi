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

test("id next reserves consecutive LFI IDs and check validates staged tracker changes", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lfi-cli-id-check-"));
  const git = async (...args: string[]) => {
    const result = await runCommand("git", args, { cwd });
    assert.equal(result.exitCode, 0, result.stderr);
  };
  await git("init", "-b", "main");
  await git("config", "user.name", "LFI Test");
  await git("config", "user.email", "lfi@example.test");
  await mkdir(join(cwd, ".scratch"), { recursive: true });
  await writeFile(
    join(cwd, ".scratch", "[DONE] LFI-4 — seed.md"),
    "Type: task\nBlocked by: None\nTier: light\n\nSeed.\n",
  );
  await git("add", ".");
  await git("commit", "-m", "docs: seed");

  const env = { ...process.env, XDG_CONFIG_HOME: cwd };

  const single = await runCommand(tsxPath, [cliPath, "id", "next"], { cwd, env });
  assert.equal(single.exitCode, 0, single.stderr);
  assert.equal(single.stdout.trim(), "LFI-5");

  const batch = await runCommand(tsxPath, [cliPath, "id", "next", "3"], { cwd, env });
  assert.equal(batch.exitCode, 0, batch.stderr);
  assert.deepEqual(batch.stdout.trim().split("\n"), ["LFI-6", "LFI-7", "LFI-8"]);

  const invalidCount = await runCommand(tsxPath, [cliPath, "id", "next", "0"], { cwd, env });
  assert.equal(invalidCount.exitCode, 1);

  const negativeCount = await runCommand(tsxPath, [cliPath, "id", "next", "-3"], { cwd, env });
  assert.equal(negativeCount.exitCode, 1);

  // Stage a valid new doc using one of the allocated IDs.
  await writeFile(
    join(cwd, ".scratch", "[READY] LFI-5 — valid.md"),
    "Type: task\nBlocked by: None\nTier: light\n\nValid.\n",
  );
  await git("add", ".scratch");
  const validCheck = await runCommand(tsxPath, [cliPath, "--lang", "en", "check", "--staged"], { cwd, env });
  assert.equal(validCheck.exitCode, 0, validCheck.stderr);

  // Stage a duplicate ID colliding with LFI-4.
  await writeFile(
    join(cwd, ".scratch", "[READY] LFI-4 — duplicate.md"),
    "Type: task\nBlocked by: None\nTier: light\n\nDuplicate.\n",
  );
  await git("add", ".scratch");
  const badCheck = await runCommand(tsxPath, [cliPath, "--lang", "ru", "check", "--staged"], { cwd, env });
  assert.equal(badCheck.exitCode, 1);
  assert.match(badCheck.stderr, /LFI-4/u);
  assert.match(badCheck.stderr, /lfi id next/u);
});
