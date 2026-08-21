import type { ExecutionTier } from "./execution-tier.js";
import type { AgentModel } from "./config.js";

export interface WorkItem {
  id: string;
  number: number;
  title: string;
  sourcePath: string;
  body: string;
  blockedBy?: string[];
  executionTier?: ExecutionTier;
}

interface AttemptResult {
  task: WorkItem;
  summary: string;
  worktreePath: string;
  branch: string;
  logName?: string;
  /** The agent left uncommitted changes behind; the worktree is preserved. */
  dirtyWorktree?: boolean;
  /** The configured agent and model could not serve this run. */
  unavailableModel?: AgentModel;
  /** That refusal was the tier's reasoning level, not the model itself. */
  unsupportedReasoning?: true;
  /** The agent's provider reported its usage/session allowance is exhausted. */
  providerLimitReached?: true;
  /** The provider's own text for when the limit resets, verbatim and unparsed. */
  providerLimitResetHint?: string;
}

/** A task attempt with mutually exclusive delivery and recovery outcomes. */
export type Attempt = AttemptResult & (
  | { accepted: true; validationPending?: never }
  | { accepted: false; validationPending: true }
  | { accepted: false; validationPending?: never }
);
