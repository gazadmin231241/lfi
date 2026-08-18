import assert from "node:assert/strict";
import test from "node:test";

import { fuzzyFilter, fuzzyRank } from "../src/fuzzy.js";

const models = [
  "antigravity/claude-opus-4-6",
  "antigravity/claude-sonnet-4-6",
  "antigravity/gemini-3.1-pro",
  "openai-codex/gpt-5.6-luna",
  "opencode-go/kimi-k2.7-code",
  "opencode-go/minimax-m3",
  "ollama/glm-5.2:cloud",
];

test("an empty query keeps the catalog order intact", () => {
  assert.deepEqual(fuzzyFilter(models, ""), models);
  assert.deepEqual(fuzzyFilter(models, "   "), models);
});

test("partial input matches anywhere in the model id", () => {
  assert.deepEqual(fuzzyFilter(models, "opus"), ["antigravity/claude-opus-4-6"]);
  assert.deepEqual(fuzzyFilter(models, "kimi"), ["opencode-go/kimi-k2.7-code"]);
});

test("separators in the query are ignored", () => {
  assert.deepEqual(fuzzyFilter(models, "gpt 5.6"), ["openai-codex/gpt-5.6-luna"]);
  assert.deepEqual(fuzzyFilter(models, "gpt56"), ["openai-codex/gpt-5.6-luna"]);
});

test("misspelled input still finds the model", () => {
  assert.deepEqual(fuzzyFilter(models, "gemni"), ["antigravity/gemini-3.1-pro"]);
  assert.deepEqual(fuzzyFilter(models, "minmax"), ["opencode-go/minimax-m3"]);
  assert.deepEqual(fuzzyFilter(models, "clauds").length > 0, true);
});

test("substring matches outrank subsequence and typo matches", () => {
  const ranked = fuzzyRank(models, "glm");
  assert.equal(ranked[0]?.item, "ollama/glm-5.2:cloud");
  const [first, second] = fuzzyRank(models, "claude");
  assert.equal(first?.item, "antigravity/claude-opus-4-6");
  assert.equal(second?.item, "antigravity/claude-sonnet-4-6");
});

test("nonsense input matches nothing", () => {
  assert.deepEqual(fuzzyFilter(models, "zzzzqqqq"), []);
});

test("ranking works over structured items via a text accessor", () => {
  const items = [{ id: "a", name: "gpt-5.6-luna" }, { id: "b", name: "kimi-k3" }];
  assert.deepEqual(
    fuzzyFilter(items, "kimi", (item) => item.name),
    [items[1]],
  );
});
