const identifier = String.raw`(?:LFI-)?(\d+)`;
const singlePattern = new RegExp(`^${identifier}$`, "iu");
const rangePattern = new RegExp(`^${identifier}-${identifier}$`, "iu");
const stageSeparator = /^then$/iu;

/**
 * What a run was asked to carry, stage by stage. Each stage lists tracker
 * identifiers; a stage starts only once every task selected by the stages
 * before it is done. No stages at all means no selection: the whole tracker.
 */
export type TaskSelection = readonly (readonly string[])[];

const refuse = (selector: string): never => {
  throw new Error(
    `${selector}: expected LFI-N, N, or a range such as 97-102 / ожидается LFI-N, N или диапазон вида 97-102`,
  );
};

const refuseEmptyStage = (): never => {
  throw new Error(
    "then: each stage must name a task not named before, such as 616 then 607 610 / then: каждый этап должен называть ещё не названную задачу, например 616 then 607 610",
  );
};

/**
 * Turns what a user types after `lfi run` into tracker identifiers: `97` and
 * `LFI-97` name one document, and `97-102` names everything between its ends,
 * which is how a whole feature is asked for without listing its tasks. The span
 * is over identifiers, not over documents, so absent numbers simply select
 * nothing. `then` splits the selectors into stages run one after another, so
 * `616 then 607 610` finishes 616 before starting either of the others; an
 * identifier belongs to the earliest stage that names it.
 */
export const parseTaskSelectors = (
  selectors: readonly string[],
): string[][] => {
  const seen = new Set<string>();
  let stage: string[] = [];
  const stages: string[][] = [stage];
  const add = (number: number): void => {
    const id = `LFI-${number}`;
    if (seen.has(id)) return;
    seen.add(id);
    stage.push(id);
  };
  for (const selector of selectors) {
    if (stageSeparator.test(selector)) {
      if (stage.length === 0) refuseEmptyStage();
      stage = [];
      stages.push(stage);
      continue;
    }
    const single = singlePattern.exec(selector);
    if (single) {
      add(Number(single[1]));
      continue;
    }
    const range = rangePattern.exec(selector);
    if (!range) refuse(selector);
    const first = Number(range![1]);
    const last = Number(range![2]);
    if (last < first) refuse(selector);
    for (let number = first; number <= last; number += 1) add(number);
  }
  if (stage.length === 0) {
    if (stages.length === 1) return [];
    refuseEmptyStage();
  }
  return stages;
};
