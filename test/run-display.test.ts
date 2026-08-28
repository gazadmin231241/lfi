import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  printRunSummary,
  printTrackerArchive,
  reportProviderLimitStop,
} from "../src/run-display.js";

test("run summary distinguishes pending validation repair from incomplete work", async () => {
  const messages: string[] = [];
  const logs = await mkdtemp(join(tmpdir(), "lfi-run-summary-"));
  await writeFile(join(logs, "LFI-2-validation.log"), "diagnostic\n");
  await printRunSummary(
    {
      log: (message) => messages.push(message),
      error: (message) => messages.push(message),
      flush: async () => undefined,
    },
    "en",
    ["LFI-1"],
    [
      ["LFI-2", "validation remains red"],
      ["LFI-3", "worker failed"],
    ],
    logs,
    new Set(["LFI-2"]),
  );

  const summary = messages.join("\n");
  assert.match(summary, /Validation repair pending: LFI-2/u);
  assert.match(summary, /Incomplete: LFI-3/u);
  assert.doesNotMatch(summary, /Incomplete: LFI-2/u);
  assert.match(summary, /Log: \.lfi\/logs\/LFI-2-validation\.log/u);
});

test("reportProviderLimitStop names the reset time when the provider gave one", () => {
  const messages: string[] = [];
  reportProviderLimitStop(
    {
      log: (message) => messages.push(message),
      error: (message) => messages.push(message),
      flush: async () => undefined,
    },
    "en",
    "3:40pm (Europe/Moscow)",
  );
  assert.match(messages.join("\n"), /stopping.+resets 3:40pm \(Europe\/Moscow\)/isu);
});

test("reportProviderLimitStop still stops the run when no reset time was named", () => {
  const messages: string[] = [];
  reportProviderLimitStop(
    {
      log: (message) => messages.push(message),
      error: (message) => messages.push(message),
      flush: async () => undefined,
    },
    "en",
    undefined,
  );
  const message = messages.join("\n");
  assert.match(message, /Provider usage limit reached/u);
  assert.doesNotMatch(message, /resets/u);
});

test("reportProviderLimitStop is localized into Russian with the reset hint", () => {
  const messages: string[] = [];
  reportProviderLimitStop(
    {
      log: (message) => messages.push(message),
      error: (message) => messages.push(message),
      flush: async () => undefined,
    },
    "ru",
    "через 20 минут",
  );
  const message = messages.join("\n");
  assert.match(message, /Лимит провайдера исчерпан/u);
  assert.match(message, /Сброс: через 20 минут/u);
});

test("archived tracker documents are counted on screen and listed in the journal", () => {
  const printed: string[] = [];
  const journal: string[] = [];

  printTrackerArchive(
    {
      log: (message) => printed.push(message),
      error: (message) => printed.push(message),
      record: (message) => journal.push(message),
      flush: async () => undefined,
    },
    "en",
    {
      archived: ["[DONE 1-2] shipped-thing", "[DONE] LFI-9 — stray.md"],
      collisions: [],
    },
  );

  assert.match(printed.join("\n"), /Archived 2 tracker document/u);
  assert.doesNotMatch(printed.join("\n"), /shipped-thing/u);
  assert.match(journal.join("\n"), /\[DONE 1-2\] shipped-thing/u);
  assert.match(journal.join("\n"), /\[DONE\] LFI-9 — stray\.md/u);
});

test("a name already taken in the archive is named on screen", () => {
  const printed: string[] = [];

  printTrackerArchive(
    {
      log: (message) => printed.push(message),
      error: (message) => printed.push(message),
      record: () => undefined,
      flush: async () => undefined,
    },
    "en",
    { archived: [], collisions: ["[DONE 1-2] shipped-thing"] },
  );

  assert.match(printed.join("\n"), /\[DONE 1-2\] shipped-thing/u);
});

test("an archive run that moved nothing stays out of the run output", () => {
  const printed: string[] = [];

  printTrackerArchive(
    {
      log: (message) => printed.push(message),
      error: (message) => printed.push(message),
      record: (message) => printed.push(message),
      flush: async () => undefined,
    },
    "en",
    { archived: [], collisions: [] },
  );

  assert.deepEqual(printed, []);
});
