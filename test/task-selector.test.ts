import assert from "node:assert/strict";
import test from "node:test";

import { parseTaskSelectors } from "../src/task-selector.js";

test("a bare number selects the task with that identifier", () => {
  assert.deepEqual(parseTaskSelectors(["97"]), [["LFI-97"]]);
  assert.deepEqual(parseTaskSelectors(["LFI-97", "lfi-98"]), [["LFI-97", "LFI-98"]]);
});

test("a range selects every identifier it spans, ends included", () => {
  assert.deepEqual(parseTaskSelectors(["97-102"]), [
    ["LFI-97", "LFI-98", "LFI-99", "LFI-100", "LFI-101", "LFI-102"],
  ]);
  assert.deepEqual(parseTaskSelectors(["LFI-97-LFI-99"]), [
    ["LFI-97", "LFI-98", "LFI-99"],
  ]);
});

test("selectors are deduplicated and keep the order they were given in", () => {
  assert.deepEqual(parseTaskSelectors(["99", "97-99"]), [
    ["LFI-99", "LFI-97", "LFI-98"],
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

test("then splits the selection into stages run one after another", () => {
  assert.deepEqual(parseTaskSelectors(["616", "then", "607", "610", "621"]), [
    ["LFI-616"],
    ["LFI-607", "LFI-610", "LFI-621"],
  ]);
  assert.deepEqual(parseTaskSelectors(["1", "THEN", "2", "then", "3-4"]), [
    ["LFI-1"],
    ["LFI-2"],
    ["LFI-3", "LFI-4"],
  ]);
});

test("an identifier keeps the earliest stage it was named in", () => {
  assert.deepEqual(parseTaskSelectors(["2", "then", "1-3"]), [
    ["LFI-2"],
    ["LFI-1", "LFI-3"],
  ]);
});

test("a stage left empty around then is refused", () => {
  assert.throws(() => parseTaskSelectors(["then", "1"]), /then/u);
  assert.throws(() => parseTaskSelectors(["1", "then"]), /then/u);
  assert.throws(() => parseTaskSelectors(["1", "then", "then", "2"]), /then/u);
  assert.throws(() => parseTaskSelectors(["1", "then", "1"]), /then/u);
});
