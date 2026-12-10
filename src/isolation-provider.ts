import { access, lstat, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { resolveAgentProfile, type AgentProvider } from "./agent-provider.js";
import {
  resolveIsolationMechanism,
  type IsolationMechanism,
  type IsolationProvider,
} from "./isolation-mechanism.js";
import { runCommand, runCommandLines, type CommandResult } from "./process.js";

export {
  resolveIsolationMechanism,
  type IsolationMechanism,
  type IsolationProvider,
};

export interface IsolatedCommand {
  command: string;
  args: readonly string[];
  input: string;
  idleTimeoutMs: number;
  onStdoutLine: (line: string) => void;
  onStderrLine: (line: string) => void;
  environment: NodeJS.ProcessEnv;
  /**
   * Variables this invocation contributes on top of the sanitized environment.
   * They survive sanitization because the caller, not the ambient shell, owns
   * them — an agent whose per-run settings are composition rows rather than
   * flags has no other way to receive them.
   */
  agentEnvironment?: Readonly<Record<string, string>>;
  writableDirectories?: readonly string[];
  captureStdout?: boolean;
  signal?: AbortSignal;
}

export interface IsolationSessionOptions {
  provider: IsolationProvider;
  agent: AgentProvider;
  worktree: string;
  gitDirectory: string;
  homeDirectory: string;
  environment: NodeJS.ProcessEnv;
  identity?: GitIdentity;
  /** Which mechanism the lighter provider builds its boundary from. */
  platform?: NodeJS.Platform;
}

export interface IsolationDeclaration {
  worktree: string;
  gitDirectory: string;
  packageCacheDirectories: readonly string[];
  /** Where the package manager's shared store actually is on this host. */
  packageStoreDirectory?: string;
  codeHostCredentialDirectories: readonly string[];
  codeHostCredentialFiles: readonly string[];
  agentProfilePaths: readonly string[];
  agentWritablePaths: readonly string[];
  skillsDirectory: string;
  gitConfigFiles: readonly string[];
  credentialGitConfigKeys: readonly string[];
  sanitizedGitConfig: string;
  environment: NodeJS.ProcessEnv;
}

export interface IsolationSession {
  prepare: <Command extends IsolatedCommand>(command: Command) => Command | IsolatedCommand;
  run: (command: IsolatedCommand) => Promise<CommandResult>;
  close: () => Promise<void>;
}

const runPrepared = async (command: IsolatedCommand, cwd: string): Promise<CommandResult> =>
  runCommandLines(command.command, command.args, {
    cwd,
    input: command.input,
    idleTimeoutMs: command.idleTimeoutMs,
    onStdoutLine: command.onStdoutLine,
    onStderrLine: command.onStderrLine,
    env: command.environment,
    ...(command.captureStdout === undefined
      ? {}
      : { captureStdout: command.captureStdout }),
    ...(command.signal ? { signal: command.signal } : {}),
  });

const inheritedEnvironmentNames = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "TERM",
  "COLORTERM", "TZ", "CODEX_HOME", "CODEX_API_KEY", "OPENAI_API_KEY",
  "CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "DSH_HOME", "DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL", "DSH_TOOLS_MODE",
  // dsh routed to opencode-go bills an OpenCode Zen subscription instead.
  "OPENCODE_API_KEY",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy",
  "https_proxy", "all_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR",
  "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "NODE_EXTRA_CA_CERTS",
]);

export interface GitIdentity { name?: string; email?: string }

export const resolveGitIdentity = async (cwd: string): Promise<GitIdentity> =>
  Promise.all([
    runCommand("git", ["config", "--get", "user.name"], { cwd }),
    runCommand("git", ["config", "--get", "user.email"], { cwd }),
  ]).then(([name, email]) => ({
    ...(name.exitCode === 0 ? { name: name.stdout.trim() } : {}),
    ...(email.exitCode === 0 ? { email: email.stdout.trim() } : {}),
  }));

export const sanitizeAgentEnvironment = (
  source: NodeJS.ProcessEnv,
  identity: GitIdentity = {},
): NodeJS.ProcessEnv => {
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && (inheritedEnvironmentNames.has(name) || name.startsWith("LC_") || name.startsWith("CODEX_NETWORK_"))) {
      environment[name] = value;
    }
  }
  environment.TMPDIR = "/tmp";
  environment.GIT_CONFIG_GLOBAL = "/dev/null";
  environment.GIT_CONFIG_NOSYSTEM = "1";
  environment.GIT_CONFIG_COUNT = "0";
  if (identity.name !== undefined) {
    environment.GIT_AUTHOR_NAME = identity.name;
    environment.GIT_COMMITTER_NAME = identity.name;
  }
  if (identity.email !== undefined) {
    environment.GIT_AUTHOR_EMAIL = identity.email;
    environment.GIT_COMMITTER_EMAIL = identity.email;
  }
  return environment;
};

const homePath = (home: string, suffix: string): string => `${home}/${suffix}`;
/**
 * One statement of what is shareable and non-secret, in every spelling the same
 * managers use. The XDG locations are where they land on Linux; on macOS the
 * same managers keep a store and a cache under ~/Library, and leaving those out
 * would mean the policy silently stopped applying on the platform whose
 * boundary needs it most — five parallel workers would download the same
 * dependencies five times. Paths that do not exist cost nothing: the lighter
 * mechanism binds them only if it finds them.
 *
 * The list is not only JavaScript: uv refuses to start at all when it cannot
 * write ~/.cache/uv, so for a repository with a Python service the cache is a
 * precondition of the setup command rather than a saving on downloads.
 */
const packageCaches = (home: string): readonly string[] => [
  homePath(home, ".npm"), homePath(home, ".local/share/pnpm/store"),
  homePath(home, ".pnpm-store"), homePath(home, ".yarn/berry/cache"),
  homePath(home, ".bun/install/cache"), homePath(home, ".cache/node/corepack"),
  homePath(home, ".cache/pnpm"), homePath(home, ".cache/yarn"),
  homePath(home, ".cache/deno"), homePath(home, ".cache/uv"),
  homePath(home, "Library/pnpm/store"), homePath(home, "Library/Caches/pnpm"),
  homePath(home, "Library/Caches/Yarn"), homePath(home, "Library/Caches/deno"),
  homePath(home, "Library/Caches/node/corepack"), homePath(home, "Library/Caches/uv"),
];
const localCredentialDirectories = (home: string): readonly string[] => [
  homePath(home, ".ssh"), homePath(home, ".config/gh"),
  homePath(home, ".config/glab-cli"), homePath(home, ".config/hub"),
  homePath(home, ".config/git"), homePath(home, ".gnupg"),
];
const localCredentialFiles = (home: string): readonly string[] => [
  homePath(home, ".git-credentials"), homePath(home, ".netrc"),
  homePath(home, ".gitconfig"), homePath(home, ".npmrc"),
];
/**
 * Bubblewrap covers the repository's configuration with an empty file, so every
 * local setting is invisible inside the boundary — including a token embedded in
 * a remote URL, an authorization header, and a credential helper. Seatbelt
 * cannot substitute a file's contents, and git aborts outright when the file is
 * unreadable, so the same settings are neutralised through the only other
 * mechanism git offers: environment configuration, which outranks the file. The
 * keys are declared here, with the rest of what crosses the boundary, because
 * what must not be usable inside is a property of the boundary and not of one
 * provider's mechanics.
 *
 * The set is exactly what an empty value actually neutralises, which is narrower
 * than the file bubblewrap hides. A single-valued key takes the last value, so a
 * remote URL and an authorization header fall away, and an empty
 * `credential.helper` resets the helper list by git's own rule. A multi-valued
 * key instead gains the empty entry beside the configured one, so
 * `url.<base>.insteadOf` keeps rewriting — and its secret sits in the subsection
 * name, beyond reach of any value. `include.path` is worse than ineffective:
 * emptied, git aborts with `relative config includes must come from files`.
 * Widening this expression would therefore buy confidence rather than safety;
 * the residual belongs in the documentation, where it is stated.
 */
const credentialGitConfigKey =
  /^(remote\..*\.(push)?url|http\..*extraheader|credential\..*helper)$/u;

const resolveCredentialGitConfigKeys = async (
  gitDirectory: string,
): Promise<readonly string[]> => {
  const result = await runCommand(
    "git",
    ["--git-dir", gitDirectory, "config", "--list", "--name-only"],
    // Only the repository's own configuration is in question, so the user's
    // global and system files are taken out of the listing rather than filtered
    // out of its result.
    { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } },
  ).catch(() => ({ exitCode: 1, stdout: "" }));
  if (result.exitCode !== 0) return [];
  return [
    ...new Set(
      result.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((key) => credentialGitConfigKey.test(key)),
    ),
  ];
};

/**
 * A package manager decides where its store is by consulting configuration the
 * boundary hides and then writing a probe file into its own state home to check
 * the store and the project share a device. Inside the boundary that write is
 * refused — its state home holds the host's global binaries and is no place to
 * grant an unattended agent — and pnpm answers by quietly falling back to a
 * store inside the worktree, which is the fivefold download the shared cache
 * exists to prevent. So the store is resolved once, outside, where the question
 * can be answered truthfully, and passed in as configuration; nothing inside has
 * to go looking.
 */
const packageStores = new Map<string, string | undefined>();

const resolvePackageStoreDirectory = async (
  worktree: string,
  environment: NodeJS.ProcessEnv,
): Promise<string | undefined> => {
  // A session opens for every agent turn, review, merge, and validation, while
  // the answer changes only with the project's configuration, which no run
  // rewrites. A repository that does not use pnpm is not asked at all.
  const remembered = packageStores.get(worktree);
  if (remembered !== undefined || packageStores.has(worktree)) return remembered;
  const usesPnpm = await access(join(worktree, "pnpm-lock.yaml")).then(
    () => true,
    () => false,
  );
  const result = usesPnpm
    ? await runCommand("pnpm", ["store", "path"], {
        cwd: worktree,
        env: environment,
      }).catch(() => ({ exitCode: 1, stdout: "" }))
    : { exitCode: 1, stdout: "" };
  const output = result.exitCode === 0 ? result.stdout.trim().split("\n")[0]?.trim() : undefined;
  const path = output !== undefined && output.startsWith("/") ? output : undefined;
  packageStores.set(worktree, path);
  return path;
};

const existing = async (paths: readonly string[]): Promise<string[]> =>
  (await Promise.all(paths.map(async (path) => access(path).then(() => path, () => undefined))))
    .filter((path): path is string => path !== undefined);

/** A relocated Codex profile may link its session history and writer locks to the default profile. */
const sharedCodexSessionDirectories = async (
  stateDirectory: string,
  homeDirectory: string,
): Promise<string[]> => {
  const home = await realpath(homeDirectory).catch(() => undefined);
  if (!home) return [];
  const defaultProfile = join(home, ".codex");
  if (stateDirectory === defaultProfile) return [];

  const directories = await Promise.all(
    ["thread-writer-locks", "sessions"].map(async (name) => {
      const expected = join(defaultProfile, name);
      const target = await realpath(join(stateDirectory, name)).catch(() => undefined);
      if (target !== expected) return undefined;
      const entry = await lstat(expected).catch(() => undefined);
      return entry?.isDirectory() ? expected : undefined;
    }),
  );
  return directories.filter((path) => path !== undefined);
};

export const resolveIsolationDeclaration = async (
  options: Omit<IsolationSessionOptions, "provider">,
  sanitizedGitConfig: string,
): Promise<IsolationDeclaration> => {
  const profile = resolveAgentProfile(
    options.agent,
    options.homeDirectory,
    options.environment,
  );
  const [
    codeHostCredentialDirectories,
    codeHostCredentialFiles,
    gitConfigFiles,
    credentialGitConfigKeys,
    packageStoreDirectory,
    codexSessionDirectories,
  ] = await Promise.all([
    existing(localCredentialDirectories(options.homeDirectory)),
    existing(localCredentialFiles(options.homeDirectory)),
    readdir(options.gitDirectory, { recursive: true }).then((paths) =>
      paths
        .filter((path) => ["config", "config.worktree"].includes(basename(path)))
        .map((path) => join(options.gitDirectory, path)),
    ),
    resolveCredentialGitConfigKeys(options.gitDirectory),
    resolvePackageStoreDirectory(options.worktree, options.environment),
    options.agent === "codex" && options.environment.CODEX_HOME?.trim()
      ? sharedCodexSessionDirectories(profile.stateDirectory, options.homeDirectory)
      : [],
  ]);
  return {
    worktree: options.worktree,
    gitDirectory: options.gitDirectory,
    packageCacheDirectories: packageCaches(options.homeDirectory),
    ...(packageStoreDirectory === undefined ? {} : { packageStoreDirectory }),
    codeHostCredentialDirectories,
    codeHostCredentialFiles,
    agentProfilePaths: profile.paths,
    agentWritablePaths: [...profile.writablePaths, ...codexSessionDirectories],
    skillsDirectory: profile.skillsDirectory,
    gitConfigFiles,
    credentialGitConfigKeys,
    sanitizedGitConfig,
    environment: {
      ...sanitizeAgentEnvironment(options.environment, options.identity),
      // Stated as configuration rather than discovered, so both mechanisms share
      // one warm store instead of each worker building its own.
      ...(packageStoreDirectory === undefined
        ? {}
        : { npm_config_store_dir: packageStoreDirectory }),
    },
  };
};

const bubblewrapInvocation = (
  declaration: IsolationDeclaration,
  command: IsolatedCommand,
): IsolatedCommand => {
  const args: string[] = [
    "--die-with-parent", "--new-session", "--unshare-user", "--unshare-pid",
    "--unshare-ipc", "--unshare-uts", "--ro-bind", "/", "/", "--proc",
    "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--bind",
    declaration.worktree, declaration.worktree, "--bind", declaration.gitDirectory,
    declaration.gitDirectory,
  ];
  for (const path of declaration.gitConfigFiles) args.push("--bind", declaration.sanitizedGitConfig, path);
  for (const path of declaration.packageCacheDirectories) args.push("--bind-try", path, path);
  if (declaration.packageStoreDirectory !== undefined) {
    args.push("--bind-try", declaration.packageStoreDirectory, declaration.packageStoreDirectory);
  }
  for (const path of command.writableDirectories ?? []) args.push("--bind", path, path);
  for (const path of declaration.codeHostCredentialDirectories) args.push("--tmpfs", path);
  for (const path of declaration.codeHostCredentialFiles) args.push("--ro-bind", "/dev/null", path);
  // The agent CLI needs its state home writable (sqlite state, logs,
  // app-server socket) and fails on startup without it, so its state stays
  // writable and shared, exactly as outside the sandbox.
  for (const path of declaration.agentWritablePaths) {
    args.push("--bind-try", path, path);
  }
  args.push("--chdir", declaration.worktree, "--", command.command, ...command.args);
  return {
    ...command,
    command: "bwrap",
    args,
    environment: { ...declaration.environment, ...command.agentEnvironment },
  };
};

const seatbeltLiteral = (path: string): string =>
  `"${path.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`;

/**
 * macOS gives /tmp, /var, and /etc a firmlinked twin under /private and Seatbelt
 * matches the resolved path, so a rule naming the unresolved one would not fire.
 * Both are named rather than resolved because the boundary is stated
 * synchronously, one command at a time, and a log directory or temporary
 * worktree arrives as whichever spelling its caller happened to hold.
 */
const seatbeltSubpaths = (path: string): readonly string[] =>
  /^\/(tmp|var|etc)(\/|$)/u.test(path) ? [path, `/private${path}`] : [path];

export const seatbeltProfile = (
  declaration: IsolationDeclaration,
  writableDirectories: readonly string[] = [],
): string => {
  // Bubblewrap states the boundary as what it mounts into a filesystem it
  // rebuilds; Seatbelt states it as what it denies in one it inherits whole.
  // They meet at the same promise: the tree is readable except the credentials,
  // and nothing is writable except what bubblewrap binds.
  const lines = [
    "(version 1)",
    "(allow default)",
    '(deny file-write* (subpath "/"))',
  ];
  const writable = [
    declaration.worktree,
    declaration.gitDirectory,
    ...declaration.packageCacheDirectories,
    ...(declaration.packageStoreDirectory === undefined
      ? []
      : [declaration.packageStoreDirectory]),
    ...declaration.agentWritablePaths,
    ...writableDirectories,
    // Bubblewrap hands the agent a private /tmp and a fresh /dev. Seatbelt can
    // only leave both writable, which is what they already were; the isolation
    // those two mounts add is namespace isolation, and macOS has none to offer.
    "/tmp",
    "/dev",
  ];
  for (const path of writable) {
    for (const subpath of seatbeltSubpaths(path)) {
      lines.push(`(allow file-write* (subpath ${seatbeltLiteral(subpath)}))`);
    }
  }
  // Where bubblewrap covers a credential with an empty filesystem, Seatbelt
  // refuses the read: the secret is equally unreachable, and a tool that wanted
  // it fails rather than reading nothing.
  for (const path of declaration.codeHostCredentialDirectories) {
    lines.push(`(deny file-read* (subpath ${seatbeltLiteral(path)}))`);
  }
  for (const path of declaration.codeHostCredentialFiles) {
    lines.push(`(deny file-read* (literal ${seatbeltLiteral(path)}))`);
  }
  return lines.join("\n");
};

const neutralisedGitConfigEnvironment = (
  keys: readonly string[],
): NodeJS.ProcessEnv => {
  if (keys.length === 0) return {};
  const environment: NodeJS.ProcessEnv = { GIT_CONFIG_COUNT: String(keys.length) };
  keys.forEach((key, index) => {
    environment[`GIT_CONFIG_KEY_${index}`] = key;
    environment[`GIT_CONFIG_VALUE_${index}`] = "";
  });
  return environment;
};

const seatbeltInvocation = (
  declaration: IsolationDeclaration,
  command: IsolatedCommand,
): IsolatedCommand => ({
  ...command,
  command: "sandbox-exec",
  args: [
    "-p",
    seatbeltProfile(declaration, command.writableDirectories ?? []),
    "--",
    command.command,
    ...command.args,
  ],
  environment: {
    ...declaration.environment,
    ...neutralisedGitConfigEnvironment(declaration.credentialGitConfigKeys),
    ...command.agentEnvironment,
  },
});

export const openIsolationSession = async (
  options: IsolationSessionOptions,
): Promise<IsolationSession> => {
  if (options.provider === "none") {
    const withAgentEnvironment = <Command extends IsolatedCommand>(
      command: Command,
    ): Command => command.agentEnvironment
      ? { ...command, environment: { ...command.environment, ...command.agentEnvironment } }
      : command;
    return {
      prepare: withAgentEnvironment,
      run: async (command) => runPrepared(withAgentEnvironment(command), options.worktree),
      close: async () => undefined,
    };
  }
  const mechanism = resolveIsolationMechanism(options.provider, options.platform);
  const artifacts = await mkdtemp(join(options.gitDirectory, "lfi-isolation-"));
  const sanitizedGitConfig = join(artifacts, "safe-git-config");
  let declaration: IsolationDeclaration;
  try {
    await writeFile(sanitizedGitConfig, "");
    declaration = await resolveIsolationDeclaration(options, sanitizedGitConfig);
  } catch (error) {
    await rm(artifacts, { recursive: true, force: true });
    throw error;
  }
  let closed = false;
  const codexHome = options.agent === "codex" ? options.environment.CODEX_HOME?.trim() : undefined;
  const prepare = (command: IsolatedCommand): IsolatedCommand => {
    // A relocated profile can point sqlite_home outside its writable mount.
    // Keep SQLite and its journal in the profile for isolated Codex runs.
    const invocation = codexHome && basename(command.command) === "codex"
      ? { ...command, args: ["-c", `sqlite_home=${JSON.stringify(codexHome)}`, ...command.args] }
      : command;
    return mechanism === "seatbelt"
      ? seatbeltInvocation(declaration, invocation)
      : bubblewrapInvocation(declaration, invocation);
  };
  return {
    prepare,
    run: async (command) => runPrepared(prepare(command), declaration.worktree),
    close: async () => {
      if (closed) return;
      closed = true;
      await rm(artifacts, { recursive: true, force: true });
    },
  };
};

export const withIsolationSession = async <Session extends IsolationSession, Result>(
  open: () => Promise<Session>,
  use: (session: Session) => Promise<Result>,
): Promise<Result> => {
  const session = await open();
  try { return await use(session); } finally { await session.close(); }
};
