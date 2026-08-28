import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { compactCommandLine, runAgent } from "../src/agent-provider.js";

const completionInstruction = `End your response with this block:
<lfi:completion>
{"status":"completed","summary":"Describe the result."}
</lfi:completion>`;

const heredocOf = (path: string, lines: number, redirect = ">"): string =>
  [
    `cat ${redirect} ${path} <<'EOF'`,
    ...Array.from({ length: lines }, (_value, index) => `const value${index} = ${index};`),
    "EOF",
  ].join("\n");

test("compactCommandLine collapses a heredoc file write to its path and line count", () => {
  const command = heredocOf("src/example.ts", 3);
  assert.equal(compactCommandLine(command, "ru"), "write src/example.ts (+3 строки)");
  assert.equal(compactCommandLine(command, "en"), "write src/example.ts (+3 lines)");
});

test("compactCommandLine agrees the Russian line noun with its count", () => {
  assert.equal(compactCommandLine(heredocOf("f.ts", 1), "ru"), "write f.ts (+1 строка)");
  assert.equal(compactCommandLine(heredocOf("f.ts", 3), "ru"), "write f.ts (+3 строки)");
  assert.equal(compactCommandLine(heredocOf("f.ts", 12), "ru"), "write f.ts (+12 строк)");
  assert.equal(compactCommandLine(heredocOf("f.ts", 21), "ru"), "write f.ts (+21 строка)");
  assert.equal(compactCommandLine(heredocOf("f.ts", 1), "en"), "write f.ts (+1 line)");
  assert.equal(compactCommandLine(heredocOf("f.ts", 12), "en"), "write f.ts (+12 lines)");
});

test("compactCommandLine keeps each language free of the other's alphabet", () => {
  const cyrillic = /[а-яё]/iu;
  assert.equal(cyrillic.test(compactCommandLine(heredocOf("f.ts", 4), "en")), false);
  assert.equal(cyrillic.test(compactCommandLine("pnpm a\npnpm b\npnpm c", "en")), false);
  const latinNoun = compactCommandLine(heredocOf("f.ts", 4), "ru").replace("write f.ts", "");
  assert.equal(/[a-z]/iu.test(latinNoun), false);
});

test("compactCommandLine strips quotes around a heredoc path", () => {
  const command = ['cat > "src/with space.ts" <<EOF', "line one", "EOF"].join("\n");
  assert.equal(compactCommandLine(command, "ru"), "write src/with space.ts (+1 строка)");
});

test("compactCommandLine reports appending heredocs as append", () => {
  assert.equal(
    compactCommandLine(heredocOf("notes.md", 2, ">>"), "ru"),
    "append notes.md (+2 строки)",
  );
  const teeAppend = ["tee -a notes.md <<EOF", "a", "EOF"].join("\n");
  assert.equal(compactCommandLine(teeAppend, "en"), "append notes.md (+1 line)");
  const teeWrite = ["tee notes.md <<EOF", "a", "EOF"].join("\n");
  assert.equal(compactCommandLine(teeWrite, "en"), "write notes.md (+1 line)");
});

test("compactCommandLine prints paths relative to the run's worktree", () => {
  const root = "/home/u/projects/app/.lfi/worktrees/lfi-151";
  assert.equal(
    compactCommandLine(`Write ${root}/services/api/src/index.ts`, "en", root),
    "Write services/api/src/index.ts",
  );
  assert.equal(compactCommandLine(`Read ${root}`, "en", root), "Read .");
});

test("compactCommandLine keeps the file name of a path it has to shorten", () => {
  const deep = `Write ${"a/very-long-directory-name/".repeat(8)}content-translation.ts`;
  const shortened = compactCommandLine(deep, "en");
  assert.equal(shortened.length <= 120, true);
  assert.equal(shortened.startsWith("Write a/very-long-directory-name/"), true);
  assert.equal(shortened.endsWith("…/content-translation.ts"), true);
});

test("compactCommandLine keeps the first command of a chain and counts the rest", () => {
  assert.equal(compactCommandLine("a && b && c", "en"), "a (+2)");
  assert.equal(compactCommandLine("pnpm lint; pnpm test", "ru"), "pnpm lint (+1)");
  assert.equal(compactCommandLine("build || echo failed", "en"), "build (+1)");
});

test("compactCommandLine skips the leading cd that agents prepend to every call", () => {
  assert.equal(compactCommandLine('cd "/w/lfi-1" && pnpm test', "en"), "pnpm test");
  assert.equal(compactCommandLine('cd /w && cd sub && ls && wc -l', "en"), "ls (+1)");
  assert.equal(compactCommandLine('cd /w', "en"), "cd /w");
});

test("compactCommandLine ignores separators inside quotes", () => {
  assert.equal(compactCommandLine('echo "a && b"', "en"), 'echo "a && b"');
  assert.equal(compactCommandLine("echo 'x; y' && ls", "en"), "echo 'x; y' (+1)");
});

test("compactCommandLine summarises a multi-line command that is not a heredoc", () => {
  const command = ["pnpm install", "pnpm build", "pnpm test"].join("\n");
  assert.equal(compactCommandLine(command, "ru"), "pnpm install (+2 строки)");
  assert.equal(compactCommandLine(command, "en"), "pnpm install (+2 lines)");
});

test("compactCommandLine truncates a long single command on a code point boundary", () => {
  const compacted = compactCommandLine(`echo ${"x".repeat(400)}`, "en");
  assert.equal([...compacted].length, 120);
  assert.equal(compacted.endsWith("…"), true);

  const compactedCyrillic = compactCommandLine(`echo ${"я".repeat(400)}`, "ru");
  assert.equal([...compactedCyrillic].length, 120);
  assert.equal(compactedCyrillic.endsWith("…"), true);
  assert.equal(compactedCyrillic.includes("�"), false);
  assert.equal(compactedCyrillic.startsWith("echo яя"), true);
});

test("compactCommandLine leaves an ordinary short command untouched", () => {
  assert.equal(compactCommandLine("pnpm test", "en"), "pnpm test");
  assert.equal(compactCommandLine("Read src/agent-provider.ts", "ru"), "Read src/agent-provider.ts");
});

const defaultCommands = [
  [
    "cat > src/generated.ts <<'EOF'",
    "export const first = 1;",
    "export const second = 2;",
    "EOF",
  ].join("\n"),
  "pnpm lint && pnpm test",
];

// The fake agent emits its commands as JSON inside a single-quoted `printf`
// argument, so newlines and double quotes have to survive as JSON escapes.
const asToolUse = (command: string): string =>
  `{"type":"tool_use","name":"Bash","input":{"command":"${
    command.replaceAll('"', '\\"').replaceAll("\n", "\\n")
  }"}}`;

const runFakeClaude = async (
  language: "en" | "ru",
  commands: readonly string[] = defaultCommands,
): Promise<{
  terminal: string[];
  taskLog: string;
}> => {
  const root = await mkdtemp(join(tmpdir(), "lfi-terminal-output-"));
  const bin = join(root, "bin");
  const logs = join(root, "logs");
  await mkdir(bin, { recursive: true });
  const claude = join(bin, "claude");
  await writeFile(
    claude,
    `#!/bin/sh
cat >/dev/null
printf '%s\\n' '{"type":"assistant","message":{"role":"assistant","content":[${
      commands.map(asToolUse).join(",")
    }]}}'
printf '%s\\n' '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"<lfi:completion>\\n{\\"status\\":\\"completed\\",\\"summary\\":\\"Done.\\"}\\n</lfi:completion>"}]}}'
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
    await runAgent({
      agent: "claude",
      cwd: root,
      prompt: completionInstruction,
      model: "sonnet",
      reasoning: "medium",
      gitDirectory: root,
      log: { directory: logs, startedAt: "2026-08-21T13:44:12.749Z", iteration: 1 },
      logName: "LFI-91",
      idleTimeoutMinutes: 1,
      isolationProvider: "none",
      prefix: "lfi-91",
      language,
    });
  } finally {
    console.log = originalLog;
    process.env.PATH = originalPath;
  }
  return { terminal, taskLog: await readFile(join(logs, "LFI-91.log"), "utf8") };
};

test("Terminal shows the compact command while the task log keeps the full text", async () => {
  const { terminal, taskLog } = await runFakeClaude("en");
  assert.equal(terminal.includes("[lfi-91] $ write src/generated.ts (+2 lines)"), true);
  assert.equal(terminal.includes("[lfi-91] $ pnpm lint (+1)"), true);
  assert.equal(terminal.some((line) => line.includes("export const first")), false);
  assert.match(taskLog, /export const first = 1;/u);
  assert.match(taskLog, /export const second = 2;/u);
  assert.match(taskLog, /\$ pnpm lint && pnpm test/u);
});

test("Terminal compaction follows the run's language", async () => {
  const { terminal } = await runFakeClaude("ru");
  assert.equal(terminal.includes("[lfi-91] $ write src/generated.ts (+2 строки)"), true);
});

// Redaction matches whole secrets (a minimum length, or an exact environment
// value), so a secret cut in half by the 120 code point terminal budget would
// no longer match: it has to be redacted before anything is compacted.
test("Terminal redacts a secret that the compaction cut in half", async () => {
  const secret = `sk-${"B".repeat(60)}`;
  const command = `curl --data ${"x".repeat(70)} -H "Authorization: Bearer ${secret}" https://example.com`;
  const { terminal, taskLog } = await runFakeClaude("en", [command]);
  const line = terminal.find((entry) => entry.includes("curl --data"));
  assert.ok(line, `no curl line in ${JSON.stringify(terminal)}`);
  assert.match(line!, /Bearer \[REDACTED/u);
  assert.doesNotMatch(line!, /sk-/u);
  assert.doesNotMatch(line!, /B{3}/u);
  // The file log keeps the full command, redacted the same way.
  assert.match(taskLog, /Bearer \[REDACTED\]" https:\/\/example\.com/u);
  assert.doesNotMatch(taskLog, /B{3}/u);
});
