import { localize, type Language } from "./i18n.js";
import { appendRunLog, type RunLogContext } from "./logs.js";
import {
  lightTierReviewNotice,
  printLightTierReviewNotice,
} from "./run-display.js";
import type { ReviewFinding, VerificationVerdict } from "./review-findings.js";
import type { Attempt } from "./runner-types.js";

/**
 * What the review stage reports back: either the implementation stands (with
 * an optional note about a lightened path), or the attempt it rejected.
 */
export type ReviewStageResult =
  | { passed: true; note?: string }
  | { passed: false; attempt: Attempt };

export const logDowngradedBlockingFindings = async (options: {
  findings: readonly ReviewFinding[];
  language: Language;
  log: RunLogContext;
  logName: string;
}): Promise<void> => {
  const count = options.findings.filter(
    (finding) => finding.degradedFromBlocking,
  ).length;
  if (count === 0) return;
  const finding = count === 1 ? "finding" : "findings";
  const message = localize(
    options.language,
    `Review phase downgraded ${count} blocking ${finding} to advisory because ${count === 1 ? "it lacks" : "they lack"} a non-empty failure scenario.`,
    `Этап ревью понизил ${count} блокирующих замечаний до совещательных, потому что в них не указан непустой сценарий отказа.`,
  );
  await appendRunLog(options.log, options.logName, [message]);
  options.log.output?.log(message);
};

/**
 * Announces the lightened path a `light` tier task took, both in the run log
 * and on the console. A quieter cycle must not be a silent one: the user has
 * to see that review findings were left standing or never gathered at all.
 */
export const reportLightTierReview = async (options: {
  taskId: string;
  mode: "advisory" | "off";
  unaddressed: readonly string[];
  language: Language;
  log: RunLogContext;
  logName: string;
}): Promise<string> => {
  const lines = lightTierReviewNotice(
    options.language,
    options.taskId,
    options.mode,
    options.unaddressed,
  );
  await appendRunLog(options.log, options.logName, lines);
  if (options.log.output) {
    printLightTierReviewNotice(
      options.log.output,
      options.language,
      options.taskId,
      options.mode,
      options.unaddressed,
    );
  }
  return lines.join("\n");
};

/** Carries a lightened-path note into the summary the attempt reports. */
export const withLightTierNote = (summary: string, note?: string): string =>
  note ? `${summary}\n\n${note}` : summary;

export const unresolvedVerificationSummary = (options: {
  findings: readonly ReviewFinding[];
  verdicts: readonly VerificationVerdict[];
  rounds: number;
  language: Language;
}): string => {
  const unresolved = options.verdicts.flatMap((verdict, index) =>
    verdict.verdict === "unresolved"
      ? [{ finding: options.findings[index], rationale: verdict.rationale }]
      : [],
  );
  const header = localize(
    options.language,
    `Verification phase exhausted ${options.rounds} remediation ${options.rounds === 1 ? "round" : "rounds"} with unresolved findings:`,
    `Этап верификации исчерпал ${options.rounds} ${options.rounds === 1 ? "раунд" : "раундов"} исправления с неустранёнными замечаниями:`,
  );
  const rationale = localize(options.language, "Rationale", "Обоснование");
  return [
    header,
    ...unresolved.flatMap(({ finding, rationale: verdictRationale }) => [
      `- ${finding?.description ?? ""}`,
      `  ${rationale}: ${verdictRationale}`,
    ]),
  ].join("\n");
};
