import { localize, type Language } from "./i18n.js";
import type { PlanUnit } from "./plan-units.js";
import type { TaskSelection } from "./task-selector.js";

/** Stages in execution order, and one sentence per unit on why it sits there. */
export interface StagePlan {
  stages: readonly (readonly string[])[];
  reasons: ReadonlyMap<string, string>;
}

export type StagePlanReading =
  | { ok: true; plan: StagePlan }
  | { ok: false; violations: string[] };

export const planBlockOpen = "<lfi:plan>";
export const planBlockClose = "</lfi:plan>";
const planBlockPattern = /<lfi:plan>([\s\S]*?)<\/lfi:plan>/gu;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStages = (value: unknown): value is string[][] =>
  Array.isArray(value) &&
  value.every(
    (stage) =>
      Array.isArray(stage) && stage.every((id) => typeof id === "string"),
  );

const isReasons = (value: unknown): value is Record<string, string> =>
  isRecord(value) &&
  Object.values(value).every((reason) => typeof reason === "string");

/**
 * Reads the last plan block of an agent's answer and holds it to the plan's
 * rules: every unit exactly once, nothing foreign, no empty stage, no unit
 * earlier than one that blocks it, and a reason for each. Every violation is
 * named, so a revision can be asked for all of them at once.
 */
export const readStagePlan = (
  output: string,
  units: readonly PlanUnit[],
  language: Language,
): StagePlanReading => {
  const content = [...output.matchAll(planBlockPattern)].at(-1)?.[1];
  if (content === undefined) {
    return {
      ok: false,
      violations: [
        localize(
          language,
          `The answer has no ${planBlockOpen} block.`,
          `В ответе нет блока ${planBlockOpen}.`,
        ),
      ],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return {
      ok: false,
      violations: [
        localize(
          language,
          `The ${planBlockOpen} block is not valid JSON.`,
          `Блок ${planBlockOpen} не является корректным JSON.`,
        ),
      ],
    };
  }
  if (
    !isRecord(parsed) ||
    Object.keys(parsed).length !== 2 ||
    !isStages(parsed.stages) ||
    !isReasons(parsed.reasons)
  ) {
    return {
      ok: false,
      violations: [
        localize(
          language,
          'The plan must be an object with exactly "stages" (an array of arrays of ids) and "reasons" (an object of strings).',
          'План должен быть объектом ровно с полями "stages" (массив массивов id) и "reasons" (объект строк).',
        ),
      ],
    };
  }
  const stages = parsed.stages;
  const reasons = parsed.reasons;
  const known = new Map(units.map((unit) => [unit.id, unit]));
  const violations: string[] = [];
  const stageOf = new Map<string, number>();
  const reported = new Set<string>();
  stages.forEach((stage, index) => {
    if (stage.length === 0) {
      violations.push(
        localize(language, `Stage ${index + 1} is empty.`, `Этап ${index + 1} пуст.`),
      );
    }
    for (const id of stage) {
      if (!known.has(id)) {
        if (!reported.has(id)) {
          violations.push(
            localize(
              language,
              `${id} is not a unit of this plan.`,
              `${id} не входит в этот план.`,
            ),
          );
        }
      } else if (stageOf.has(id)) {
        if (!reported.has(id)) {
          violations.push(
            localize(
              language,
              `${id} appears more than once.`,
              `${id} встречается больше одного раза.`,
            ),
          );
        }
      } else {
        stageOf.set(id, index);
        continue;
      }
      reported.add(id);
    }
  });
  for (const unit of units) {
    if (!stageOf.has(unit.id)) {
      violations.push(
        localize(language, `${unit.id} is missing.`, `${unit.id} отсутствует.`),
      );
    }
  }
  for (const unit of units) {
    const stage = stageOf.get(unit.id);
    if (stage === undefined) continue;
    for (const blocker of unit.blockedBy) {
      const blockerStage = stageOf.get(blocker);
      if (blockerStage === undefined || blockerStage <= stage) continue;
      violations.push(
        localize(
          language,
          `${unit.id} is in stage ${stage + 1}, earlier than ${blocker} in stage ${blockerStage + 1} that blocks it.`,
          `${unit.id} стоит в этапе ${stage + 1}, раньше блокирующей её ${blocker} в этапе ${blockerStage + 1}.`,
        ),
      );
    }
  }
  for (const unit of units) {
    if (!reasons[unit.id]?.trim()) {
      violations.push(
        localize(
          language,
          `${unit.id} has no explanation.`,
          `У ${unit.id} нет объяснения.`,
        ),
      );
    }
  }
  if (violations.length > 0) return { ok: false, violations };
  return {
    ok: true,
    plan: {
      stages,
      reasons: new Map(units.map((unit) => [unit.id, reasons[unit.id]!.trim()])),
    },
  };
};

/** What `lfi run` is asked to carry for a plan, stage by stage. */
export const stagePlanSelection = (
  plan: StagePlan,
  units: readonly PlanUnit[],
): string[][] => {
  const known = new Map(units.map((unit) => [unit.id, unit]));
  return plan.stages.map((stage) =>
    stage.flatMap((id) => known.get(id)?.runIds ?? []),
  );
};

/** The command a plan stands for, in the short form an operator would type. */
export const formatStagePlanCommand = (selection: TaskSelection): string =>
  `lfi run ${selection
    .map((stage) => stage.map((id) => id.replace(/^LFI-/u, "")).join(" "))
    .join(" then ")}`;

/** The plan as the operator reads it: each unit under its stage, then why. */
export const formatStagePlan = (
  plan: StagePlan,
  units: readonly PlanUnit[],
  language: Language,
): string[] => {
  const known = new Map(units.map((unit) => [unit.id, unit]));
  const labels = plan.stages.map((_, index) =>
    localize(language, `Stage ${index + 1}`, `Этап ${index + 1}`),
  );
  const width = Math.max(...labels.map((label) => label.length)) + 2;
  const indent = " ".repeat(2 + width);
  const lines = [localize(language, "Plan:", "План:")];
  plan.stages.forEach((stage, index) => {
    stage.forEach((id, position) => {
      const unit = known.get(id);
      const lead = position === 0
        ? `  ${labels[index]!.padEnd(width)}`
        : indent;
      lines.push(`${lead}${id}${unit ? ` ${unit.slug}` : ""}`);
      const reason = plan.reasons.get(id);
      if (reason) lines.push(`${indent}${reason}`);
    });
  });
  return lines;
};
