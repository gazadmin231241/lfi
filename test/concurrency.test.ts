import assert from "node:assert/strict";
import test from "node:test";

import { mapConcurrent } from "../src/concurrency.js";

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
};

test("mapConcurrent maps every value in order when nothing stops it", async () => {
  const results = await mapConcurrent([1, 2, 3, 4, 5], 2, async (value) => value * 10);
  assert.deepEqual(results, [10, 20, 30, 40, 50]);
});

test("mapConcurrent honours the concurrency limit", async () => {
  let running = 0;
  let peak = 0;
  await mapConcurrent(
    [1, 2, 3, 4, 5, 6],
    2,
    async (value) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setImmediate(resolve));
      running -= 1;
      return value;
    },
  );
  assert.equal(peak, 2);
});

test("mapConcurrent starts no further work once the stop signal is raised", async () => {
  const started: number[] = [];
  let stop = false;
  const results = await mapConcurrent(
    [1, 2, 3, 4, 5],
    1,
    async (value) => {
      started.push(value);
      if (value === 2) stop = true;
      return value;
    },
    () => stop,
  );
  // The unit that raised the signal still runs to completion and its result is
  // returned; nothing after it is started at all.
  assert.deepEqual(started, [1, 2]);
  assert.deepEqual(results, [1, 2]);
});

test("mapConcurrent lets work already in flight finish and keeps its results", async () => {
  const slow = deferred<string>();
  const started: string[] = [];
  let stop = false;
  const run = mapConcurrent(
    ["slow", "limit", "never"],
    2,
    async (value) => {
      started.push(value);
      if (value === "slow") return slow.promise;
      if (value === "limit") {
        stop = true;
        return value;
      }
      return value;
    },
    () => stop,
  );
  // Give the two workers a turn: "slow" is parked, "limit" raises the signal
  // and the free worker must not pick up "never".
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ["slow", "limit"]);
  slow.resolve("slow-result");
  const results = await run;
  assert.deepEqual(results, ["slow-result", "limit"]);
});

test("mapConcurrent starts nothing when the stop signal is already raised", async () => {
  const started: number[] = [];
  const results = await mapConcurrent(
    [1, 2, 3],
    2,
    async (value) => {
      started.push(value);
      return value;
    },
    () => true,
  );
  assert.deepEqual(started, []);
  assert.deepEqual(results, []);
});
