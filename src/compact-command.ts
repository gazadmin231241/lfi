import { homedir } from "node:os";
import { sep } from "node:path";

import { localize, pluralizeRu, type Language } from "./i18n.js";

const terminalLineLimit = 120;

const lineCount = (count: number, language: Language): string =>
  `+${count} ${localize(
    language,
    count === 1 ? "line" : "lines",
    pluralizeRu(count, "строка", "строки", "строк"),
  )}`;

// Trimming the tail of a line drops the very part that identifies a path — the
// file name — so an overlong line keeps its head and its last path segment and
// loses the middle instead. Lines are cut by code point, never mid-character.
const truncate = (line: string): string => {
  const points = [...line];
  if (points.length <= terminalLineLimit) return line;
  const tail = [...(finalPathToken(line)?.split("/").pop() ?? "")];
  const head = terminalLineLimit - tail.length - 2;
  if (tail.length > 0 && head > 0) {
    return `${points.slice(0, head).join("")}…/${tail.join("")}`;
  }
  return `${points.slice(0, terminalLineLimit - 1).join("")}…`;
};

// The trailing word of a line, when it reads as a file path: `Read src/a/b.ts`.
// A URL is excluded — its host says far less than the head of the command that
// fetches it — and so is a final segment long enough to crowd out that head.
const finalPathToken = (line: string): string | undefined => {
  const token = /(?:^|\s)(\S*\/\S*)$/u.exec(line)?.[1];
  if (!token || token.includes("://")) return undefined;
  const segment = token.split("/").pop() ?? "";
  return segment.length > 0 && segment.length <= 40 ? token : undefined;
};

/**
 * Paths inside the run's own worktree are printed relative to it, and anything
 * else under the home directory keeps a `~`. The worktree prefix is the same on
 * every line of a run, so it carries no information and only costs width.
 */
const shortenPaths = (line: string, root: string | undefined): string => {
  const withoutRoot = root
    ? line.split(withTrailingSlash(root)).join("").split(root).join(".")
    : line;
  const home = homedir();
  return home && home !== "/"
    ? withoutRoot.split(withTrailingSlash(home)).join("~/")
    : withoutRoot;
};

const withTrailingSlash = (path: string): string =>
  path.endsWith("/") ? path : `${path}/`;

export interface FileToolInvocation {
  name: string;
  path: string | undefined;
  range: string | undefined;
  query: string | undefined;
}

const relativeToolPath = (path: string, root: string): string => {
  const prefix = root.endsWith(sep) ? root : root + sep;
  if (path === root || path === prefix) return ".";
  if (path.startsWith(prefix)) return path.slice(prefix.length);
  const home = homedir() + sep;
  return path.startsWith(home) ? `~${sep}${path.slice(home.length)}` : path;
};

/** Reserve terminal space for the location before shortening a search query. */
export const formatFileToolInvocation = (
  { name, path, range, query }: FileToolInvocation,
  root?: string,
): string => {
  const location = path ? (root === undefined ? path : relativeToolPath(path, root)) + (range ?? "") : "";
  const escapedLocation = location.replace(/[\u0000-\u001f\u007f]/gu, (character) =>
    JSON.stringify(character).slice(1, -1),
  );
  let shownQuery = query;
  if (root !== undefined && query !== undefined) {
    const queryLimit = Math.max(1, terminalLineLimit - [...name].length - [...escapedLocation].length - 4);
    const characters = [...query];
    if (characters.length > queryLimit) shownQuery = characters.slice(0, queryLimit - 1).join("") + "…";
  }
  return [name, shownQuery === undefined ? "" : JSON.stringify(shownQuery), escapedLocation]
    .filter(Boolean)
    .join(" ");
};

const unquote = (path: string): string =>
  /^(['"]).*\1$/u.test(path) ? path.slice(1, -1) : path;

// `cat > path <<'EOF'`, `cat >> path <<EOF`, `tee path <<EOF`, `tee -a path …`.
const heredocHead =
  /^\s*(?:cat|tee)\s+(-a\s+)?(>>|>)?\s*("[^"]*"|'[^']*'|[^\s<>]+)\s*<<-?\s*(?:['"]?)([A-Za-z_][A-Za-z0-9_]*)/u;

const compactHeredoc = (
  command: string,
  language: Language,
): string | undefined => {
  const lines = command.split("\n");
  const head = heredocHead.exec(lines[0] ?? "");
  if (!head) return undefined;
  const [, appendFlag, redirect, rawPath, delimiter] = head;
  const body = lines.slice(1);
  const end = body.findIndex((line) => line.trim() === delimiter);
  const bodyLines = end === -1 ? body.length : end;
  const verb = appendFlag || redirect === ">>" ? "append" : "write";
  return `${verb} ${unquote(rawPath ?? "")} (${lineCount(bodyLines, language)})`;
};

// A deliberately shallow scan: it only has to survive quotes well enough to
// count the segments of a chained command, never to parse shell grammar.
const topLevelSegments = (command: string): readonly string[] => {
  const segments: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index] as string;
    if (quote) {
      current += character;
      if (character === "\\" && quote === '"') {
        current += command[index + 1] ?? "";
        index += 1;
      } else if (character === quote) quote = undefined;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      current += character;
      continue;
    }
    if (character === "\\") {
      current += character + (command[index + 1] ?? "");
      index += 1;
      continue;
    }
    const pair = command.slice(index, index + 2);
    if (pair === "&&" || pair === "||") {
      segments.push(current);
      current = "";
      index += 1;
      continue;
    }
    if (character === ";") {
      segments.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  segments.push(current);
  return segments.map((segment) => segment.trim()).filter(Boolean);
};

/**
 * Shortens a tool invocation for the terminal: paths shed the worktree they
 * live in, file writes become their path, chains keep their first command, and
 * everything is capped to one line.
 */
export const compactCommandLine = (
  rawCommand: string,
  language: Language,
  root?: string,
): string => {
  const command = shortenPaths(rawCommand, root);
  const heredoc = compactHeredoc(command, language);
  if (heredoc) return truncate(heredoc);
  const lines = command.split("\n").map((line) => line.trim()).filter(Boolean);
  if (lines.length > 1) {
    return truncate(`${lines[0]} (${lineCount(lines.length - 1, language)})`);
  }
  const segments = topLevelSegments(lines[0] ?? command);
  const meaningful = dropLeadingDirectoryChanges(segments);
  if (meaningful.length > 1) {
    return truncate(`${meaningful[0]} (+${meaningful.length - 1})`);
  }
  return truncate(meaningful[0] ?? command.trim());
};

/** Agents prefix every shell call with `cd <worktree> &&`; that is noise, not the command. */
const dropLeadingDirectoryChanges = (segments: readonly string[]): readonly string[] => {
  let index = 0;
  while (index < segments.length - 1 && /^cd(\s|$)/.test(segments[index] ?? "")) index += 1;
  return segments.slice(index);
};
