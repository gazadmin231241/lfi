import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  createMenuState,
  handleMenuKey,
  renderMenu,
  runArrowMenu,
  type MenuOption,
} from "../src/arrow-menu.js";

const options: MenuOption<string>[] = [
  { value: "models", label: "Сменить модели", hint: "(codex:gpt-5.6-terra)" },
  { value: "language", label: "Сменить язык" },
  { value: "exit", label: "Выход" },
];

test("arrows wrap around both ends of the menu", () => {
  let state = createMenuState("Что нужно сделать?", options);
  state = (handleMenuKey(state, { name: "up" }) as { state: typeof state }).state;
  assert.equal(state.cursor, 2);
  state = (handleMenuKey(state, { name: "down" }) as { state: typeof state }).state;
  assert.equal(state.cursor, 0);
});

test("Enter resolves the highlighted option and Esc cancels", () => {
  let state = createMenuState("Что нужно сделать?", options, 1);
  assert.deepEqual(handleMenuKey(state, { name: "return" }), {
    type: "done",
    value: "language",
  });
  assert.deepEqual(handleMenuKey(state, { name: "escape" }), { type: "cancel" });
  assert.deepEqual(handleMenuKey(state, { name: "c", ctrl: true }), { type: "cancel" });
});

test("digits select an option directly, out-of-range digits do not", () => {
  const state = createMenuState("Что нужно сделать?", options);
  assert.deepEqual(handleMenuKey(state, { sequence: "3" }), {
    type: "done",
    value: "exit",
  });
  const result = handleMenuKey(state, { sequence: "9" });
  assert.equal(result.type, "continue");
});

test("the initial cursor is clamped to the available options", () => {
  assert.equal(createMenuState("t", options, 99).cursor, 2);
  assert.equal(createMenuState("t", options, -5).cursor, 0);
});

test("render marks the cursor and shows hints", () => {
  const rendered = renderMenu(createMenuState("Что нужно сделать?", options, 1));
  assert.match(rendered, /Что нужно сделать\?/u);
  assert.match(rendered, /> Сменить язык/u);
  assert.match(rendered, /Сменить модели {2}\(codex:gpt-5\.6-terra\)/u);
});

test("runArrowMenu drives a live stream: arrows move, Enter resolves", async () => {
  const input = new PassThrough() as unknown as NodeJS.ReadStream;
  const written: string[] = [];
  const output = {
    write: (chunk: string) => {
      written.push(chunk);
      return true;
    },
  } as unknown as NodeJS.WriteStream;

  const promise = runArrowMenu({ title: "Что нужно сделать?", options, input, output });
  await new Promise((resolve) => setTimeout(resolve, 10));
  input.emit("keypress", "", { name: "down" });
  input.emit("keypress", "", { name: "return" });

  assert.equal(await promise, "language");
  assert.match(written.join(""), /Сменить язык/u);
});

test("runArrowMenu resolves null when the user escapes", async () => {
  const input = new PassThrough() as unknown as NodeJS.ReadStream;
  const output = { write: () => true } as unknown as NodeJS.WriteStream;

  const promise = runArrowMenu({ title: "Что нужно сделать?", options, input, output });
  await new Promise((resolve) => setTimeout(resolve, 10));
  input.emit("keypress", "", { name: "escape" });

  assert.equal(await promise, null);
});

test("runArrowMenu leaves stdin usable for the next prompt", async () => {
  const input = new PassThrough() as unknown as NodeJS.ReadStream;
  let unreffed = false;
  Reflect.set(input, "unref", () => {
    unreffed = true;
    return input;
  });
  Reflect.set(input, "ref", () => input);
  const output = { write: () => true } as unknown as NodeJS.WriteStream;

  const promise = runArrowMenu({ title: "Что нужно сделать?", options, input, output });
  await new Promise((resolve) => setTimeout(resolve, 10));
  input.emit("keypress", "", { name: "return" });
  await promise;

  // Unreffing stdin detaches it from the event loop, so `lfi init`'s next
  // readline question printed its prompt and the process exited immediately.
  assert.equal(unreffed, false);
});
