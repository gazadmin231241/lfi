const identifier = String.raw`(?:LFI-)?(\d+)`;
const singlePattern = new RegExp(`^${identifier}$`, "iu");
const rangePattern = new RegExp(`^${identifier}-${identifier}$`, "iu");

const refuse = (selector: string): never => {
  throw new Error(
    `${selector}: expected LFI-N, N, or a range such as 97-102 / ожидается LFI-N, N или диапазон вида 97-102`,
  );
};

/**
 * Turns what a user types after `lfi run` into tracker identifiers: `97` and
 * `LFI-97` name one document, and `97-102` names everything between its ends,
 * which is how a whole feature is asked for without listing its tasks. The span
 * is over identifiers, not over documents, so absent numbers simply select
 * nothing.
 */
export const parseTaskSelectors = (
  selectors: readonly string[],
): string[] => {
  const ids: string[] = [];
  const add = (number: number): void => {
    const id = `LFI-${number}`;
    if (!ids.includes(id)) ids.push(id);
  };
  for (const selector of selectors) {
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
  return ids;
};
