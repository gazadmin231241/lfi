import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runAgent } from "../src/agent-provider.js";

const completionInstruction = `End your response with this block:
<lfi:completion>
{"status":"completed","summary":"Describe the result."}
</lfi:completion>`;

const message = (text: string): string =>
  `printf '%s\\n' '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"${text}"}]}}'`;

const completionMessage = message(
  '<lfi:completion>\\n{\\"status\\":\\"completed\\",\\"summary\\":\\"Done.\\"}\\n</lfi:completion>',
);

const usageMessage = (output: number): string =>
  `printf '%s\\n' '{"type":"result","usage":{"input_tokens":1,"output_tokens":${output}}}'`;

/**
 * Runs a fake claude whose turns are scripted: `turns[n]` is the shell body of
 * the n-th invocation, so a first turn can end without a completion block and
 * the next one can answer differently.
 */
const runScriptedClaude = async (
  turns: readonly string[],
): Promise<{
  result: Awaited<ReturnType<typeof runAgent>>;
  prompts: string[];
  terminal: string[];
}> => {
  const root = await mkdtemp(join(tmpdir(), "lfi-completion-retry-"));
  const bin = join(root, "bin");
  const logs = join(root, "logs");
  await mkdir(bin, { recursive: true });
  const claude = join(bin, "claude");
  await writeFile(
    claude,
    `#!/bin/sh
turn=$(cat ${root}/turn 2>/dev/null || echo 0)
turn=$((turn + 1))
echo "$turn" > ${root}/turn
cat > ${root}/prompt-$turn
case "$turn" in
${turns
  .map((body, index) => `${index + 1})\n${body}\n;;`)
  .join("\n")}
esac
exit 0
`,
  );
  await chmod(claude, 0o755);
  const originalPath = process.env.PATH;
  const originalLog = console.log;
  const terminal: string[] = [];
  process.env.PATH = `${bin}:${originalPath ?? ""}`;
  console.log = (...values: unknown[]) => {
    terminal.push(values.join(" "));
  };
  try {
    const result = await runAgent({
      agent: "claude",
      cwd: root,
      prompt: completionInstruction,
      model: "sonnet",
      reasoning: "medium",
      gitDirectory: root,
      log: { directory: logs, startedAt: "2026-08-29T10:00:00.000Z", iteration: 1 },
      logName: "LFI-259",
      idleTimeoutMinutes: 1,
      isolationProvider: "none",
      prefix: "lfi-259",
      language: "en",
    });
    const turns = Number((await readFile(join(root, "turn"), "utf8")).trim());
    const prompts = await Promise.all(
      Array.from({ length: turns }, (_value, index) =>
        readFile(join(root, `prompt-${index + 1}`), "utf8")),
    );
    return { result, prompts, terminal };
  } finally {
    console.log = originalLog;
    process.env.PATH = originalPath;
  }
};

test("A session that ends without a completion block gets one more turn", async () => {
  const { result, prompts, terminal } = await runScriptedClaude([
    `${message("Waiting for the background check to finish.")}\n${usageMessage(10)}`,
    `${completionMessage}\n${usageMessage(4)}`,
  ]);
  assert.equal(prompts.length, 2);
  assert.equal(result.status, "completed");
  assert.equal(result.completionFailure, undefined);
  assert.match(result.summary, /Done\./u);
  assert.match(prompts[1] ?? "", /without the LFI completion block/u);
  assert.match(prompts[1] ?? "", /Never hand back the turn while waiting/u);
  assert.equal(
    terminal.some((line) => line.includes("[lfi-259] No LFI completion block")),
    true,
  );
  // The retried attempt is one attempt, so both turns are billed to it.
  assert.equal(result.usage.output, 14);
});

test("A retry that reports nothing either leaves the run unaccepted", async () => {
  const silent = message("Still waiting.");
  const { result, prompts } = await runScriptedClaude([silent, silent]);
  assert.equal(prompts.length, 2);
  assert.equal(result.status, undefined);
  assert.equal(result.completionFailure, "missing_block");
});

test("A completion block that arrives malformed is not retried", async () => {
  const { result, prompts } = await runScriptedClaude([
    message("<lfi:completion>\\nnot json\\n</lfi:completion>"),
    completionMessage,
  ]);
  assert.equal(prompts.length, 1);
  assert.equal(result.completionFailure, "malformed_json");
});
