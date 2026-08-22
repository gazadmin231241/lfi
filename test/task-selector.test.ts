import assert from "node:assert/strict";
import test from "node:test";

import { parseTaskSelectors } from "../src/task-selector.js";

test("a bare number selects the task with that identifier", () => {
  assert.deepEqual(parseTaskSelectors(["97"]), ["LFI-97"]);
  assert.deepEqual(parseTaskSelectors(["LFI-97", "lfi-98"]), ["LFI-97", "LFI-98"]);
});

test("a range selects every identifier it spans, ends included", () => {
  assert.deepEqual(parseTaskSelectors(["97-102"]), [
    "LFI-97",
    "LFI-98",
    "LFI-99",
    "LFI-100",
    "LFI-101",
    "LFI-102",
  ]);
  assert.deepEqual(parseTaskSelectors(["LFI-97-LFI-99"]), [
    "LFI-97",
    "LFI-98",
    "LFI-99",
  ]);
});

test("selectors are deduplicated and keep the order they were given in", () => {
  assert.deepEqual(parseTaskSelectors(["99", "97-99"]), [
    "LFI-99",
    "LFI-97",
    "LFI-98",
  ]);
});

test("a descending range and unreadable selectors are refused", () => {
  assert.throws(() => parseTaskSelectors(["102-97"]), /102-97/u);
  assert.throws(() => parseTaskSelectors(["chart-drag"]), /chart-drag/u);
  assert.throws(() => parseTaskSelectors(["LFI-"]), /LFI-/u);
});

test("no selectors means no selection", () => {
  assert.deepEqual(parseTaskSelectors([]), []);
});
