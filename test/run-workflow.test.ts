import assert from "node:assert/strict";
import test from "node:test";

import { detectProviderLimitStop } from "../src/run-workflow.js";
import type { Attempt, WorkItem } from "../src/runner-types.js";

// Only the fields detectProviderLimitStop actually reads are meaningful;
// the rest fill out the required shape of WorkItem/Attempt.
const task = (id: string): WorkItem => ({
  id,
  number: Number(id.replace(/\D/gu, "")) || 1,
  title: `Task ${id}`,
  sourcePath: `${id}.md`,
  body: `Implement ${id}.`,
});

const failedAttempt = (
  id: string,
  overrides: Partial<Attempt> = {},
): Attempt => ({
  task: task(id),
  summary: `${id} failed`,
  worktreePath: `/tmp/${id.toLowerCase()}`,
  branch: `lfi/${id.toLowerCase()}`,
  accepted: false,
  ...overrides,
});

const acceptedAttempt = (id: string): Attempt => ({
  task: task(id),
  summary: `${id} implemented`,
  worktreePath: `/tmp/${id.toLowerCase()}`,
  branch: `lfi/${id.toLowerCase()}`,
  accepted: true,
});

test("detectProviderLimitStop finds no stop when no attempt hit the limit", () => {
  const attempts: Attempt[] = [failedAttempt("LFI-1"), acceptedAttempt("LFI-2")];
  assert.equal(detectProviderLimitStop(attempts), undefined);
});

test("detectProviderLimitStop reports the task id and reset hint of the hit", () => {
  const attempts: Attempt[] = [
    failedAttempt("LFI-1"),
    failedAttempt("LFI-2", {
      providerLimitReached: true,
      providerLimitResetHint: "3:40pm (Europe/Moscow)",
    }),
    failedAttempt("LFI-3"),
  ];
  assert.deepEqual(detectProviderLimitStop(attempts), {
    taskId: "LFI-2",
    resetHint: "3:40pm (Europe/Moscow)",
  });
});

test("detectProviderLimitStop tolerates a hit with no reset hint named", () => {
  const attempts: Attempt[] = [
    failedAttempt("LFI-1", { providerLimitReached: true }),
  ];
  assert.deepEqual(detectProviderLimitStop(attempts), {
    taskId: "LFI-1",
    resetHint: undefined,
  });
});

test("detectProviderLimitStop picks the first hit when several attempts hit the limit", () => {
  const attempts: Attempt[] = [
    failedAttempt("LFI-1", {
      providerLimitReached: true,
      providerLimitResetHint: "in 20 minutes",
    }),
    failedAttempt("LFI-2", {
      providerLimitReached: true,
      providerLimitResetHint: "in 1 hour",
    }),
  ];
  assert.deepEqual(detectProviderLimitStop(attempts), {
    taskId: "LFI-1",
    resetHint: "in 20 minutes",
  });
});
