import { localize, pluralizeRu, type Language } from "./i18n.js";

const terminalLineLimit = 120;

const lineCount = (count: number, language: Language): string =>
  `+${count} ${localize(
    language,
    count === 1 ? "line" : "lines",
    pluralizeRu(count, "строка", "строки", "строк"),
  )}`;

// Terminal lines are trimmed by code point so a multi-byte character can never
// be cut in half.
const truncate = (line: string): string => {
  const points = [...line];
  if (points.length <= terminalLineLimit) return line;
  return `${points.slice(0, terminalLineLimit - 1).join("")}…`;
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
 * Shortens a tool invocation for the terminal: file writes become their path,
 * chains keep their first command, and everything is capped to one line.
 */
export const compactCommandLine = (
  command: string,
  language: Language,
): string => {
  const heredoc = compactHeredoc(command, language);
  if (heredoc) return truncate(heredoc);
  const lines = command.split("\n").map((line) => line.trim()).filter(Boolean);
  if (lines.length > 1) {
    return truncate(`${lines[0]} (${lineCount(lines.length - 1, language)})`);
  }
  const segments = topLevelSegments(lines[0] ?? command);
  if (segments.length > 1) {
    return truncate(`${segments[0]} (+${segments.length - 1})`);
  }
  return truncate(command.trim());
};
