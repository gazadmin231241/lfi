import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile } from "node:fs/promises";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { readAgentEvent, runAgent } from "../src/agent-provider.js";
import { emptyUsage } from "../src/run-metrics.js";

const completionInstruction = `End your response with this block:
<lfi:completion>
{"status":"completed","summary":"Describe the result."}
</lfi:completion>`;

const usageOf = (agent: "codex" | "pi" | "claude" | "dsh", event: unknown) =>
  readAgentEvent(agent, JSON.stringify(event)).usage;

test("Claude usage separates fresh input from cache reads and writes", () => {
  assert.deepEqual(
    usageOf("claude", {
      type: "result",
      usage: {
        input_tokens: 60,
        output_tokens: 11_786,
        cache_read_input_tokens: 182_340,
        cache_creation_input_tokens: 12_010,
      },
    }),
    {
      uncachedInput: 60,
      cacheRead: 182_340,
      cacheWrite: 12_010,
      output: 11_786,
    },
  );
});

test("Claude usage leaves an unreported cache bucket unknown", () => {
  assert.deepEqual(
    usageOf("claude", {
      type: "result",
      usage: { input_tokens: 120, output_tokens: 34 },
    }),
    { ...emptyUsage, uncachedInput: 120, output: 34 },
  );
});

test("Codex usage subtracts its cache buckets out of the prompt total", () => {
  assert.deepEqual(
    usageOf("codex", {
      type: "turn.completed",
      usage: {
        input_tokens: 194_410,
        cached_input_tokens: 182_340,
        cache_write_input_tokens: 12_010,
        output_tokens: 11_786,
      },
    }),
    {
      uncachedInput: 60,
      cacheRead: 182_340,
      cacheWrite: 12_010,
      output: 11_786,
    },
  );
});

test("Codex usage without cache fields keeps the prompt total as fresh input", () => {
  assert.deepEqual(
    usageOf("codex", {
      type: "turn.completed",
      usage: { input_tokens: 120, output_tokens: 34 },
    }),
    { ...emptyUsage, uncachedInput: 120, output: 34 },
  );
});

test("dsh usage reads the disjoint buckets of an assistant message", () => {
  assert.deepEqual(
    usageOf("dsh", {
      type: "assistant/message",
      data: {
        message: { role: "assistant", content: [] },
        usage: {
          inputTokens: 60,
          outputTokens: 11_786,
          cacheReadTokens: 182_340,
          cacheWriteTokens: 12_010,
        },
      },
    }),
    {
      uncachedInput: 60,
      cacheRead: 182_340,
      cacheWrite: 12_010,
      output: 11_786,
    },
  );
});

test("dsh usage without cache fields keeps them unknown", () => {
  assert.deepEqual(
    usageOf("dsh", {
      type: "assistant/message",
      data: {
        message: { role: "assistant", content: [] },
        usage: { inputTokens: 120, outputTokens: 34 },
      },
    }),
    { ...emptyUsage, uncachedInput: 120, output: 34 },
  );
});

test("pi usage rides on the assistant message it belongs to", () => {
  assert.deepEqual(
    usageOf("pi", {
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Done." }],
        usage: {
          input: 60,
          output: 11_786,
          cacheRead: 182_340,
          cacheWrite: 12_010,
        },
      },
    }),
    {
      uncachedInput: 60,
      cacheRead: 182_340,
      cacheWrite: 12_010,
      output: 11_786,
    },
  );
});

test("pi usage without cache fields keeps them unknown", () => {
  assert.deepEqual(
    usageOf("pi", {
      type: "message_end",
      message: {
        role: "assistant",
        content: [],
        usage: { input: 120, output: 34 },
      },
    }),
    { ...emptyUsage, uncachedInput: 120, output: 34 },
  );
});

test("An event that carries no usage reports none", () => {
  assert.equal(
    usageOf("claude", { type: "assistant", message: { role: "assistant", content: [] } }),
    undefined,
  );
  assert.equal(usageOf("codex", { type: "turn.started" }), undefined);
  assert.equal(readAgentEvent("pi", "not json at all").usage, undefined);
  assert.deepEqual(readAgentEvent("pi", "not json at all").summaries, []);
});

test("A usage event without a usage object reports nothing rather than zeros", () => {
  assert.equal(usageOf("claude", { type: "result" }), undefined);
  assert.equal(usageOf("codex", { type: "turn.completed" }), undefined);
});

test("runAgent keeps only the newest total of a provider that reports cumulatively", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-usage-claude-"));
  const bin = join(root, "bin");
  const logs = join(root, "logs");
  await mkdir(bin, { recursive: true });
  const claude = join(bin, "claude");
  const result = (input: number, output: number): string =>
    JSON.stringify({
      type: "result",
      usage: {
        input_tokens: input,
        output_tokens: output,
        cache_read_input_tokens: input * 10,
        cache_creation_input_tokens: 5,
      },
    });
  await writeFile(
    claude,
    `#!/bin/sh
cat >/dev/null
printf '%s\\n' '${JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [{
          type: "text",
          text: '<lfi:completion>\n{"status":"completed","summary":"Done."}\n</lfi:completion>',
        }],
      },
    })}'
printf '%s\\n' '${result(10, 1)}'
printf '%s\\n' '${result(30, 4)}'
exit 0
`,
  );
  await chmod(claude, 0o755);

  const originalPath = process.env.PATH;
  const originalLog = console.log;
  process.env.PATH = `${bin}:${originalPath ?? ""}`;
  console.log = () => {};
  try {
    const run = await runAgent({
      agent: "claude",
      cwd: root,
      prompt: completionInstruction,
      model: "sonnet",
      reasoning: "medium",
      gitDirectory: root,
      log: { directory: logs, startedAt: "2026-08-21T13:44:12.749Z", iteration: 1 },
      logName: "LFI-A2",
      idleTimeoutMinutes: 1,
      isolationProvider: "none",
      prefix: "lfi-a2",
      language: "en",
      completionGraceMs: 200,
    });
    assert.deepEqual(run.usage, {
      uncachedInput: 30,
      cacheRead: 300,
      cacheWrite: 5,
      output: 4,
    });
    assert.equal(run.totalInputTokens, 335);
  } finally {
    console.log = originalLog;
    process.env.PATH = originalPath;
  }
});

const runFakePi = async (): Promise<{
  taskLog: string;
  result: Awaited<ReturnType<typeof runAgent>>;
}> => {
  const root = await mkdtemp(join(tmpdir(), "lfi-usage-"));
  const bin = join(root, "bin");
  const logs = join(root, "logs");
  await mkdir(bin, { recursive: true });
  const pi = join(bin, "pi");
  const message = (text: string, usage: Record<string, number>): string =>
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text }], usage },
    });
  await writeFile(
    pi,
    `#!/bin/sh
cat >/dev/null
printf '%s\\n' '${message("Working.", {
      input: 40,
      output: 200,
      cacheRead: 10_000,
      cacheWrite: 2000,
    })}'
printf '%s\\n' '${message(
      '<lfi:completion>\n{"status":"completed","summary":"Done."}\n</lfi:completion>',
      { input: 20, output: 300, cacheRead: 30_000, cacheWrite: 10 },
    )}'
exit 0
`,
  );
  await chmod(pi, 0o755);

  const originalPath = process.env.PATH;
  const originalLog = console.log;
  process.env.PATH = `${bin}:${originalPath ?? ""}`;
  console.log = () => {};
  try {
    const result = await runAgent({
      agent: "pi",
      cwd: root,
      prompt: completionInstruction,
      model: "test-model",
      reasoning: "medium",
      gitDirectory: root,
      log: { directory: logs, startedAt: "2026-08-21T13:44:12.749Z", iteration: 1 },
      logName: "LFI-A1",
      idleTimeoutMinutes: 1,
      isolationProvider: "none",
      prefix: "lfi-a1",
      language: "en",
    });
    return { result, taskLog: await readFile(join(logs, "LFI-A1.log"), "utf8") };
  } finally {
    console.log = originalLog;
    process.env.PATH = originalPath;
  }
};

test("runAgent sums the usage of every model call in one invocation", async () => {
  const { result, taskLog } = await runFakePi();
  assert.equal(result.status, "completed");
  assert.deepEqual(result.usage, {
    uncachedInput: 60,
    cacheRead: 40_000,
    cacheWrite: 2010,
    output: 500,
  });
  assert.equal(result.totalInputTokens, 42_070);
  assert.equal(typeof result.durationMs, "number");
  assert.equal(result.durationMs >= 0, true);
  assert.match(
    taskLog,
    /usage input=40 output=200 cache_read=10000 cache_write=2000 total_in=12040/u,
  );
  assert.match(
    taskLog,
    /usage_total input=60 output=500 cache_read=40000 cache_write=2010 total_in=42070 duration=\d+s/u,
  );
});
