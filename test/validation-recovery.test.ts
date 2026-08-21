import assert from "node:assert/strict";
import { test } from "node:test";

import {
  recoverValidation,
  summarizeValidationOutput,
} from "../src/validation-recovery.js";

test("summarizeValidationOutput leaves short, non-repeating output untouched", () => {
  const text = "$ npm test\nFAIL src/foo.test.ts\n  expected 1 to equal 2\nexit=1";
  assert.equal(summarizeValidationOutput(text, "en"), text);
});

test("summarizeValidationOutput leaves empty output untouched", () => {
  assert.equal(summarizeValidationOutput("", "en"), "");
});

test("summarizeValidationOutput collapses identical lines repeated many times, even when interleaved", () => {
  const warning =
    "(node:6638) ExperimentalWarning: localStorage is not available because --localstorage-file was not provided.";
  const trace =
    "(Use `node --trace-warnings ...` to show where the warning was created)";
  const lines: string[] = [];
  for (let i = 0; i < 5; i += 1) {
    lines.push(`[test ${i}] running`);
    lines.push(warning);
    lines.push(trace);
  }
  lines.push("FAIL: real assertion failure here");
  const summary = summarizeValidationOutput(lines.join("\n"), "en");

  // Each repeated line appears exactly once, annotated with its count.
  assert.equal(
    summary.split("\n").filter((line) => line.startsWith(warning)).length,
    1,
  );
  assert.match(summary, /localStorage is not available.*\(repeated 5 times\)/u);
  assert.match(summary, /trace-warnings.*\(repeated 5 times\)/u);
  // The unique, meaningful lines survive.
  assert.match(summary, /FAIL: real assertion failure here/u);
  assert.match(summary, /\[test 0\] running/u);
  assert.match(summary, /stage log/iu);
});

test("summarizeValidationOutput keeps the tail (and a small head) when output is very long", () => {
  const lines = Array.from({ length: 5000 }, (_, i) => `line ${i}: unique noise ${Math.random()}`);
  lines[0] = "$ npm run validate";
  lines[lines.length - 1] = "FAIL: the actual failure is here at the very end";
  const summary = summarizeValidationOutput(lines.join("\n"), "en");

  assert.ok(summary.length < lines.join("\n").length);
  assert.match(summary, /FAIL: the actual failure is here at the very end/u);
  assert.match(summary, /\$ npm run validate/u);
  assert.match(summary, /omitted/iu);
  assert.match(summary, /full output/iu);
});

// LFI's own notes inside the digest reach the user through the attempt summary,
// so they follow the run's language. The validation command's own stdout and
// stderr are another tool's words and are never translated.
test("summarizeValidationOutput localizes its own notes", () => {
  const repeated = Array.from({ length: 50 }, () => "noisy warning").join("\n");
  const long = Array.from({ length: 5000 }, (_, i) => `line ${i}: unique noise`)
    .join("\n");
  const huge = Array.from({ length: 40 }, (_, i) => `${i}: ${"x".repeat(1000)}`)
    .join("\n");

  const englishRepeat = summarizeValidationOutput(repeated, "en");
  assert.match(englishRepeat, /noisy warning \(repeated 50 times\)/u);
  assert.match(
    englishRepeat,
    /\(some lines were collapsed or omitted above; the full output is saved in the stage log\)/u,
  );
  // The stage log is written through redaction, so the note must not promise
  // an unredacted copy of the output there.
  assert.doesNotMatch(englishRepeat, /unredacted/iu);

  const russianRepeat = summarizeValidationOutput(repeated, "ru");
  assert.match(russianRepeat, /noisy warning \(повторяется 50 раз\)/u);
  assert.match(
    russianRepeat,
    /\(часть строк выше свёрнута или опущена; полный вывод сохранён в логе этапа\)/u,
  );
  assert.doesNotMatch(russianRepeat, /неотредактирован/iu);

  assert.match(
    summarizeValidationOutput(long, "en"),
    /\.\.\. \(4800 lines omitted; full output in the stage log\) \.\.\./u,
  );
  assert.match(
    summarizeValidationOutput(long, "ru"),
    /\.\.\. \(4800 строк опущено; полный вывод в логе этапа\) \.\.\./u,
  );

  assert.match(
    summarizeValidationOutput(huge, "en"),
    /\.\.\. \(\d+ characters omitted; full output in the stage log\) \.\.\./u,
  );
  assert.match(
    summarizeValidationOutput(huge, "ru"),
    /\.\.\. \(\d+ символов опущено; полный вывод в логе этапа\) \.\.\./u,
  );

  // Neither language borrows the other's alphabet in its own notes.
  assert.doesNotMatch(
    summarizeValidationOutput(long, "en").split("\n").find((line) =>
      line.startsWith("...")
    ) ?? "",
    /[а-яё]/iu,
  );
});

// Russian agrees both the noun and the verb with the count, so a note built
// from a fixed verb form reads as broken grammar for most counts.
test("summarizeValidationOutput agrees its Russian notes with the count", () => {
  const linesNote = (omitted: number): string => {
    const text = Array.from(
      { length: 200 + omitted },
      (_, i) => `line ${i}: unique noise`,
    ).join("\n");
    return summarizeValidationOutput(text, "ru")
      .split("\n")
      .find((line) => line.startsWith("...")) ?? "";
  };
  assert.match(linesNote(1), /\(1 строка опущена;/u);
  assert.match(linesNote(2), /\(2 строки опущены;/u);
  assert.match(linesNote(5), /\(5 строк опущено;/u);
  assert.match(linesNote(21), /\(21 строка опущена;/u);
  assert.match(linesNote(111), /\(111 строк опущено;/u);

  const charactersNote = (omitted: number): string =>
    summarizeValidationOutput("x".repeat(20000 + omitted), "ru")
      .split("\n")
      .find((line) => line.startsWith("...")) ?? "";
  assert.match(charactersNote(1), /\(1 символ опущен;/u);
  assert.match(charactersNote(2), /\(2 символа опущены;/u);
  assert.match(charactersNote(5), /\(5 символов опущено;/u);
  assert.match(charactersNote(21), /\(21 символ опущен;/u);
  assert.match(charactersNote(111), /\(111 символов опущено;/u);
});

test("recoverValidation passes the run's language into the digest", async () => {
  const noisy = Array.from({ length: 50 }, () => "warning").join("\n");
  const diagnostic = await recoverValidation({
    command: "npm test",
    language: "ru",
    retryCount: 0,
    repairAttempts: 0,
    run: async () => ({ exitCode: 1, stdout: noisy, stderr: "" }),
  });
  assert.ok(diagnostic);
  assert.match(diagnostic!.stdout, /повторяется 50 раз/u);
});

test("summarizeValidationOutput does not break secret redaction", async () => {
  const diagnostic = await recoverValidation({
    command: "npm test",
    language: "en",
    retryCount: 0,
    repairAttempts: 0,
    run: async () => ({
      exitCode: 1,
      stdout: "token=abcdefghijklmnop leaked here\n".repeat(1),
      stderr: "",
    }),
  });
  assert.ok(diagnostic);
  assert.doesNotMatch(diagnostic!.stdout, /abcdefghijklmnop/u);
  assert.match(diagnostic!.stdout, /\[REDACTED\]/u);
});

test("recoverValidation summarizes stdout/stderr on the returned diagnostic", async () => {
  const warning = "(node:1) ExperimentalWarning: something noisy";
  const noisy = Array.from({ length: 50 }, () => warning).join("\n");
  const diagnostic = await recoverValidation({
    command: "npm test",
    language: "en",
    retryCount: 0,
    repairAttempts: 0,
    run: async () => ({
      exitCode: 1,
      stdout: `${noisy}\nFAIL: real problem`,
      stderr: "",
    }),
  });
  assert.ok(diagnostic);
  assert.match(diagnostic!.stdout, /repeated 50 times/u);
  assert.match(diagnostic!.stdout, /FAIL: real problem/u);
});
