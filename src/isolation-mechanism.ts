/**
 * `local` names a boundary, not an implementation. Linux builds that boundary
 * from user namespaces and mounts; macOS has neither and builds the same one
 * from Seatbelt, which rewrites one command into one command exactly as
 * bubblewrap does. The choice lives in a module of its own so that an agent
 * provider can ask which mechanism encloses it without importing the boundary
 * that already imports the agent providers.
 */
export type IsolationProvider = "local" | "none";

export type IsolationMechanism = "bubblewrap" | "seatbelt" | "none";

export const resolveIsolationMechanism = (
  provider: IsolationProvider,
  platform: NodeJS.Platform = process.platform,
): IsolationMechanism =>
  provider === "none"
    ? "none"
    : platform === "darwin"
      ? "seatbelt"
      : "bubblewrap";
