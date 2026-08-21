import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_CONFIG, serializeEnvConfig, type LfiConfig } from "../src/config.js";
import { askAdvanced, runAdvancedSettingsMenu } from "../src/init.js";

const baseConfig: LfiConfig = {
  ...DEFAULT_CONFIG,
  BASE_BRANCH: "main",
  VALIDATE_COMMAND: "pnpm check",
  WORKTREE_SETUP_COMMAND: "pnpm install",
  MAX_PARALLEL: 3,
  MAX_STAGES: 10,
  IDLE_TIMEOUT_MINUTES: 20,
  ISOLATION_PROVIDER: "local",
};

/**
 * Feeds answers one at a time: readline drops buffered lines between questions
 * on a non-TTY stream, the same way a real user types them one by one.
 */
const run = async (answers: readonly string[], language: "en" | "ru" = "en") => {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const promise = askAdvanced(baseConfig, language, { input, output });
  void (async () => {
    for (const answer of answers) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      input.write(`${answer}\n`);
    }
  })();
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error("askAdvanced did not finish")), 5_000).unref(),
  );
  return Promise.race([promise, timeout]);
};

test("an empty answer keeps the current value of that setting", async () => {
  const config = await run(["", "", "", "", "", "", "", ""]);
  assert.deepEqual(config, baseConfig);
});

test("answered fields are applied and skipped ones are untouched", async () => {
  const config = await run(["develop", "", "", "", "5", "", "", ""]);
  assert.equal(config.BASE_BRANCH, "develop");
  assert.equal(config.MAX_PARALLEL, 5);
  assert.equal(config.VALIDATE_COMMAND, "pnpm check");
  assert.equal(config.MAX_STAGES, 10);
});

test('"-" clears a value that an empty answer cannot clear', async () => {
  const config = await run(["", "-", "", "", "", "", "", ""]);
  assert.equal(config.VALIDATE_COMMAND, "");
  assert.equal(config.BASE_BRANCH, "main");
});

test('"q" stops the survey and keeps every remaining setting', async () => {
  const config = await run(["develop", "q"]);
  assert.equal(config.BASE_BRANCH, "develop");
  assert.deepEqual({ ...config, BASE_BRANCH: "main" }, baseConfig);
});

test("a non-numeric answer is re-asked instead of writing NaN", async () => {
  const config = await run(["", "", "", "", "много", "-4", "4", "", "", ""]);
  assert.equal(config.MAX_PARALLEL, 4);
  assert.equal(Number.isFinite(config.MAX_PARALLEL), true);
});

test("an invalid isolation provider is re-asked instead of throwing", async () => {
  const config = await run(["", "", "", "", "", "", "", "docker", "none"]);
  assert.equal(config.ISOLATION_PROVIDER, "none");
});

test("stopping at the isolation question keeps the stored provider", async () => {
  const config = await run(["", "", "", "", "", "", "", "q"], "ru");
  assert.equal(config.ISOLATION_PROVIDER, "local");
});

test("runAdvancedSettingsMenu returns on Esc without modifications", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-adv-test-"));
  const configPath = join(root, "config.env");
  await writeFile(configPath, serializeEnvConfig(baseConfig, "en"));

  const input = new PassThrough() as unknown as NodeJS.ReadStream;
  const output = new PassThrough() as unknown as NodeJS.WriteStream;
  (output as any).resume?.();

  const promise = runAdvancedSettingsMenu({
    config: baseConfig,
    configPath,
    language: "en",
    io: { input, output },
  });

  await new Promise((resolve) => setTimeout(resolve, 10));
  // Send Esc to cancel menu
  (input as any).write("\x1b");

  const result = await promise;
  assert.deepEqual(result, baseConfig);
});

test("runAdvancedSettingsMenu modifies single field and saves to disk immediately", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-adv-test-"));
  const configPath = join(root, "config.env");
  await writeFile(configPath, serializeEnvConfig(baseConfig, "en"));

  const input = new PassThrough() as unknown as NodeJS.ReadStream;
  const output = new PassThrough() as unknown as NodeJS.WriteStream;
  (output as any).resume?.();

  const promise = runAdvancedSettingsMenu({
    config: baseConfig,
    configPath,
    language: "en",
    io: { input, output },
  });

  await new Promise((resolve) => setTimeout(resolve, 10));
  // Press Enter on item 0 (Base branch)
  (input as any).write("\r");

  await new Promise((resolve) => setTimeout(resolve, 20));
  // Type new branch and Enter
  (input as any).write("feature-branch\n");

  await new Promise((resolve) => setTimeout(resolve, 20));
  // Press Esc to exit menu
  (input as any).write("\x1b");

  const result = await promise;
  assert.equal(result.BASE_BRANCH, "feature-branch");

  const written = await readFile(configPath, "utf-8");
  assert.match(written, /BASE_BRANCH=feature-branch/);
});
