import { localize, pluralizeRu, type Language } from "./i18n.js";
import { redactSensitiveText } from "./logs.js";

// A repair-model prompt should carry a diagnosis, not a raw log dump: real
// validation failures observed in the field ran 350KB-1MB, and the bulk of
// that was a handful of lines repeated hundreds of times (deprecation
// warnings, per-request noise) with the actual failure buried inside. The
// full output is still written to the stage log file by the caller, minus the
// secrets that log redacts (see attempt-work.ts's appendRunLog next to
// recoverValidation) -
// this summary only shapes what goes into the prompt.
//
// A line is "repeated" if it appears at least this many times anywhere in
// the output (not just consecutively - noisy lines are typically interleaved
// with other output, e.g. one warning per request). Below this threshold,
// collapsing would strip context without meaningfully saving space.
const REPEAT_THRESHOLD = 3;

// Total lines kept once repeats are collapsed. Large enough to show a
// realistic failure (a stack trace, a handful of failing assertions) without
// re-admitting a wall of text.
const MAX_LINES = 200;

// A small slice from the start survives truncation because it usually shows
// which command ran and what it was doing (e.g. "$ npm test", suite banners).
// Everything else goes to the tail budget, because the actual failure is
// overwhelmingly reported last - assertion errors, non-zero exit summaries,
// stack traces all print after the noise that preceded them.
const HEAD_LINES = 20;
const TAIL_LINES = MAX_LINES - HEAD_LINES;

// Backstop for outputs that clear the line-count budget but still blow up in
// characters (e.g. a handful of very long minified stack lines or a single
// giant JSON blob). Keeps the tail for the same reason as the line budget.
const MAX_CHARS = 20000;

const repeatNote = (count: number, language: Language): string =>
  localize(
    language,
    `(repeated ${count} times)`,
    `(повторяется ${count} ${pluralizeRu(count, "раз", "раза", "раз")})`,
  );

// Russian agrees both the noun and the past-tense verb with the count, so each
// omission note picks the pair that matches the number it reports.
const linesOmittedNote = (count: number, language: Language): string =>
  localize(
    language,
    `... (${count} lines omitted; full output in the stage log) ...`,
    `... (${count} ${
      pluralizeRu(count, "строка", "строки", "строк")
    } ${
      pluralizeRu(count, "опущена", "опущены", "опущено")
    }; полный вывод в логе этапа) ...`,
  );

const charactersOmittedNote = (count: number, language: Language): string =>
  localize(
    language,
    `... (${count} characters omitted; full output in the stage log) ...`,
    `... (${count} ${
      pluralizeRu(count, "символ", "символа", "символов")
    } ${
      pluralizeRu(count, "опущен", "опущены", "опущено")
    }; полный вывод в логе этапа) ...`,
  );

// The stage log is written through `redactSensitiveText`, so the note promises
// a complete copy of the output there - never an unredacted one.
const noteLine = (language: Language): string =>
  localize(
    language,
    "(some lines were collapsed or omitted above; the full output is saved in the stage log)",
    "(часть строк выше свёрнута или опущена; полный вывод сохранён в логе этапа)",
  );

/**
 * Reduces a validation command's stdout/stderr to a form suitable for a
 * repair-model prompt: identical lines that repeat many times are shown once
 * with a count, and - if the result is still too long - only the head and
 * tail survive, since failures are almost always reported at the end.
 *
 * Pure and side-effect free so it can be unit tested without running any
 * commands. Callers are expected to redact secrets before or after calling
 * this; it never invents new text, so it cannot un-redact anything.
 *
 * `language` covers only the notes this function adds - the command's own
 * stdout and stderr are another tool's words and are never translated.
 */
export const summarizeValidationOutput = (
  text: string,
  language: Language,
): string => {
  if (!text) return text;
  const lines = text.split("\n");

  const counts = new Map<string, number>();
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);

  let collapsedAny = false;
  const seenRepeats = new Set<string>();
  const collapsed: string[] = [];
  for (const line of lines) {
    const count = counts.get(line) ?? 1;
    if (count >= REPEAT_THRESHOLD) {
      collapsedAny = true;
      if (seenRepeats.has(line)) continue;
      seenRepeats.add(line);
      collapsed.push(`${line} ${repeatNote(count, language)}`);
      continue;
    }
    collapsed.push(line);
  }

  let result = collapsed;
  let truncatedAny = false;
  if (result.length > MAX_LINES) {
    truncatedAny = true;
    const head = result.slice(0, HEAD_LINES);
    const tail = result.slice(result.length - TAIL_LINES);
    const omitted = result.length - head.length - tail.length;
    result = [
      ...head,
      linesOmittedNote(omitted, language),
      ...tail,
    ];
  }

  let joined = result.join("\n");
  if (joined.length > MAX_CHARS) {
    truncatedAny = true;
    const kept = joined.slice(joined.length - MAX_CHARS);
    const omittedChars = joined.length - kept.length;
    joined = `${charactersOmittedNote(omittedChars, language)}\n${kept}`;
  }

  if (!collapsedAny && !truncatedAny) return text;
  return `${joined}\n${noteLine(language)}`;
};

export interface ValidationObservation {
  exitCode: number;
  stdout: string;
  stderr: string;
  /**
   * What this run actually executed, when it differs from the configured
   * command - a gate told the commit under test is re-rendered per run, so the
   * diagnostic must quote the run that failed, not the first one.
   */
  command?: string;
}

export interface ValidationDiagnostic extends ValidationObservation {
  command: string;
}

export type ValidationRunContext =
  | { step: "initial" }
  | { step: "retry"; retry: number; repairAttempt?: number }
  | { step: "post-repair"; repairAttempt: number };

/**
 * Runs one validation command through bounded retries, one diagnostic callback,
 * and bounded repair rounds. Callers supply the runtime adapter and decide how
 * a final red diagnostic is presented; only an observed exit code of zero
 * produces `undefined`.
 */
export const recoverValidation = async (options: {
  command: string;
  language: Language;
  retryCount: number;
  repairAttempts: number;
  run: (context: ValidationRunContext) => Promise<ValidationObservation>;
  diagnose?: (diagnostic: ValidationDiagnostic) => Promise<void>;
  repair?: (
    diagnostic: ValidationDiagnostic,
    repairAttempt: number,
  ) => Promise<void>;
}): Promise<ValidationDiagnostic | undefined> => {
  const diagnosticFor = (
    observation: ValidationObservation,
  ): ValidationDiagnostic => ({
    command: redactSensitiveText(observation.command ?? options.command),
    exitCode: observation.exitCode,
    // Redact first, then summarize: summarization only ever drops or
    // annotates lines from its input, never invents new text, so running it
    // after redaction cannot resurface a secret that was already replaced.
    stdout: summarizeValidationOutput(
      redactSensitiveText(observation.stdout),
      options.language,
    ),
    stderr: summarizeValidationOutput(
      redactSensitiveText(observation.stderr),
      options.language,
    ),
  });
  const runWithRetries = async (
    repairAttempt?: number,
  ): Promise<ValidationObservation> => {
    let observation = await options.run(
      repairAttempt === undefined
        ? { step: "initial" }
        : { step: "post-repair", repairAttempt },
    );
    for (
      let retry = 0;
      observation.exitCode !== 0 && retry < options.retryCount;
      retry += 1
    ) {
      observation = await options.run({
        step: "retry",
        retry: retry + 1,
        ...(repairAttempt === undefined ? {} : { repairAttempt }),
      });
    }
    return observation;
  };

  let observation = await runWithRetries();
  if (observation.exitCode === 0) return undefined;
  await options.diagnose?.(diagnosticFor(observation));
  for (
    let repairAttempt = 1;
    observation.exitCode !== 0 &&
    options.repair &&
    repairAttempt <= options.repairAttempts;
    repairAttempt += 1
  ) {
    await options.repair(diagnosticFor(observation), repairAttempt);
    observation = await runWithRetries(repairAttempt);
  }
  return observation.exitCode === 0
    ? undefined
    : diagnosticFor(observation);
};
