import assert from "node:assert/strict";
import { test } from "node:test";

import { pluralizeRu } from "../src/i18n.js";

const forms = { one: "строка", few: "строки", many: "строк" };

test("pluralizeRu picks the singular form for 1, 21, 101", () => {
  for (const count of [1, 21, 101]) {
    assert.equal(pluralizeRu(count, forms.one, forms.few, forms.many), forms.one);
  }
});

test("pluralizeRu picks the few form for 2 and 12-14-excluded low counts", () => {
  for (const count of [2, 3, 4]) {
    assert.equal(pluralizeRu(count, forms.one, forms.few, forms.many), forms.few);
  }
});

test("pluralizeRu picks the many form for 5, 11-14, and 111-114", () => {
  for (const count of [0, 5, 11, 12, 13, 14, 20, 111, 112, 113, 114]) {
    assert.equal(pluralizeRu(count, forms.one, forms.few, forms.many), forms.many);
  }
});
