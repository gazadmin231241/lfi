import {
  appendFile,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

const runHeader = /^--- Run started: ([^;]+); iteration: (\d+) ---$/mu;

export interface RunLogContext {
  directory: string;
  startedAt: string;
  iteration: number;
  // Bytes a single log file may reach before its oldest whole runs are
  // dropped. Absent or zero keeps every run the retention window allows.
  maxFileBytes?: number;
  output?: RunOutput;
  // Called before an agent prints its first terminal line, so the run can
  // close the iteration header once the streamed output takes over.
  onAgentOutput?: () => void;
}

export interface RunOutput {
  log: (message: string) => void;
  error: (message: string) => void;
  /**
   * Writes to the run journal without printing. Detail worth keeping but not
   * worth a screenful — the full list behind a counted line — goes here. An
   * output backed by no journal has nothing to record.
   */
  record?: (message: string) => void;
  flush: () => Promise<void>;
}

export const redactSensitiveText = (source: string): string => {
  const secrets = Object.entries(process.env)
    .flatMap(([name, value]) =>
      value && value.length >= 8 && /token|secret|password|passwd|api_key|private_key|credential/iu.test(name)
        ? [value]
        : [],
    )
    .sort((left, right) => right.length - left.length);
  let redacted = source;
  // Match complete values before the assignment pattern can consume a word from them.
  for (const secret of secrets) {
    redacted = redacted.replaceAll(secret, "[REDACTED]");
  }
  return redacted
    .replace(/\bgithub_pat_[a-z0-9_]{10,}\b/giu, "[REDACTED]")
    .replace(/\bgh[pousr]_[a-z0-9]{10,}\b/giu, "[REDACTED]")
    .replace(/\bglpat-[a-z0-9_-]{10,}\b/giu, "[REDACTED]")
    .replace(/\b(?:sk|sess)-[a-z0-9_-]{10,}\b/giu, "[REDACTED]")
    .replace(
      /((?:token|secret|password|passwd|api_key|private_key|credentials?)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s]+)/giu,
      "$1[REDACTED]",
    );
};

const formatRunLogHeader = (runId: string, stage: number): string =>
  `\n--- Run started: ${runId}; iteration: ${stage} ---\n`;

export const formatRunLogSection = (
  runId: string,
  stage: number,
  content: string,
): string => `${formatRunLogHeader(runId, stage)}${content.trimEnd()}\n`;

export const splitRunLogSections = (source: string): string[] =>
  source.trimStart().split(/(?=^--- Run started: )/gmu);

export const runLogSectionMetadata = (
  section: string,
): { startedAt: string; iteration: number } | undefined => {
  const match = runHeader.exec(section);
  return match?.[1] && match[2]
    ? { startedAt: match[1], iteration: Number(match[2]) }
    : undefined;
};

/**
 * How far under its ceiling a trimmed log is left. Trimming rewrites the whole
 * file, so stopping exactly at the ceiling would make every later append spill
 * over and rewrite again; leaving headroom buys many cheap appends per rewrite.
 */
const TRIM_HEADROOM = 0.8;

/**
 * The sections a log keeps once it must fit a byte budget: the newest ones,
 * whole. A run is legible only in full, so the budget is spent from the tail
 * backwards and the newest run is always kept even when it alone exceeds it.
 */
const sectionsWithinLimit = (
  sections: readonly string[],
  maxBytes: number,
): string[] => {
  if (maxBytes <= 0) return [...sections];
  const kept: string[] = [];
  let size = 0;
  for (const section of [...sections].reverse()) {
    size += Buffer.byteLength(section, "utf8");
    if (kept.length > 0 && size > maxBytes) break;
    kept.unshift(section);
  }
  return kept;
};

/** The one shape a rewritten log takes, so every writer agrees on it. */
const writeRunLogSections = async (
  path: string,
  sections: readonly string[],
): Promise<void> => {
  await writeFile(path, `\n${sections.join("")}`);
};

/**
 * Drops whole runs from the head of a log until it fits `maxBytes`. Reads the
 * file only once it is actually over budget, so an append to a log within its
 * limit costs a `stat` and nothing more.
 */
const trimRunLogToLimit = async (
  path: string,
  maxBytes: number,
): Promise<void> => {
  if (maxBytes <= 0) return;
  const size = await stat(path).then((metadata) => metadata.size).catch(() => 0);
  if (size <= maxBytes) return;
  const sections = splitRunLogSections(await readFile(path, "utf8"));
  const kept = sectionsWithinLimit(sections, maxBytes * TRIM_HEADROOM);
  if (kept.length === sections.length) return;
  await writeRunLogSections(path, kept);
};

export interface RunLogStream {
  readonly path: string;
  writeLine: (line: string) => void;
  close: (footerLines?: readonly string[]) => Promise<void>;
}

/**
 * Opens a log section that writes command output line by line as it arrives,
 * so long-running validation or setup commands remain observable in real time.
 */
export const openRunLogStream = async (
  context: RunLogContext,
  name: string,
  headerLines: readonly string[] = [],
): Promise<RunLogStream> => {
  await mkdir(context.directory, { recursive: true });
  const path = join(context.directory, `${name}.log`);
  const header = `${formatRunLogHeader(context.startedAt, context.iteration)}${
    headerLines.length > 0 ? `${headerLines.join("\n")}\n` : ""
  }`;
  await appendFile(path, redactSensitiveText(header));
  let writes = Promise.resolve();
  const queue = (text: string): void => {
    writes = writes.then(() => appendFile(path, redactSensitiveText(text)));
  };
  return {
    path,
    writeLine: (line) => {
      queue(`${line}\n`);
    },
    close: async (footerLines = []) => {
      if (footerLines.length > 0) {
        queue(`${footerLines.join("\n")}\n`);
      }
      await writes;
      await trimRunLogToLimit(path, context.maxFileBytes ?? 0);
    },
  };
};

export const appendRunLog = async (
  context: RunLogContext,
  name: string,
  lines: readonly string[],
): Promise<string> => {
  await mkdir(context.directory, { recursive: true });
  const path = join(context.directory, `${name}.log`);
  await appendFile(
    path,
    redactSensitiveText(
      formatRunLogSection(
        context.startedAt,
        context.iteration,
        lines.join("\n"),
      ),
    ),
  );
  await trimRunLogToLimit(path, context.maxFileBytes ?? 0);
  return path;
};

export const createRunOutput = async (
  logsRoot: string,
  startedAt: string,
): Promise<RunOutput> => {
  await mkdir(logsRoot, { recursive: true });
  const path = join(logsRoot, "run.log");
  await appendFile(
    path,
    formatRunLogSection(startedAt, 0, ""),
  );
  let writes = Promise.resolve();
  const write = (message: string): void => {
    writes = writes.then(() => appendFile(path, `${message}\n`));
  };
  return {
    log: (message) => {
      const redacted = redactSensitiveText(message);
      console.log(redacted);
      write(redacted);
    },
    error: (message) => {
      const redacted = redactSensitiveText(message);
      console.error(redacted);
      write(redacted);
    },
    record: (message) => {
      write(redactSensitiveText(message));
    },
    flush: () => writes,
  };
};

const RUN_ARTIFACT_SUFFIXES = [
  "-review-findings.json",
  "-verification-verdicts.json",
] as const;

const isRunArtifact = (name: string): boolean =>
  RUN_ARTIFACT_SUFFIXES.some((suffix) => name.endsWith(suffix));

export const pruneExpiredRunLogs = async (
  logsRoot: string,
  options: {
    retentionDays: number;
    maxFileBytes?: number;
    activeRunName?: string;
    now?: Date;
  },
): Promise<string[]> => {
  const maxFileBytes = options.maxFileBytes ?? 0;
  if (options.retentionDays === 0 && maxFileBytes <= 0) return [];
  const entries = await readdir(logsRoot, { withFileTypes: true }).catch(() => []);
  // Zero retention keeps every run forever, which is the same policy as a
  // cutoff no timestamp can precede. Saying it once keeps the age rule and the
  // size rule from having to know about each other below.
  const cutoff =
    options.retentionDays === 0
      ? Number.NEGATIVE_INFINITY
      : (options.now ?? new Date()).getTime() -
        options.retentionDays * 24 * 60 * 60 * 1000;
  const removed: string[] = [];
  const expired = async (path: string): Promise<boolean> => {
    const modified = await stat(path)
      .then((metadata) => metadata.mtimeMs)
      .catch(() => Number.POSITIVE_INFINITY);
    return modified < cutoff;
  };

  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(".log")) {
      const path = join(logsRoot, entry.name);
      const source = await readFile(path, "utf8");
      const sections = splitRunLogSections(source);
      const retained = sections.filter((section) => {
        const timestamp = runLogSectionMetadata(section)?.startedAt;
        if (!timestamp) return true;
        const startedAt = new Date(timestamp).getTime();
        return Number.isNaN(startedAt) || startedAt >= cutoff;
      });
      const kept = sectionsWithinLimit(retained, maxFileBytes);
      if (kept.length === 0) {
        await rm(path, { force: true });
        removed.push(entry.name);
      } else if (kept.length !== sections.length) {
        await writeRunLogSections(path, kept);
      }
      continue;
    }
    // Review findings and verification verdicts are run artifacts too, but
    // they carry no run headers; their mtime is the only age they have. The
    // suffixes are the whole set on purpose: an unrelated .json filed here
    // later is not this function's to delete.
    if (entry.isFile() && isRunArtifact(entry.name)) {
      const path = join(logsRoot, entry.name);
      if (!(await expired(path))) continue;
      await rm(path, { force: true });
      removed.push(entry.name);
      continue;
    }
    if (entry.isDirectory() && entry.name === "failures") {
      const failuresRoot = join(logsRoot, entry.name);
      for (const failure of await readdir(failuresRoot, {
        withFileTypes: true,
      })) {
        if (!failure.isFile()) continue;
        const relativePath = join(entry.name, failure.name);
        const path = join(failuresRoot, failure.name);
        if (!(await expired(path))) continue;
        await rm(path, { force: true });
        removed.push(relativePath);
      }
      if ((await readdir(failuresRoot)).length === 0) {
        await rm(failuresRoot, { recursive: true, force: true });
        removed.push(entry.name);
      }
      continue;
    }
    if (!entry.isDirectory() || entry.name === options.activeRunName) continue;
    const path = join(logsRoot, entry.name);
    if (!(await expired(path))) continue;
    await rm(path, { recursive: true, force: true });
    removed.push(entry.name);
  }
  return removed.sort();
};
