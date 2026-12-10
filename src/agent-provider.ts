import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  compactCommandLine,
  formatFileToolInvocation,
  type FileToolInvocation,
} from "./compact-command.js";

export { compactCommandLine } from "./compact-command.js";
import {
  completionBlockClose,
  completionBlockOpen,
  extractCompletionResult,
  type CompletionFailure,
} from "./completion-result.js";
import type { ReasoningEffort } from "./config.js";
import { localize, type Language } from "./i18n.js";
import { jsonRecord, numberField, stringField } from "./json-fields.js";
// The mechanism comes from its own module rather than through the boundary: the
// boundary imports this file for the agent profiles, and asking it back for a
// value would close that circle.
import {
  resolveIsolationMechanism,
  type IsolationProvider,
} from "./isolation-mechanism.js";
import {
  openIsolationSession,
  resolveGitIdentity,
  type IsolationSession,
} from "./isolation-provider.js";
import {
  formatRunLogSection,
  redactSensitiveText,
  type RunLogContext,
} from "./logs.js";
import {
  createUsageAccumulator,
  formatUsageLine,
  readEventUsage,
  usageLabel,
} from "./agent-usage.js";
import { addUsage, totalInputTokens, type TokenUsage } from "./run-metrics.js";
import { isShutdownRequested } from "./process.js";
import {
  extractProviderLimitResetHint,
  isProviderLimitError,
} from "./provider-limit.js";

export {
  extractProviderLimitResetHint,
  isProviderLimitError,
} from "./provider-limit.js";

export const agentProviders = ["codex", "claude", "pi", "dsh", "agy"] as const;
export type AgentProvider = (typeof agentProviders)[number];
export const defaultAgentProvider: AgentProvider = "codex";

/**
 * The DeepSeek Harness profile LFI boots. It is created by `lfi init`, carries
 * the shipped headless bundle plus LFI's own event-stream bundle, and is never
 * one of the harness's own auto-initialized profiles.
 */
export const dshProfileName = "lfi";

// How long an agent may stay quiet after its completion block before LFI ends
// the process itself. Long enough for trailing events, short enough that a
// stuck agent costs seconds instead of the whole idle timeout.
const completionGraceMs = 20_000;

export const isAgentProvider = (value: string): value is AgentProvider =>
  agentProviders.some((agent) => agent === value);

export interface AgentProfile {
  paths: readonly string[];
  stateDirectory: string;
  /** Paths the sandbox must keep writable, such as the agent's own state. */
  writablePaths: readonly string[];
  skillsDirectory: string;
}

// Codex honours CODEX_HOME and Claude Code honours CLAUDE_CONFIG_DIR (desktop
// integrations such as Orca relocate them), so the profile must follow them or
// the sandbox isolates the wrong directory.
const stateDirectoryByAgent: Record<
  AgentProvider,
  (homeDirectory: string, environment: NodeJS.ProcessEnv) => string
> = {
  codex: (homeDirectory, environment) =>
    environment.CODEX_HOME?.trim() || join(homeDirectory, ".codex"),
  pi: (homeDirectory) => join(homeDirectory, ".pi", "agent"),
  claude: (homeDirectory, environment) =>
    environment.CLAUDE_CONFIG_DIR?.trim() || join(homeDirectory, ".claude"),
  dsh: (homeDirectory, environment) =>
    environment.DSH_HOME?.trim() || join(homeDirectory, ".dsh"),
  agy: (homeDirectory) => join(homeDirectory, ".gemini", "antigravity-cli"),
};

const profilePathsByAgent: Record<AgentProvider, (stateDirectory: string) => readonly string[]> = {
  codex: (stateDirectory) => [
    join(stateDirectory, "config.toml"),
    join(stateDirectory, "hooks"),
    join(stateDirectory, "agents"),
    join(stateDirectory, "AGENTS.md"),
    join(stateDirectory, "auth.json"),
  ],
  pi: (stateDirectory) => [
    join(stateDirectory, "settings.json"),
    join(stateDirectory, "extensions"),
    join(stateDirectory, "agents"),
    join(stateDirectory, "subagents.json"),
    join(stateDirectory, "AGENTS.md"),
    join(stateDirectory, "auth.json"),
  ],
  claude: (stateDirectory) => [
    join(stateDirectory, "settings.json"),
    join(stateDirectory, ".credentials.json"),
    join(stateDirectory, "agents"),
    join(stateDirectory, "skills"),
    join(stateDirectory, "plugins"),
    join(stateDirectory, "CLAUDE.md"),
  ],
  dsh: (stateDirectory) => [
    join(stateDirectory, "profiles"),
    join(stateDirectory, "settings.yaml"),
    join(stateDirectory, "cordis.patch.yml"),
    join(stateDirectory, ".credentials.yaml"),
    join(stateDirectory, ".env"),
  ],
  agy: (stateDirectory) => [join(stateDirectory, "settings.json")],
};

// Claude Code keeps its account and project state in ~/.claude.json, one level
// above its state directory, so the sandbox has to keep that file writable too
// or the agent starts unauthenticated.
const writablePathsByAgent: Record<
  AgentProvider,
  (stateDirectory: string, homeDirectory: string) => readonly string[]
> = {
  codex: (stateDirectory) => [stateDirectory],
  pi: (stateDirectory) => [stateDirectory],
  claude: (stateDirectory, homeDirectory) => [
    stateDirectory,
    join(homeDirectory, ".claude.json"),
  ],
  // The harness heals its profile symlink farm and appends its session log on
  // every launch, so its whole home stays writable.
  dsh: (stateDirectory) => [stateDirectory],
  agy: (stateDirectory) => [stateDirectory],
};

const sharedSkillsDirectory = (homeDirectory: string): string =>
  join(homeDirectory, ".agents", "skills");

export const resolveAgentProfile = (
  agent: AgentProvider,
  homeDirectory: string,
  environment: NodeJS.ProcessEnv = process.env,
): AgentProfile => {
  const stateDirectory = stateDirectoryByAgent[agent](homeDirectory, environment);
  return {
    paths: profilePathsByAgent[agent](stateDirectory),
    stateDirectory,
    writablePaths: writablePathsByAgent[agent](stateDirectory, homeDirectory),
    skillsDirectory: sharedSkillsDirectory(homeDirectory),
  };
};

export const skillPlaceholder = (skill: string): string => `{{SKILL:${skill}}}`;

export const expandSkillPlaceholders = (
  agent: AgentProvider,
  prompt: string,
): string =>
  prompt.replaceAll(/\{\{SKILL:([A-Za-z0-9][A-Za-z0-9-]*)\}\}/gu, (_placeholder, skill: string) => {
    switch (agent) {
      case "codex":
        return `$${skill}`;
      case "pi":
        return `/skill:${skill}`;
      case "claude":
        return `/${skill}`;
      // The harness publishes its skills as a `skill` tool taking a name, with
      // no user-facing sigil a headless prompt could carry.
      case "dsh":
      case "agy":
        return `the "${skill}" skill`;
    }
  });

export const supportsReasoningEffort = (
  agent: AgentProvider,
  reasoning: ReasoningEffort,
): boolean => {
    switch (agent) {
      case "codex":
        return true;
      case "pi":
        return reasoning !== "ultra";
      // Claude Code's --effort stops at max; it has no ultra level.
      case "claude":
        return reasoning !== "ultra";
      case "dsh":
      case "agy":
        return reasoning !== "ultra";
  }
};

/**
 * LFI's six reasoning levels onto the DeepSeek adapter's four. Its `off`
 * disables thinking entirely and no LFI level asks for that, so the mapping
 * stays inside `low | high | max` and keeps the scale monotonic; `ultra` has no
 * equivalent and is rejected before a run starts.
 */
const dshReasoningByEffort: Record<Exclude<ReasoningEffort, "ultra">, string> = {
  low: "low",
  medium: "low",
  high: "high",
  xhigh: "max",
  max: "max",
};

export const dshReasoningEffort = (reasoning: ReasoningEffort): string =>
  reasoning === "ultra" ? "max" : dshReasoningByEffort[reasoning];

/** The harness route LFI selects when a model names none of its own. */
export const defaultDshProvider = "deepseek-official";

export const defaultDshPreset = "standard";

export interface DshModelSelection {
  preset: string;
  provider: string;
  model?: string;
}

/**
 * Split a configured dsh model into preset, harness provider route, and model id.
 * Supports:
 * - `<preset>/<route>/<model>` (e.g. `minimal/opencode-go/deepseek-v4-pro`)
 * - `<route>/<model>` (e.g. `opencode-go/deepseek-v4-pro`, defaults to `standard` preset)
 * - `<model>` (e.g. `deepseek-v4-pro`, defaults to `standard` preset and `deepseek-official` route)
 */
export const dshModelSelection = (model?: string): DshModelSelection => {
  const trimmed = model?.trim();
  if (!trimmed) return { preset: defaultDshPreset, provider: defaultDshProvider };
  const parts = trimmed.split("/").filter(Boolean);
  const [first, second, ...rest] = parts;
  if (first && second && rest.length > 0) {
    return {
      preset: first,
      provider: second,
      model: rest.join("/"),
    };
  }
  if (first && second) {
    return {
      preset: defaultDshPreset,
      provider: first,
      model: second,
    };
  }
  return {
    preset: defaultDshPreset,
    provider: defaultDshProvider,
    model: trimmed,
  };
};

export interface AgentRunResult {
  exitCode: number;
  status: "completed" | "incomplete" | undefined;
  /** Why the completion block could not be read, when it could not be. */
  completionFailure: CompletionFailure | undefined;
  summary: string;
  unavailableModel: boolean;
  unsupportedReasoning: boolean;
  /** The provider ran out of session/usage allowance for this run. */
  providerLimitReached: boolean;
  /**
   * The provider's own text for when its limit resets, verbatim (never
   * parsed into a date; format and locale are the provider's choice).
   * Present only when providerLimitReached is true and the message named one.
   */
  providerLimitResetHint: string | undefined;
  /** What the invocation cost, as its provider reported it. */
  usage: TokenUsage;
  /** Every token the model read: fresh input plus cache reads and writes. */
  totalInputTokens: number | undefined;
  /** Wall-clock time the agent process was running. */
  durationMs: number;
  /**
   * Everything the agent said, unredacted and in order. It stays in memory for
   * callers that read a structured answer beside the completion block.
   */
  agentMessages: string;
}

const unavailableModelErrorByAgent: Record<AgentProvider, RegExp> = {
  codex:
    /model_not_found|unsupported model|model\b[^\n]*(?:not (?:available|found|supported)|does not exist|do not have access)/iu,
  pi:
    /(?:no model found matching|model\b[^\n]*(?:not (?:available|found|supported)|does not exist|do not have access))/iu,
  claude:
    /(?:invalid model name|unknown model|model\b[^\n]*(?:not (?:available|found|supported)|does not exist|do not have access))/iu,
  // The harness passes an unlisted model id straight through, so an unavailable
  // one only surfaces as the provider's own rejected request.
  dsh:
    /(?:model not exist|invalid model|model\b[^\n]*(?:not (?:available|found|supported)|does not exist|do not have access))/iu,
  agy:
    /(?:unknown model|invalid model|model\b[^\n]*(?:not (?:available|found|supported)|does not exist|do not have access))/iu,
};

export const isUnavailableModelError = (
  agent: AgentProvider,
  message: string,
): boolean => unavailableModelErrorByAgent[agent].test(message);

/**
 * A reasoning level the selected route and model do not offer. Only the harness
 * can report this: codex, pi and claude take the level as a command-line flag
 * their own argument parsing accepts or rejects, so one they cannot serve never
 * reaches a provider. dsh instead selects a `{provider, model}` pair whose
 * offered efforts are a catalog fact of that route, and refuses before any
 * network request. LFI surfaces that refusal as the configuration error it is
 * rather than asking for some neighbouring level the model does offer.
 */
const unsupportedReasoningError =
  /UNSUPPORTED_REASONING_EFFORT|does not support reasoning effort/iu;

export const isUnsupportedReasoningError = (
  agent: AgentProvider,
  message: string,
): boolean => agent === "dsh" && unsupportedReasoningError.test(message);

export interface AgentInvocationOptions {
  agent: AgentProvider;
  cwd: string;
  prompt: string;
  model: string;
  reasoning: ReasoningEffort;
  gitDirectory: string;
  writableDirectories?: readonly string[];
  /** Tool names withheld from the agent, such as tools registered by extensions. */
  excludedTools?: readonly string[];
  /** The boundary the agent will run inside, when one of its own would clash. */
  isolationProvider?: IsolationProvider;
}

export interface AgentInvocation {
  command: string;
  args: string[];
  input: string;
  /** Variables this invocation adds to the sanitized agent environment. */
  environment?: Readonly<Record<string, string>>;
}

export const buildAgentInvocation = (
  options: AgentInvocationOptions,
): AgentInvocation => {
  if (options.agent === "pi") {
    const args = [
      "--mode",
      "json",
      "--no-session",
      "--model",
      options.model,
      "--thinking",
      options.reasoning,
    ];
    // Codex has no equivalent flag, so a denylist only reaches pi.
    if (options.excludedTools?.length) {
      args.push("--exclude-tools", options.excludedTools.join(","));
    }
    return { command: "pi", args, input: options.prompt };
  }
  if (options.agent === "claude") {
    // Claude Code has no working-directory flag; the process cwd decides the
    // workspace, and every other directory has to be declared with --add-dir.
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      // stream-json refuses to emit anything without it.
      "--verbose",
      "--no-session-persistence",
      "--dangerously-skip-permissions",
      "--add-dir",
      options.gitDirectory,
    ];
    for (const directory of options.writableDirectories ?? []) {
      args.push("--add-dir", directory);
    }
    args.push("--effort", options.reasoning);
    if (options.excludedTools?.length) {
      args.push("--disallowed-tools", options.excludedTools.join(","));
    }
    if (options.model) args.push("--model", options.model);
    return { command: "claude", args, input: options.prompt };
  }
  if (options.agent === "agy") {
    const args = [
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--dangerously-skip-permissions",
      "--add-dir", options.gitDirectory,
      "--effort", options.reasoning,
    ];
    for (const directory of options.writableDirectories ?? []) {
      args.push("--add-dir", directory);
    }
    if (options.model) args.push("--model", options.model);
    // Send one turn over stdin so long prompts stay out of the argument list.
    const input = JSON.stringify({ event: "user", message: { content: options.prompt } });
    return { command: "agy", args, input: `${input}\n` };
  }
  if (options.agent === "dsh") {
    // The harness has no flags for model, effort, or a tool denylist: every one
    // of them is a row in the composed plugin tree. LFI's bundle patch reads
    // them from the environment so the layer itself can stay static, and the
    // prompt is the profile app's positional argument rather than stdin.
    const selection = dshModelSelection(options.model);
    return {
      command: "dsh",
      args: ["--profile", dshProfileName, options.prompt],
      input: "",
      environment: {
        ...(selection.preset ? { LFI_DSH_PRESET: selection.preset } : {}),
        LFI_DSH_REASONING: dshReasoningEffort(options.reasoning),
        LFI_DSH_PROVIDER: selection.provider,
        ...(selection.model ? { LFI_DSH_MODEL: selection.model } : {}),
        ...(options.excludedTools?.length
          ? { LFI_DSH_DENIED_TOOLS: options.excludedTools.join(",") }
          : {}),
        // The harness confines writes to one workspace root and has no
        // equivalent of --add-dir, so LFI's own sandbox is the boundary and the
        // agent is left unconfined inside it.
        DSH_PERMISSION_MODE: "danger-full-access",
      },
    };
  }
  // Codex builds its own sandbox from Seatbelt, and macOS refuses to apply a
  // second Seatbelt profile inside the first, so where LFI's boundary is already
  // Seatbelt the agent's own layer has to stand down — the enclosing boundary is
  // the boundary, exactly as it already is for dsh.
  const nestedSeatbelt =
    resolveIsolationMechanism(options.isolationProvider ?? "none") === "seatbelt";
  const args = [
    "--ask-for-approval",
    "never",
    "exec",
    "--json",
    "--sandbox",
    nestedSeatbelt ? "danger-full-access" : "workspace-write",
    "--add-dir",
    options.gitDirectory,
  ];
  for (const directory of options.writableDirectories ?? []) {
    args.push("--add-dir", directory);
  }
  args.push(
    "-c",
    `model_reasoning_effort="${options.reasoning}"`,
    "-c",
    "sandbox_workspace_write.network_access=true",
    "-C",
    options.cwd,
  );
  if (options.model) args.push("--model", options.model);
  args.push("-");
  return { command: options.agent, args, input: options.prompt };
};

interface AgentEventSummary {
  text: string;
  showInTerminal: boolean;
  agentMessage: boolean;
  error: boolean;
  /** The agent protocol reported a failed turn, even if the process exited 0. */
  failedTurn?: boolean;
  // The task log keeps the full invocation while the terminal shortens it.
  terminalCommand?: string;
  terminalFileTool?: FileToolInvocation;
}

const progressLine = (text: string, showInTerminal = true): AgentEventSummary => ({
  text,
  showInTerminal,
  agentMessage: false,
  error: false,
});

export const formatToolInvocation = (
  toolName: string,
  args?: Record<string, unknown>,
): string => {
  if (!args) return toolName;
  const command = stringField(args, "command");
  if (command) return command;

  const path = stringField(args, "path") ?? stringField(args, "file_path");
  if (path) {
    if (Array.isArray(args.view_range) && args.view_range.length === 2) {
      const [start, end] = args.view_range;
      if (typeof start === "number" && typeof end === "number") {
        return `${toolName} ${path}:${start}-${end}`;
      }
    }
    const offset = numberField(args, "offset");
    const limit = numberField(args, "limit");
    if (offset !== undefined && limit !== undefined && limit > 0) {
      return `${toolName} ${path}:${offset}-${offset + limit - 1}`;
    }
    if (offset !== undefined) {
      return `${toolName} ${path}:${offset}`;
    }
    return `${toolName} ${path}`;
  }

  return toolName;
};

// Agents edit files by piping heredocs through the shell, so the raw invocation
// can be a whole file body. The terminal gets the compacted form; the task log
// keeps the command as it was issued.
const toolInvocationLine = (
  toolName: string,
  args?: Record<string, unknown>,
): AgentEventSummary => {
  const invocation = formatToolInvocation(toolName, args);
  return { ...progressLine(`$ ${invocation}`), terminalCommand: invocation };
};

// Reasoning arrives as free-form prose; the terminal only carries its headline
// so a long chain of thought cannot bury the agent messages around it.
const reasoningHeadline = (reasoning: string): string => {
  const headline = reasoning
    .split("\n")
    .map((line) => line.replaceAll("*", "").replaceAll("#", "").trim())
    .find(Boolean) ?? "";
  return headline.length > 160 ? `${headline.slice(0, 159)}…` : headline;
};

const piContentParts = (
  content: unknown,
  type: string,
  field: string,
): readonly string[] => {
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => {
    const record = jsonRecord(part);
    if (!record || record.type !== type) return [];
    const value = stringField(record, field);
    return value ? [value] : [];
  });
};

const piEventSummaries = (
  event: Record<string, unknown>,
  type: string | undefined,
): readonly AgentEventSummary[] => {
  if (type === "tool_execution_start") {
    const args = jsonRecord(event.args);
    const toolName = stringField(event, "toolName") ?? "tool";
    return [toolInvocationLine(toolName, args)];
  }
  const message = jsonRecord(event.message);
  if (type !== "message_end" || !message) return [];
  if (stringField(message, "role") !== "assistant") return [];
  const summaries = piContentParts(message.content, "thinking", "thinking")
    .map(reasoningHeadline)
    .filter(Boolean)
    .map((headline) => progressLine(headline));
  const errorMessage = stringField(message, "errorMessage");
  const text = [
    piContentParts(message.content, "text", "text").join("\n"),
    errorMessage ?? "",
  ].filter(Boolean).join("\n");
  if (!text) return summaries;
  return [
    ...summaries,
    {
      text,
      showInTerminal: !errorMessage,
      agentMessage: true,
      error: Boolean(errorMessage),
    },
  ];
};

const claudeEventSummaries = (
  event: Record<string, unknown>,
  type: string | undefined,
): readonly AgentEventSummary[] => {
  if (type === "assistant") {
    const message = jsonRecord(event.message);
    if (!message || !Array.isArray(message.content)) return [];
    return message.content.flatMap((part): readonly AgentEventSummary[] => {
      const record = jsonRecord(part);
      if (!record) return [];
      if (record.type === "thinking") {
        const headline = reasoningHeadline(stringField(record, "thinking") ?? "");
        return headline ? [progressLine(headline)] : [];
      }
      if (record.type === "tool_use") {
        const input = jsonRecord(record.input);
        const name = stringField(record, "name") ?? "tool";
        return [toolInvocationLine(name, input)];
      }
      if (record.type === "text") {
        const text = stringField(record, "text") ?? "";
        return text
          ? [{ text, showInTerminal: true, agentMessage: true, error: false }]
          : [];
      }
      return [];
    });
  }
  if (type !== "result") return [];
  const summaries: AgentEventSummary[] = [];
  // A failed turn carries its reason here rather than in an assistant message,
  // so the summary would otherwise lose the only explanation of the failure.
  const failure = event.is_error === true ? stringField(event, "result") : undefined;
  if (failure) {
    summaries.push({
      text: failure,
      showInTerminal: false,
      // Counted as an agent message so the reason survives into the summary
      // even when the run ends without a completion block.
      agentMessage: true,
      error: true,
    });
  }
  return summaries;
};

// The harness streams its durable session log through LFI's own dsh-lfi-stream
// bundle, so the shapes here are the session event types rather than a CLI's
// output format. The runner's trailing plain-text line is not JSON and is
// dropped by the parser above.
const dshEventSummaries = (
  event: Record<string, unknown>,
  type: string | undefined,
): readonly AgentEventSummary[] => {
  const data = jsonRecord(event.data);
  if (!data) return [];
  if (type === "assistant/message") {
    const message = jsonRecord(data.message);
    const summaries: AgentEventSummary[] = Array.isArray(message?.content)
      ? message.content.flatMap((part): readonly AgentEventSummary[] => {
          const record = jsonRecord(part);
          if (!record) return [];
          if (record.type === "reasoning") {
            const headline = reasoningHeadline(stringField(record, "text") ?? "");
            return headline ? [progressLine(headline)] : [];
          }
          if (record.type === "text") {
            const text = stringField(record, "text") ?? "";
            return text
              ? [{ text, showInTerminal: true, agentMessage: true, error: false }]
              : [];
          }
          return [];
        })
      : [];
    return summaries;
  }
  if (type === "tool/call") {
    const name = stringField(data, "name") ?? "tool";
    const parsed = ((): Record<string, unknown> | undefined => {
      try {
        return jsonRecord(JSON.parse(stringField(data, "arguments") ?? ""));
      } catch {
        return undefined;
      }
    })();
    return [toolInvocationLine(name, parsed)];
  }
  if (type !== "turn/end") return [];
  const reason = jsonRecord(data.reason);
  const kind = reason ? stringField(reason, "kind") : undefined;
  if (kind === undefined || kind === "completed") return [];
  const error = reason ? jsonRecord(reason.error) : undefined;
  const detail = error
    ? `${stringField(error, "code") ?? "UNKNOWN"}: ${stringField(error, "message") ?? ""}`
    : "";
  return [{
    text: [`turn ended: ${kind}`, detail].filter(Boolean).join(" "),
    showInTerminal: false,
    // Counted as an agent message so the reason survives into the summary even
    // when the run ends without a completion block.
    agentMessage: true,
    error: true,
  }];
};

const codexEventSummaries = (
  event: Record<string, unknown>,
  type: string | undefined,
): readonly AgentEventSummary[] => {
  const item = jsonRecord(event.item);
  if (type === "item.completed" && item && stringField(item, "type") === "agent_message") {
    return [{
      text: stringField(item, "text") ?? "",
      showInTerminal: true,
      agentMessage: true,
      error: false,
    }];
  }
  if (type === "item.completed" && item && stringField(item, "type") === "reasoning") {
    const headline = reasoningHeadline(stringField(item, "text") ?? "");
    return headline ? [progressLine(headline)] : [];
  }
  if (type === "item.started" && item && stringField(item, "type") === "command_execution") {
    return [toolInvocationLine("command", {
      command: stringField(item, "command") ?? "command",
    })];
  }
  return [];
};

const agyEventSummaries = (
  event: Record<string, unknown>,
  type: string | undefined,
): readonly AgentEventSummary[] => {
  if (type === "result") {
    const result = jsonRecord(event.result);
    if (!result) return [];
    if (result.status !== "SUCCESS") {
      const text = stringField(result, "error") ?? `agy: ${stringField(result, "status") ?? "ERROR"}`;
      return [{ text, showInTerminal: false, agentMessage: true, error: true, failedTurn: true }];
    }
    // The terminal result carries the complete answer. Deltas may split the
    // completion block or the structured response from a planning turn.
    const text = stringField(result, "response");
    return text ? [{ text, showInTerminal: true, agentMessage: true, error: false }] : [];
  }
  if (type !== "step_update") return [];
  const step = jsonRecord(event.step_update);
  if (step?.step_type !== "tool" || step.state !== "DONE") return [];
  const tool = jsonRecord(step.tool_info);
  const parameters = jsonRecord(tool?.parameters) ?? {};
  const name = stringField(step, "tool_name") ?? "tool";
  if (name === "run_command") {
    return [toolInvocationLine(name, { command: stringField(parameters, "CommandLine") })];
  }
  const query = name === "grep_search" || name === "find_by_name"
    ? stringField(parameters, name === "grep_search" ? "Query" : "Pattern")
    : undefined;
  const path = stringField(parameters, "Path")
    ?? stringField(parameters, "TargetFile")
    ?? stringField(parameters, "AbsolutePath")
    ?? stringField(parameters, "SearchPath")
    ?? stringField(parameters, "SearchDirectory")
    ?? stringField(parameters, "DirectoryPath");
  const start = numberField(parameters, "StartLine");
  const end = numberField(parameters, "EndLine");
  const range = end !== undefined ? `:${start ?? 1}-${end}` : start !== undefined ? `:${start}` : undefined;
  const invocation = {
    name: redactSensitiveText(name),
    path: path === undefined ? undefined : redactSensitiveText(path),
    // A partial match on an assignment may cover only the first word of a secret.
    query: query === undefined || redactSensitiveText(query) === query ? query : "[REDACTED]",
    range,
  };
  return [{
    ...progressLine(`$ ${formatFileToolInvocation(invocation)}`),
    terminalFileTool: invocation,
  }];
};

const eventSummariesByAgent: Record<
  AgentProvider,
  (event: Record<string, unknown>, type: string | undefined) => readonly AgentEventSummary[]
> = {
  codex: codexEventSummaries,
  pi: piEventSummaries,
  claude: claudeEventSummaries,
  dsh: dshEventSummaries,
  agy: agyEventSummaries,
};

export interface AgentEventReading {
  summaries: readonly AgentEventSummary[];
  /** The usage this one event reported, if it reported any. */
  usage: TokenUsage | undefined;
}

export const readAgentEvent = (
  agent: AgentProvider,
  line: string,
): AgentEventReading => {
  try {
    const event = jsonRecord(JSON.parse(line));
    if (!event) return { summaries: [], usage: undefined };
    const type = stringField(event, agent === "agy" ? "event" : "type");
    return {
      summaries: eventSummariesByAgent[agent](event, type),
      usage: readEventUsage(agent, event, type),
    };
  } catch {
    return { summaries: [], usage: undefined };
  }
};

type AgentRunOptions = {
  agent: AgentProvider;
  cwd: string;
  prompt: string;
  model: string;
  reasoning: ReasoningEffort;
  gitDirectory: string;
  log: RunLogContext;
  logName: string;
  idleTimeoutMinutes: number;
  isolationProvider: IsolationProvider;
  prefix: string;
  language: Language;
  session?: IsolationSession;
  writableDirectories?: readonly string[];
  excludedTools?: readonly string[];
  completionGraceMs?: number;
};

const runAgentInvocation = async (
  options: AgentRunOptions,
): Promise<AgentRunResult> => {
  if (
    !options.prompt.includes(completionBlockOpen) ||
    !options.prompt.includes(completionBlockClose)
  ) {
    throw new Error(localize(
      options.language,
      `The prompt must instruct the agent to emit an LFI completion block using ${completionBlockOpen} and ${completionBlockClose}.`,
      `Prompt должен требовать от агента блок завершения LFI с тегами ${completionBlockOpen} и ${completionBlockClose}.`,
    ));
  }
  await mkdir(options.log.directory, { recursive: true });
  const compactPath = join(options.log.directory, `${options.logName}.log`);
  await appendFile(
    compactPath,
    formatRunLogSection(
      options.log.startedAt,
      options.log.iteration,
      "",
    ),
  );
  const agentMessages: string[] = [];
  const agentErrors: string[] = [];
  let logWrites = Promise.resolve();
  const appendDetail = (content: string): void => {
    const redacted = redactSensitiveText(content);
    logWrites = logWrites.then(() => appendFile(compactPath, redacted));
  };
  // Some agents keep their process alive after their final answer, which would
  // otherwise cost the run an idle timeout and discard the finished work. Once
  // the completion block has arrived, a quiet grace period ends the process.
  const completionGrace = new AbortController();
  let completionTimer: NodeJS.Timeout | undefined;
  let closedAfterCompletion = false;
  let failedTurn = false;
  const armCompletionGrace = (): void => {
    if (completionTimer) clearTimeout(completionTimer);
    completionTimer = setTimeout(() => {
      closedAfterCompletion = true;
      completionGrace.abort();
    }, options.completionGraceMs ?? completionGraceMs);
    completionTimer.unref();
  };
  const usage = createUsageAccumulator(options.agent);
  const recordEvent = (line: string): void => {
    const reading = readAgentEvent(options.agent, line);
    if (reading.usage) {
      usage.add(reading.usage);
      appendDetail(`${formatUsageLine(usageLabel(options.agent), reading.usage)}\n`);
    }
    for (const summary of reading.summaries) {
      failedTurn ||= summary.failedTurn === true;
      if (summary.agentMessage) agentMessages.push(summary.text);
      if (summary.error) agentErrors.push(summary.text);
      const text = redactSensitiveText(summary.text);
      if (summary.showInTerminal) {
        options.log.onAgentOutput?.();
        // Redaction runs on the full text, before compaction: it matches whole
        // secrets (a minimum token length, or an exact environment value), so a
        // secret that compaction had already cut in half would slip past it and
        // reach the terminal as a prefix.
        const invocation = summary.terminalFileTool
          ? formatFileToolInvocation(summary.terminalFileTool, options.cwd)
          : summary.terminalCommand && compactCommandLine(
            redactSensitiveText(summary.terminalCommand),
            options.language,
            options.cwd,
          );
        const terminalText = invocation ? `$ ${invocation}` : text;
        const message = `[${options.prefix}] ${terminalText}`;
        if (options.log.output) options.log.output.log(message);
        else console.log(message);
      }
      appendDetail(`${text}\n`);
      if (summary.agentMessage && extractCompletionResult(summary.text).ok) {
        armCompletionGrace();
      }
    }
  };
  let ownedSession: IsolationSession | undefined;
  try {
    const agentInvocation = buildAgentInvocation({
      ...options,
    });
    const identity =
      options.session || options.isolationProvider === "none"
        ? {}
        : await resolveGitIdentity(options.cwd);
    const session = options.session ?? await openIsolationSession({
      provider: options.isolationProvider,
      agent: options.agent,
      worktree: options.cwd,
      gitDirectory: options.gitDirectory,
      homeDirectory: homedir(),
      environment: process.env,
      identity,
    });
    if (!options.session) ownedSession = session;
    const startedAt = Date.now();
    const result = await session.run({
        ...agentInvocation,
        ...(agentInvocation.environment
          ? { agentEnvironment: agentInvocation.environment }
          : {}),
        ...(options.writableDirectories
          ? { writableDirectories: options.writableDirectories }
          : {}),
        idleTimeoutMs: options.idleTimeoutMinutes * 60_000,
        // The event stream is consumed line by line; a run's worth of streamed
        // JSON deltas must not also be held in memory.
        captureStdout: false,
        signal: completionGrace.signal,
        onStdoutLine: recordEvent,
        onStderrLine: (line) => appendDetail(`${line}\n`),
        environment: process.env,
      });
    const durationMs = Date.now() - startedAt;
    const parsed = extractCompletionResult(agentMessages.join("\n"));
    const status = parsed.ok ? parsed.status : undefined;
    // Ending a lingering agent is a normal finish, not a failed run.
    const exitCode = failedTurn ? (result.exitCode || 1)
      : closedAfterCompletion && parsed.ok ? 0 : result.exitCode;
    const parsedSummary = parsed.ok
      ? parsed.summary
      : localize(
          options.language,
          parsed.summary,
          parsed.failure === "missing_block"
            ? "В выводе агента отсутствует блок завершения LFI."
            : parsed.failure === "malformed_json"
              ? "Последний блок завершения LFI не содержит допустимый JSON."
              : 'Последний блок завершения LFI должен содержать только строковые поля "status" ("completed" или "incomplete") и "summary".',
        );
    const detail = parsed.ok
      ? [parsedSummary, agentErrors.join("\n"), result.stderr]
        .filter(Boolean)
        .join("\n")
      : [parsedSummary, agentMessages.join("\n"), result.stderr]
        .filter(Boolean)
        .join("\n");
    const summary = redactSensitiveText(detail);
    appendDetail(
      `\n${formatUsageLine("usage_total", usage.total(), durationMs)}\nexit=${exitCode}${closedAfterCompletion ? " (closed after completion)" : ""}\nstatus=${status ?? "missing"}\n${summary}\n`,
    );
    const combinedOutput = `${agentMessages.join("\n")}\n${result.stderr}`;
    const providerLimitReached = isProviderLimitError(
      options.agent,
      combinedOutput,
    );
    return {
      exitCode,
      status,
      completionFailure: parsed.ok ? undefined : parsed.failure,
      summary,
      unavailableModel: isUnavailableModelError(options.agent, combinedOutput),
      unsupportedReasoning: isUnsupportedReasoningError(
        options.agent,
        combinedOutput,
      ),
      providerLimitReached,
      providerLimitResetHint: providerLimitReached
        ? extractProviderLimitResetHint(combinedOutput)
        : undefined,
      usage: usage.total(),
      totalInputTokens: totalInputTokens(usage.total()),
      durationMs,
      agentMessages: agentMessages.join("\n"),
    };
  } finally {
    if (completionTimer) clearTimeout(completionTimer);
    try {
      await logWrites;
    } finally {
      await ownedSession?.close();
    }
  }
};

/**
 * What the second turn is told after a session ended without a completion
 * block. It cannot know how far the first one got, so it is pointed at the
 * worktree rather than at the prompt: whatever is already there is the work,
 * and only what is missing is left to do. The last line names the way a turn
 * usually ends this way — the agent starts a check in the background and hands
 * its turn back to wait for it, which for LFI is a session that never reported.
 */
const completionRetryPrompt = (options: AgentRunOptions): string =>
  [
    options.prompt,
    "",
    localize(
      options.language,
      [
        "A previous session on this exact task ended without the LFI completion block, so its outcome could not be recorded and this is a second and final turn.",
        "The working tree may already hold part or all of that work: inspect it first, do only what is still missing, and end this turn with the completion block.",
        "Never hand back the turn while waiting on something: run every command in the foreground and wait for it there.",
      ].join(" "),
      [
        "Предыдущая сессия по этой же задаче завершилась без блока завершения LFI, поэтому её результат не был засчитан; это второй и последний заход.",
        "В рабочем дереве уже может лежать часть работы или вся она: сначала осмотри его, доделай только недостающее и заверши ход блоком завершения.",
        "Никогда не возвращай ход, ожидая чего-либо: выполняй каждую команду на переднем плане и дожидайся её там.",
      ].join(" "),
    ),
  ].join("\n");

/**
 * Runs the agent, and gives it one more turn when the first ended without the
 * completion block LFI reads an outcome from.
 *
 * A missing block is not evidence the work failed — an agent that finishes its
 * changes and then hands the turn back to wait on something reports nothing,
 * and the attempt would be spent on a session that never said what it did. A
 * run that failed for a stated reason is not retried: a provider that refused
 * the model or exhausted its allowance, a process that exited non-zero, and a
 * block that arrived malformed all describe themselves, and repeating them
 * would buy the same answer twice.
 */
export const runAgent = async (
  options: AgentRunOptions,
): Promise<AgentRunResult> => {
  const first = await runAgentInvocation(options);
  if (
    first.completionFailure !== "missing_block" ||
    first.exitCode !== 0 ||
    first.providerLimitReached ||
    first.unavailableModel ||
    first.unsupportedReasoning ||
    isShutdownRequested()
  ) {
    return first;
  }
  const notice = `[${options.prefix}] ${localize(
    options.language,
    "No LFI completion block; giving the agent one more turn.",
    "Блок завершения LFI не получен; агенту даётся ещё один заход.",
  )}`;
  if (options.log.output) options.log.output.log(notice);
  else console.log(notice);
  const second = await runAgentInvocation({
    ...options,
    prompt: completionRetryPrompt(options),
  });
  const usage = addUsage(first.usage, second.usage);
  return {
    ...second,
    // Both turns are the one attempt LFI is paying for, so what they cost and
    // how long they took are reported together.
    usage,
    totalInputTokens: totalInputTokens(usage),
    durationMs: first.durationMs + second.durationMs,
  };
};
