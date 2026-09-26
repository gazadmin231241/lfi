import { basename } from "node:path";

import type {
  LocalTracker,
  TrackerDocument,
  TrackerStatus,
} from "./local-tracker.js";

/**
 * One thing a plan orders: a whole specification, a task without one, or a
 * task named on its own even though a specification owns it. A specification
 * that gave up a task to its own unit keeps only the rest, and names them in
 * `runIds` instead of its own identifier, so a run of the printed command
 * cannot pull the task back into the specification's stage.
 */
export interface PlanUnit {
  id: string;
  number: number;
  slug: string;
  kind: "spec" | "task";
  body: string;
  /** A specification's tasks, finished ones included; empty for a task. */
  tasks: readonly {
    id: string;
    title: string;
    status: TrackerStatus;
    blockedBy: readonly string[];
  }[];
  /** The identifiers `lfi run` is given for this unit. */
  runIds: readonly string[];
  /** Other units holding open work this one's open tasks are `Blocked by:`. */
  blockedBy: readonly string[];
}

export interface PlanUnitSelection {
  units: PlanUnit[];
  /** Named units there is nothing left to run in. */
  skipped: { id: string; reason: "closed" }[];
}

const slugOf = (document: TrackerDocument): string =>
  /— (.+)\.md$/u.exec(basename(document.path))?.[1] ?? document.title;

const byNumber = <Item extends { number: number }>(items: Item[]): Item[] =>
  items.sort((left, right) => left.number - right.number);

/**
 * Turns a selection into the units a plan orders. Nothing selected means all
 * open work. Closed units are never planned and are reported as skipped.
 */
export const selectPlanUnits = (
  tracker: LocalTracker,
  selectedIds: readonly string[],
): PlanUnitSelection => {
  const byId = new Map(tracker.documents.map((item) => [item.id, item]));
  const named = selectedIds.flatMap((id) => {
    const item = byId.get(id);
    return item && (item.type === "spec" || item.type === "task") ? [item] : [];
  });
  const candidates = selectedIds.length > 0
    ? named
    : [
        ...tracker.specs,
        ...tracker.tasks.filter((task) => task.spec === undefined),
      ];
  const separate = new Set(
    candidates.filter((item) => item.type === "task").map((item) => item.id),
  );
  const skipped: PlanUnitSelection["skipped"] = [];
  const members = new Map<string, TrackerDocument[]>();
  for (const candidate of byNumber([...candidates])) {
    const own = candidate.type === "task"
      ? [candidate]
      : tracker.tasks.filter((task) => task.spec === candidate.id);
    if (!own.some((task) => task.status === "ready")) {
      // A specification with no tasks yet has nothing to run either, but it is
      // not closed; only work that was finished is reported as such.
      if (own.length > 0) {
        skipped.push({ id: candidate.id, reason: "closed" });
      }
      continue;
    }
    const kept = candidate.type === "task"
      ? own
      : own.filter((task) => !separate.has(task.id));
    // Everything still open went to units of its own.
    if (!kept.some((task) => task.status === "ready")) continue;
    members.set(candidate.id, kept);
  }
  const unitOf = new Map<string, string>();
  for (const [unit, tasks] of members) {
    for (const task of tasks) unitOf.set(task.id, unit);
  }
  const units = [...members].map(([id, tasks]): PlanUnit => {
    const document = byId.get(id)!;
    const split = document.type === "spec" && tasks.length <
      tracker.tasks.filter((task) => task.spec === id).length;
    const blockedBy = new Set<string>();
    for (const task of tasks.filter((item) => item.status === "ready")) {
      for (const blocker of task.blockedBy) {
        const unit = unitOf.get(blocker);
        if (
          unit !== undefined &&
          unit !== id &&
          byId.get(blocker)?.status === "ready"
        ) {
          blockedBy.add(unit);
        }
      }
    }
    return {
      id,
      number: document.number,
      slug: slugOf(document),
      kind: document.type === "spec" ? "spec" : "task",
      body: document.body,
      tasks: document.type === "spec"
        ? byNumber([...tasks]).map((task) => ({
            id: task.id,
            title: task.title,
            status: task.status,
            blockedBy: task.blockedBy,
          }))
        : [],
      runIds: split
        ? byNumber(tasks.filter((task) => task.status === "ready")).map(
            (task) => task.id,
          )
        : [id],
      blockedBy: byNumber(
        [...blockedBy].map((unit) => byId.get(unit)!),
      ).map((unit) => unit.id),
    };
  });
  return { units, skipped };
};
