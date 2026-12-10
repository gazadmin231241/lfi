import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  openIsolationSession,
  resolveIsolationDeclaration,
  resolveIsolationMechanism,
  sanitizeAgentEnvironment,
  withIsolationSession,
} from "../src/isolation-provider.js";
import { resolveAgentProfile } from "../src/agent-provider.js";
import { runCommand } from "../src/process.js";

const stdoutLines: string[] = [];
const stderrLines: string[] = [];
const command = {
  command: "codex",
  args: ["exec", "-"],
  input: "A prompt long enough to belong on standard input.",
  idleTimeoutMs: 60_000,
  onStdoutLine: (line: string) => stdoutLines.push(line),
  onStderrLine: (line: string) => stderrLines.push(line),
  environment: sanitizeAgentEnvironment(
    {
      PATH: "/tools",
      HOME: "/home/agent",
      OPENAI_API_KEY: "agent-api-test-value",
      GH_TOKEN: "code-host-test-value",
      GIT_CONFIG_PARAMETERS: "'http.extraheader=authorization: test'",
    },
    { name: "Agent", email: "agent@example.test" },
  ),
};

test("local isolation session runs commands without changing boundary mechanics", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-isolation-session-"));
  const gitDirectory = join(root, "repository", ".git");
  const homeDirectory = join(root, "home", "agent");
  await Promise.all([
    mkdir(join(homeDirectory, ".ssh"), { recursive: true }),
    mkdir(join(homeDirectory, ".config", "gh"), { recursive: true }),
    mkdir(join(homeDirectory, ".config", "glab-cli"), { recursive: true }),
    mkdir(gitDirectory, { recursive: true }),
  ]);
  await Promise.all([
    writeFile(join(homeDirectory, ".git-credentials"), "secret"),
    writeFile(join(gitDirectory, "config"), "unsafe"),
  ]);
  const session = await openIsolationSession({
    provider: "local",
    platform: "linux",
    agent: "codex",
    worktree: "/workspace/task",
    gitDirectory,
    homeDirectory,
    environment: command.environment,
  });
  const wrapped = session.prepare(command);

  assert.equal(wrapped.command, "bwrap");
  assert.deepEqual(wrapped.args.slice(-4), [
    "--",
    "codex",
    "exec",
    "-",
  ]);
  assert.equal(wrapped.input, command.input);
  assert.equal(wrapped.idleTimeoutMs, 60_000);
  assert.strictEqual(wrapped.onStdoutLine, command.onStdoutLine);
  assert.strictEqual(wrapped.onStderrLine, command.onStderrLine);
  assert.equal(wrapped.environment.GH_TOKEN, undefined);
  assert.equal(wrapped.environment.GIT_CONFIG_PARAMETERS, undefined);
  assert.equal(wrapped.environment.OPENAI_API_KEY, "agent-api-test-value");
  assert.equal(wrapped.environment.GIT_CONFIG_GLOBAL, "/dev/null");
  assert.deepEqual(
    wrapped.args.slice(
      wrapped.args.indexOf("--ro-bind"),
      wrapped.args.indexOf("--ro-bind") + 3,
    ),
    ["--ro-bind", "/", "/"],
  );
  assert.ok(
    wrapped.args.some(
      (value, index) =>
        value === "--bind" &&
        wrapped.args[index + 1] === "/workspace/task" &&
        wrapped.args[index + 2] === "/workspace/task",
    ),
  );
  assert.ok(
    wrapped.args.indexOf("--tmpfs") < wrapped.args.indexOf("--bind"),
    "the temporary filesystem must be mounted before a worktree below /tmp",
  );
  assert.ok(
    wrapped.args.some(
      (value, index) =>
        value === "--bind" &&
        wrapped.args[index + 1] === gitDirectory &&
        wrapped.args[index + 2] === gitDirectory,
    ),
  );
  assert.ok(
    wrapped.args.some(
      (value, index) =>
        value === "--tmpfs" && wrapped.args[index + 1] === "/tmp",
    ),
  );
  assert.equal(wrapped.args.includes("--unshare-net"), false);
  assert.equal(wrapped.args.includes("--dev-bind"), false);
  assert.ok(
    wrapped.args.some(
      (value, index) =>
        value === "--dev" && wrapped.args[index + 1] === "/dev",
    ),
  );
  await session.close();
  await rm(root, { recursive: true, force: true });
});

test("local isolation derives credential exclusions and package caches on open", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-isolation-session-"));
  const gitDirectory = join(root, "repository", ".git");
  const homeDirectory = join(root, "home", "agent");
  await Promise.all([
    mkdir(join(homeDirectory, ".ssh"), { recursive: true }),
    mkdir(join(homeDirectory, ".config/gh"), { recursive: true }),
    mkdir(join(homeDirectory, ".config/glab-cli"), { recursive: true }),
    mkdir(gitDirectory, { recursive: true }),
  ]);
  await Promise.all([
    writeFile(join(homeDirectory, ".git-credentials"), "secret"),
    writeFile(join(gitDirectory, "config"), "unsafe"),
  ]);
  const session = await openIsolationSession({
    provider: "local",
    platform: "linux",
    agent: "codex",
    worktree: "/workspace/task",
    gitDirectory,
    homeDirectory,
    environment: command.environment,
  });
  const wrapped = session.prepare(command);

  for (const path of [
    join(homeDirectory, ".ssh"),
    join(homeDirectory, ".config/gh"),
    join(homeDirectory, ".config/glab-cli"),
  ]) {
    assert.ok(
      wrapped.args.some(
        (value, index) =>
          value === "--tmpfs" && wrapped.args[index + 1] === path,
      ),
    );
  }
  assert.ok(
    wrapped.args.some(
      (value, index) =>
        value === "--bind" &&
        wrapped.args[index + 1]?.endsWith("/safe-git-config") &&
        wrapped.args[index + 2] === join(gitDirectory, "config"),
    ),
  );
  for (const path of [
    join(homeDirectory, ".npm"),
    join(homeDirectory, ".local/share/pnpm/store"),
    join(homeDirectory, ".cache/node/corepack"),
  ]) {
    assert.ok(
      wrapped.args.some(
        (value, index) =>
          value === "--bind-try" &&
          wrapped.args[index + 1] === path &&
          wrapped.args[index + 2] === path,
      ),
    );
  }
  await session.close();
  await rm(root, { recursive: true, force: true });
});

test("local isolation keeps every declared agent state path writable inside the sandbox", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-isolation-session-"));
  const gitDirectory = join(root, "repository", ".git");
  const homeDirectory = join(root, "home", "agent");
  await mkdir(gitDirectory, { recursive: true });
  for (const agent of ["codex", "pi", "claude", "dsh"] as const) {
    const session = await openIsolationSession({
      provider: "local",
      platform: "linux",
      agent,
      worktree: "/workspace/task",
      gitDirectory,
      homeDirectory,
      environment: command.environment,
    });
    const wrapped = session.prepare(command);

    const profile = resolveAgentProfile(agent, homeDirectory, command.environment);
    for (const path of profile.writablePaths) {
      assert.ok(
        wrapped.args.some(
          (value, index) =>
            value === "--bind-try" &&
            wrapped.args[index + 1] === path &&
            wrapped.args[index + 2] === path,
        ),
        `${agent} must keep ${path} writable`,
      );
    }
    await session.close();
  }
  await rm(root, { recursive: true, force: true });
});

test("an alternate Codex home can write through links to the default session directories", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lfi-codex-session-links-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homeDirectory = join(root, "home");
  const sessionLocks = join(homeDirectory, ".codex", "thread-writer-locks");
  const sessions = join(homeDirectory, ".codex", "sessions");
  const profile = join(root, "profile");
  const unrelatedProfile = join(root, "unrelated-profile");
  const gitDirectory = join(root, "repository", ".git");
  await Promise.all(
    [sessionLocks, sessions, profile, unrelatedProfile, gitDirectory].map(
      (path) => mkdir(path, { recursive: true }),
    ),
  );
  await Promise.all([
    symlink(sessionLocks, join(profile, "thread-writer-locks"), "dir"),
    symlink(sessions, join(profile, "sessions"), "dir"),
    symlink(root, join(unrelatedProfile, "thread-writer-locks"), "dir"),
  ]);
  const declare = (codexHome: string) => resolveIsolationDeclaration(
    {
      agent: "codex",
      worktree: join(root, "repository"),
      gitDirectory,
      homeDirectory,
      environment: { ...command.environment, CODEX_HOME: codexHome },
    },
    join(gitDirectory, "safe-git-config"),
  );

  assert.deepEqual((await declare(profile)).agentWritablePaths, [profile, sessionLocks, sessions]);
  assert.deepEqual((await declare(unrelatedProfile)).agentWritablePaths, [unrelatedProfile]);
});

test("isolated Codex commands keep SQLite in the writable alternate profile", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lfi-codex-sqlite-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homeDirectory = join(root, "home");
  const profile = join(root, "alternate profile");
  const gitDirectory = join(root, "repository", ".git");
  await mkdir(gitDirectory, { recursive: true });

  for (const platform of ["linux", "darwin"] as const) {
    const session = await openIsolationSession({
      provider: "local",
      platform,
      agent: "codex",
      worktree: join(root, "repository"),
      gitDirectory,
      homeDirectory,
      environment: { ...command.environment, CODEX_HOME: profile },
    });
    try {
      assert.deepEqual(session.prepare(command).args.slice(-5), [
        "codex", "-c", `sqlite_home=${JSON.stringify(profile)}`, "exec", "-",
      ]);
      const validation = { ...command, command: "pnpm", args: ["check"] };
      assert.deepEqual(session.prepare(validation).args.slice(-3), ["--", "pnpm", "check"]);
    } finally {
      await session.close();
    }
  }
});

test("an invocation's own variables survive environment sanitization", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-isolation-agent-env-"));
  const gitDirectory = join(root, "repository", ".git");
  await mkdir(gitDirectory, { recursive: true });
  const agentEnvironment = { LFI_DSH_MODEL: "deepseek-v4-pro" };
  for (const provider of ["local", "none"] as const) {
    const session = await openIsolationSession({
      provider,
      agent: "dsh",
      worktree: "/workspace/task",
      gitDirectory,
      homeDirectory: join(root, "home"),
      environment: command.environment,
    });
    const wrapped = session.prepare({ ...command, agentEnvironment });

    assert.equal(wrapped.environment.LFI_DSH_MODEL, "deepseek-v4-pro");
    // The ambient environment is still scrubbed around it.
    if (provider === "local") assert.equal(wrapped.environment.GH_TOKEN, undefined);
    await session.close();
  }
  await rm(root, { recursive: true, force: true });
});

test("none isolation session returns commands unchanged", async () => {
  const session = await openIsolationSession({
    provider: "none",
    agent: "codex",
    worktree: "/workspace/task",
    gitDirectory: "/repository/.git",
    homeDirectory: "/home/agent",
    environment: command.environment,
  });
  const wrapped = session.prepare(command);

  assert.strictEqual(wrapped, command);
  await session.close();
});

test("local isolation binds explicitly declared output directories writable", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-isolation-output-"));
  const gitDirectory = join(root, "repository", ".git");
  const outputDirectory = join(root, "repository", ".lfi", "logs");
  await Promise.all([
    mkdir(gitDirectory, { recursive: true }),
    mkdir(outputDirectory, { recursive: true }),
  ]);
  const session = await openIsolationSession({
    provider: "local",
    platform: "linux",
    agent: "codex",
    worktree: "/workspace/task",
    gitDirectory,
    homeDirectory: join(root, "home"),
    environment: command.environment,
  });
  const wrapped = session.prepare({
    ...command,
    writableDirectories: [outputDirectory],
  });

  assert.ok(
    wrapped.args.some(
      (value, index) =>
        value === "--bind" &&
        wrapped.args[index + 1] === outputDirectory &&
        wrapped.args[index + 2] === outputDirectory,
    ),
  );
  await session.close();
  await rm(root, { recursive: true, force: true });
});

test("boundary declarations contain the selected agent profile and shared skills", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-isolation-declaration-"));
  const gitDirectory = join(root, "repository", ".git");
  const homeDirectory = join(root, "home", "agent");
  await Promise.all([
    mkdir(gitDirectory, { recursive: true }),
    mkdir(join(homeDirectory, ".ssh"), { recursive: true }),
    mkdir(join(homeDirectory, ".config", "gh"), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(join(homeDirectory, ".git-credentials"), "code-host credential"),
    writeFile(join(homeDirectory, ".netrc"), "code-host credential"),
  ]);
  const stateSubdirectoryByAgent = {
    codex: ".codex",
    pi: ".pi/agent",
    claude: ".claude",
    dsh: ".dsh",
  } as const;
  for (const agent of ["codex", "pi", "claude", "dsh"] as const) {
    const declaration = await resolveIsolationDeclaration({
      agent,
      worktree: "/workspace/task",
      gitDirectory,
      homeDirectory,
      environment: command.environment,
    }, join(gitDirectory, "safe-git-config"));

    const profile = resolveAgentProfile(agent, homeDirectory, command.environment);
    assert.deepEqual(declaration.agentProfilePaths, profile.paths);
    assert.equal(declaration.skillsDirectory, profile.skillsDirectory);
    const boundaryPaths = [
      ...declaration.agentProfilePaths,
      declaration.skillsDirectory,
    ];
    const stateSubdirectory = stateSubdirectoryByAgent[agent];
    for (const excluded of [
      join(homeDirectory, `${stateSubdirectory}/history.jsonl`),
      join(homeDirectory, `${stateSubdirectory}/sessions`),
      join(homeDirectory, `${stateSubdirectory}/attachments`),
      join(homeDirectory, `${stateSubdirectory}/browser`),
      join(homeDirectory, `${stateSubdirectory}/cache`),
      join(homeDirectory, ".config/gh"),
      join(homeDirectory, ".ssh"),
      join(homeDirectory, ".git-credentials"),
      join(homeDirectory, ".netrc"),
    ]) {
      assert.equal(boundaryPaths.includes(excluded), false);
    }
  }
  await rm(root, { recursive: true, force: true });
});

test("withIsolationSession closes after failure", async () => {
  let closed = false;
  await assert.rejects(
    withIsolationSession(
      async () => ({
        prepare: <Command>(value: Command) => value,
        run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        close: async () => { closed = true; },
      }),
      async () => { throw new Error("command failed"); },
    ),
    /command failed/u,
  );
  assert.equal(closed, true);
});

test("the lighter provider builds its boundary from the platform's mechanism", () => {
  assert.equal(resolveIsolationMechanism("local", "linux"), "bubblewrap");
  assert.equal(resolveIsolationMechanism("local", "darwin"), "seatbelt");
  assert.equal(resolveIsolationMechanism("none", "darwin"), "none");
  assert.equal(resolveIsolationMechanism("none", "linux"), "none");
});

const seatbeltSession = async (root: string) => {
  const gitDirectory = join(root, "repository", ".git");
  const homeDirectory = join(root, "home", "agent");
  await Promise.all([
    mkdir(join(homeDirectory, ".ssh"), { recursive: true }),
    mkdir(join(homeDirectory, ".config", "gh"), { recursive: true }),
    mkdir(gitDirectory, { recursive: true }),
  ]);
  await Promise.all([
    writeFile(join(homeDirectory, ".git-credentials"), "secret"),
    writeFile(join(gitDirectory, "config"), "unsafe"),
  ]);
  return {
    gitDirectory,
    homeDirectory,
    session: await openIsolationSession({
      provider: "local",
      platform: "darwin",
      agent: "claude",
      worktree: join(root, "task"),
      gitDirectory,
      homeDirectory,
      environment: command.environment,
    }),
  };
};

test("seatbelt isolation denies every write the lighter mechanism does not bind", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-isolation-seatbelt-"));
  const { session, gitDirectory, homeDirectory } = await seatbeltSession(root);
  const logDirectory = join(root, "logs");
  const wrapped = session.prepare({ ...command, writableDirectories: [logDirectory] });

  assert.equal(wrapped.command, "sandbox-exec");
  assert.equal(wrapped.args[0], "-p");
  assert.deepEqual(wrapped.args.slice(2), ["--", "codex", "exec", "-"]);
  const profile = wrapped.args[1] ?? "";
  assert.match(profile, /^\(version 1\)\n\(allow default\)\n\(deny file-write\* \(subpath "\/"\)\)/u);
  for (const writable of [
    join(root, "task"),
    gitDirectory,
    join(homeDirectory, ".npm"),
    join(homeDirectory, ".local/share/pnpm/store"),
    join(homeDirectory, ".claude"),
    join(homeDirectory, ".claude.json"),
    logDirectory,
    "/tmp",
    "/dev",
  ]) {
    assert.ok(
      profile.includes(`(allow file-write* (subpath "${writable}"))`),
      `${writable} must stay writable`,
    );
  }
  for (const credential of [
    join(homeDirectory, ".ssh"),
    join(homeDirectory, ".config/gh"),
  ]) {
    assert.ok(
      profile.includes(`(deny file-read* (subpath "${credential}"))`),
      `${credential} must be unreachable`,
    );
  }
  assert.ok(
    profile.includes(`(deny file-read* (literal "${join(homeDirectory, ".git-credentials")}"))`),
  );
  // A firmlinked path is named by both spellings, because Seatbelt matches the
  // resolved one and a temporary directory arrives unresolved.
  assert.ok(profile.includes('(allow file-write* (subpath "/private/tmp"))'));
  assert.ok(
    profile.includes(`(allow file-write* (subpath "/private${join(root, "task")}"))`) ||
      !root.startsWith("/var"),
  );
  assert.equal(wrapped.environment.GH_TOKEN, undefined);
  assert.equal(wrapped.environment.OPENAI_API_KEY, "agent-api-test-value");
  assert.equal(wrapped.environment.GIT_CONFIG_GLOBAL, "/dev/null");
  await session.close();
  await rm(root, { recursive: true, force: true });
});

test("seatbelt isolation neutralises the repository's credential-bearing configuration", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-isolation-seatbelt-git-"));
  const repository = join(root, "repository");
  await mkdir(repository, { recursive: true });
  const git = async (...args: string[]) => {
    const result = await runCommand("git", args, { cwd: repository });
    assert.equal(result.exitCode, 0, result.stderr);
  };
  await git("init", "-b", "main");
  await git("config", "remote.origin.url", "https://code-host-test-value@example.test/p.git");
  await git("config", "http.extraheader", "authorization: test");
  await git("config", "user.email", "agent@example.test");
  const gitDirectory = join(repository, ".git");
  const declaration = await resolveIsolationDeclaration(
    {
      agent: "claude",
      worktree: repository,
      gitDirectory,
      homeDirectory: join(root, "home"),
      environment: command.environment,
    },
    join(root, "safe-git-config"),
  );

  assert.deepEqual(
    [...declaration.credentialGitConfigKeys].sort(),
    ["http.extraheader", "remote.origin.url"],
  );
  // The identity the user configured is not a credential and is not touched.
  assert.equal(declaration.credentialGitConfigKeys.includes("user.email"), false);

  const session = await openIsolationSession({
    provider: "local",
    platform: "darwin",
    agent: "claude",
    worktree: repository,
    gitDirectory,
    homeDirectory: join(root, "home"),
    environment: command.environment,
  });
  const wrapped = session.prepare(command);
  const keys = [wrapped.environment.GIT_CONFIG_KEY_0, wrapped.environment.GIT_CONFIG_KEY_1];

  assert.equal(wrapped.environment.GIT_CONFIG_COUNT, "2");
  assert.deepEqual([...keys].sort(), ["http.extraheader", "remote.origin.url"]);
  assert.equal(wrapped.environment.GIT_CONFIG_VALUE_0, "");
  assert.equal(wrapped.environment.GIT_CONFIG_VALUE_1, "");
  await session.close();
  await rm(root, { recursive: true, force: true });
});

test("a resolved package store is shared, declared, and writable under both mechanisms", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-isolation-store-"));
  const gitDirectory = join(root, "repository", ".git");
  const worktree = join(root, "task");
  await Promise.all([
    mkdir(gitDirectory, { recursive: true }),
    mkdir(worktree, { recursive: true }),
  ]);
  // The store is only worth asking about where the project keeps a pnpm
  // lockfile, so the question is posed the way a real worktree poses it.
  await writeFile(join(worktree, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  const declaration = await resolveIsolationDeclaration(
    {
      agent: "claude",
      worktree,
      gitDirectory,
      homeDirectory: join(root, "home"),
      environment: process.env,
    },
    join(root, "safe-git-config"),
  );
  const store = declaration.packageStoreDirectory;
  // The store is the host's own, so a machine without the package manager has
  // none to declare and the rest of the boundary is unchanged.
  if (store === undefined) return;

  assert.ok(store.startsWith("/"));
  // Asked once outside the boundary and stated as configuration, so that nothing
  // inside has to probe a state home it is not allowed to write.
  assert.equal(declaration.environment.npm_config_store_dir, store);
  for (const platform of ["linux", "darwin"] as const) {
    const session = await openIsolationSession({
      provider: "local",
      platform,
      agent: "claude",
      worktree,
      gitDirectory,
      homeDirectory: join(root, "home"),
      environment: process.env,
    });
    const wrapped = session.prepare(command);
    assert.equal(wrapped.environment.npm_config_store_dir, store);
    if (platform === "linux") {
      assert.ok(
        wrapped.args.some(
          (value, index) =>
            value === "--bind-try" &&
            wrapped.args[index + 1] === store &&
            wrapped.args[index + 2] === store,
        ),
        "bubblewrap must keep the store writable",
      );
    } else {
      assert.ok(
        (wrapped.args[1] ?? "").includes(`(allow file-write* (subpath "${store}"))`),
        "seatbelt must keep the store writable",
      );
    }
    await session.close();
  }
  await rm(root, { recursive: true, force: true });
});
