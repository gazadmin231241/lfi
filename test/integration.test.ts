import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_CONFIG } from "../src/config.js";
import { integrateAttempts } from "../src/integration.js";
import { runCommand } from "../src/process.js";
import { mergeWithAgent } from "../src/runner-support.js";
import { codexCompletionEvent } from "./helpers/agent-events.js";
import { resolveIsolationMechanism } from "../src/isolation-provider.js";
import { installFakeIsolation, useFixtureSkillRoot } from "./support.js";

// Prompt rendering inlines skill bodies, so stock templates need a skill root
// that does not depend on what this machine has installed.
useFixtureSkillRoot();

const conflictedRepository = async (
  codexBody: string,
  kind: "text" | "modify-delete" = "text",
) => {
  const root = await mkdtemp(join(tmpdir(), "lfi-merge-repair-"));
  const tools = join(root, "tools");
  const logs = join(root, "logs");
  await mkdir(tools);
  await writeFile(
    join(tools, "codex"),
    `#!/bin/sh\n${codexBody}\n${codexCompletionEvent("completed", "resolved")}\n`,
  );
  await installFakeIsolation(tools, join(logs, "isolation-calls"));
  await chmod(join(tools, "codex"), 0o755);
  const git = async (...args: string[]) => {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
  };
  await git("init", "-b", "main");
  await git("config", "user.name", "LFI Test");
  await git("config", "user.email", "lfi@example.test");
  await writeFile(join(root, ".gitignore"), "logs/\n");
  await writeFile(join(root, "conflict.txt"), "base\n");
  await git("add", ".");
  await git("commit", "-m", "test: initialize repository");
  await git("switch", "-c", "feature");
  await writeFile(join(root, "conflict.txt"), "feature\n");
  await git("commit", "-am", "feat: change conflict file");
  await git("switch", "main");
  if (kind === "text") {
    await writeFile(join(root, "conflict.txt"), "main\n");
    await git("commit", "-am", "fix: change conflict file");
  } else {
    await git("rm", "conflict.txt");
    await git("commit", "-m", "fix: remove conflict file");
  }
  const merge = await runCommand("git", ["merge", "feature"], { cwd: root });
  assert.notEqual(merge.exitCode, 0);
  return { root, tools, logs };
};

const repairWithFakeCodex = async (
  fixture: Awaited<ReturnType<typeof conflictedRepository>>,
  logName: string,
  allowedPaths?: readonly string[],
  config: Partial<typeof DEFAULT_CONFIG> = {},
) => {
  const originalPath = process.env.PATH;
  process.env.PATH = `${fixture.tools}:${originalPath ?? ""}`;
  try {
    await mergeWithAgent({
      cwd: fixture.root,
      context: "Resolve the test integration.",
      config: { ...DEFAULT_CONFIG, VALIDATE_COMMAND: "true", ...config },
      gitDirectory: join(fixture.root, ".git"),
      log: {
        directory: fixture.logs,
        startedAt: "2026-07-30T13:44:12.749Z",
        iteration: 1,
      },
      logName,
      language: "en",
      ...(allowedPaths ? { allowedPaths } : {}),
    });
  } finally {
    process.env.PATH = originalPath;
  }
};

test("integration repair uses the standard model fallback and independent reasoning", async () => {
  const fixture = await conflictedRepository(
    "printf '%s\\n' \"$*\" > merger-args.txt; printf 'resolved\\n' > conflict.txt; git add --all; git commit -m 'agent: resolve routing conflict'",
  );
  await repairWithFakeCodex(fixture, "merge-routing", undefined, {
    DEFAULT_MODEL: "legacy",
    STANDARD_MODEL: "terra",
    REASONING_EFFORT: "low",
    MERGER_REASONING_EFFORT: "high",
  });

  const args = await readFile(join(fixture.root, "merger-args.txt"), "utf8");
  assert.match(args, /--model terra\b/u);
  assert.match(args, /model_reasoning_effort="high"/u);
  assert.doesNotMatch(args, /model_reasoning_effort="low"/u);
});

test("successful merge repair is committed by LFI after the agent resolves it", async () => {
  const fixture = await conflictedRepository(
    "printf 'resolved\\n' > conflict.txt",
  );
  await repairWithFakeCodex(fixture, "merge-test");

  assert.equal(
    await readFile(join(fixture.root, "conflict.txt"), "utf8"),
    "resolved\n",
  );
  const status = await runCommand("git", ["status", "--porcelain"], {
    cwd: fixture.root,
  });
  assert.equal(status.stdout, "");
  const subject = await runCommand("git", ["log", "-1", "--format=%s"], {
    cwd: fixture.root,
  });
  assert.equal(subject.stdout.trim(), "chore(lfi): resolve integration");
  assert.match(
    await readFile(join(fixture.logs, "isolation-calls"), "utf8"),
    resolveIsolationMechanism("local") === "seatbelt"
      ? /\|[\s\S]*?-- codex [\s\S]*?--sandbox danger-full-access [\s\S]*?--add-dir/u
      : /\|[\s\S]*?-- codex [\s\S]*?--sandbox workspace-write [\s\S]*?--add-dir/u,
  );
});

test("merge repair cannot commit unresolved conflicts", async () => {
  const fixture = await conflictedRepository(":");
  await assert.rejects(
    repairWithFakeCodex(fixture, "merge-unresolved"),
    /Merger did not resolve conflict\.txt/u,
  );

  const unmerged = await runCommand(
    "git",
    ["diff", "--name-only", "--diff-filter=U"],
    { cwd: fixture.root },
  );
  assert.equal(unmerged.stdout.trim(), "conflict.txt");
  const subject = await runCommand("git", ["log", "-1", "--format=%s"], {
    cwd: fixture.root,
  });
  assert.equal(subject.stdout.trim(), "fix: change conflict file");
});

test("merge repair cannot commit an unchanged markerless conflict", async () => {
  const fixture = await conflictedRepository(":", "modify-delete");

  await assert.rejects(
    repairWithFakeCodex(fixture, "merge-markerless"),
    /Merger did not resolve conflict\.txt/u,
  );

  const unmerged = await runCommand(
    "git",
    ["diff", "--name-only", "--diff-filter=U"],
    { cwd: fixture.root },
  );
  assert.equal(unmerged.stdout.trim(), "conflict.txt");
});

test("repair cannot modify a path outside its allowlist", async () => {
  const fixture = await conflictedRepository(
    "printf 'resolved\\n' > conflict.txt; printf 'unrelated\\n' > unrelated.txt; git add --all; git commit -m 'agent: out of scope repair'",
  );

  await assert.rejects(
    repairWithFakeCodex(fixture, "merge-out-of-scope", ["conflict.txt"]),
    /outside the integrated diff: unrelated\.txt/u,
  );

  const subject = await runCommand("git", ["log", "-1", "--format=%s"], {
    cwd: fixture.root,
  });
  assert.equal(subject.stdout.trim(), "agent: out of scope repair");
});

test("merger execution in the integration worktree passes through isolation", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-isolated-integration-"));
  const worktreesRoot = join(root, ".lfi", "worktrees");
  const logs = join(root, ".lfi", "logs");
  const tools = join(root, "tools");
  const isolationCalls = join(root, ".lfi", "isolation-calls");
  await mkdir(worktreesRoot, { recursive: true });
  await mkdir(logs, { recursive: true });
  await mkdir(tools);
  await installFakeIsolation(tools, isolationCalls);
  await writeFile(
    join(tools, "codex"),
    `#!/bin/sh
printf 'agent resolution\n' > conflict.txt
git add conflict.txt
git commit -m 'agent: resolve integration worktree conflict'
${codexCompletionEvent("completed", "resolved")}
`,
  );
  await chmod(join(tools, "codex"), 0o755);
  const git = async (...args: string[]) => {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
  };
  await git("init", "-b", "main");
  await git("config", "user.name", "LFI Test");
  await git("config", "user.email", "lfi@example.test");
  await writeFile(join(root, ".gitignore"), ".lfi/*\ntools/\n");
  await writeFile(join(root, "conflict.txt"), "base\n");
  await git("add", ".");
  await git("commit", "-m", "test: initialize repository");
  const remote = await mkdtemp(join(tmpdir(), "lfi-isolated-origin-"));
  const initialized = await runCommand("git", ["init", "--bare", remote]);
  assert.equal(initialized.exitCode, 0, initialized.stderr);
  await git("remote", "add", "origin", remote);
  await git("push", "-u", "origin", "main");
  for (const [branch, content] of [
    ["lfi/lfi-1", "first\n"],
    ["lfi/lfi-2", "second\n"],
  ] as const) {
    await git("switch", "-c", branch, "main");
    await writeFile(join(root, "conflict.txt"), content);
    await git("commit", "-am", `agent: ${branch}`);
  }
  await git("switch", "main");

  const originalPath = process.env.PATH;
  process.env.PATH = `${tools}:${originalPath ?? ""}`;
  try {
    await integrateAttempts({
      cwd: root,
      worktreesRoot,
      baseRef: "main",
      baseBranch: "main",
      runId: "isolated-merger",
      log: { directory: logs, startedAt: new Date().toISOString(), iteration: 1 },
      attempts: [1, 2].map((number) => ({
        task: {
          id: `LFI-${number}`,
          number,
          title: `Task ${number}`,
          sourcePath: join(root, `task-${number}.md`),
          body: "Resolve the conflict.",
        },
        accepted: true,
        summary: "implemented",
        worktreePath: root,
        branch: `lfi/lfi-${number}`,
      })),
      config: { ...DEFAULT_CONFIG, VALIDATE_COMMAND: "true" },
      gitDirectory: join(root, ".git"),
      language: "en",
      beforeDelivery: async (integrationPath) => {
        await mkdir(join(integrationPath, ".scratch"), { recursive: true });
        for (const number of [1, 2]) {
          await writeFile(
            join(integrationPath, ".scratch", `[DONE] LFI-${number} — task.md`),
            "Type: task\nBlocked by: None\nTier: light\n\nDone.\n",
          );
        }
        const added = await runCommand("git", ["add", ".scratch"], {
          cwd: integrationPath,
        });
        assert.equal(added.exitCode, 0, added.stderr);
        const committed = await runCommand(
          "git",
          ["commit", "-m", "chore(lfi): complete LFI-1, LFI-2"],
          { cwd: integrationPath },
        );
        assert.equal(committed.exitCode, 0, committed.stderr);
      },
    });
  } finally {
    process.env.PATH = originalPath;
  }

  assert.match(
    await readFile(isolationCalls, "utf8"),
    /worktrees\/integration-isolated-merger-1\|[\s\S]*?-- codex /u,
  );
  assert.equal(await readFile(join(root, "conflict.txt"), "utf8"), "agent resolution\n");
});

test("a red baseline is diagnosed by wide validation repair and never treated as a pass", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-wide-validation-repair-"));
  const worktreesRoot = join(root, ".lfi", "worktrees");
  const logs = join(root, ".lfi", "logs");
  const tools = join(root, "tools");
  const repairPrompt = join(root, "repair-prompt");
  await mkdir(worktreesRoot, { recursive: true });
  await mkdir(logs, { recursive: true });
  await mkdir(tools);
  await writeFile(
    join(tools, "codex"),
    `#!/bin/sh
prompt=$(cat)
printf '%s' "$prompt" > "${repairPrompt}"
printf 'fixed\n' > validation-fixed.txt
${codexCompletionEvent("completed", "repaired baseline validation")}
`,
  );
  await chmod(join(tools, "codex"), 0o755);
  const git = async (...args: string[]) => {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
  };
  await git("init", "-b", "main");
  await git("config", "user.name", "LFI Test");
  await git("config", "user.email", "lfi@example.test");
  await writeFile(join(root, ".gitignore"), ".lfi/*\ntools/\nrepair-prompt\n");
  await writeFile(join(root, "base.txt"), "base\n");
  await git("add", ".");
  await git("commit", "-m", "test: initialize repository");
  const remote = await mkdtemp(join(tmpdir(), "lfi-wide-validation-origin-"));
  const initialized = await runCommand("git", ["init", "--bare", remote]);
  assert.equal(initialized.exitCode, 0, initialized.stderr);
  await git("remote", "add", "origin", remote);
  await git("push", "-u", "origin", "main");
  await git("switch", "-c", "lfi/lfi-1");
  await writeFile(join(root, "worker.txt"), "worker\n");
  await git("add", "worker.txt");
  await git("commit", "-m", "feat: worker result");
  await git("switch", "main");

  const originalPath = process.env.PATH;
  process.env.PATH = `${tools}:${originalPath ?? ""}`;
  try {
    await integrateAttempts({
      cwd: root,
      worktreesRoot,
      baseRef: "main",
      baseBranch: "main",
      runId: "wide-validation-repair",
      log: { directory: logs, startedAt: new Date().toISOString(), iteration: 1 },
      attempts: [{
        task: {
          id: "LFI-1",
          number: 1,
          title: "Deliver worker result",
          sourcePath: join(root, "task.md"),
          body: "Deliver the result.",
        },
        accepted: true,
        summary: "implemented",
        worktreePath: root,
        branch: "lfi/lfi-1",
      }],
      config: {
        ...DEFAULT_CONFIG,
        ISOLATION_PROVIDER: "none",
        VALIDATION_RETRY_COUNT: 0,
        VALIDATION_REPAIR_ATTEMPTS: 1,
        VALIDATE_COMMAND: "test -f validation-fixed.txt",
      },
      gitDirectory: join(root, ".git"),
      language: "en",
      beforeDelivery: async (integrationPath) => {
        await mkdir(join(integrationPath, ".scratch"), { recursive: true });
        await writeFile(
          join(integrationPath, ".scratch", "[DONE] LFI-1 — task.md"),
          "Type: task\nBlocked by: None\nTier: light\n\nDone.\n",
        );
        const added = await runCommand("git", ["add", ".scratch"], {
          cwd: integrationPath,
        });
        assert.equal(added.exitCode, 0, added.stderr);
        const committed = await runCommand(
          "git",
          ["commit", "-m", "chore(lfi): complete LFI-1"],
          { cwd: integrationPath },
        );
        assert.equal(committed.exitCode, 0, committed.stderr);
      },
    });
  } finally {
    process.env.PATH = originalPath;
  }

  const prompt = await readFile(repairPrompt, "utf8");
  assert.match(prompt, /base revision also fails/u);
  assert.match(prompt, /First reproduce the specific reported failure/u);
  assert.match(prompt, /Integrated changed paths:\n- worker\.txt/u);
  assert.match(prompt, /Configured command: test -f validation-fixed\.txt/u);
  assert.equal(await readFile(join(root, "validation-fixed.txt"), "utf8"), "fixed\n");
});

test("a green baseline routes validation from narrow repair to wide repair", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-narrow-wide-repair-"));
  const worktreesRoot = join(root, ".lfi", "worktrees");
  const logs = join(root, ".lfi", "logs");
  const tools = join(root, "tools");
  const calls = join(root, "repair-calls");
  const prompts = join(root, "repair-prompts");
  await mkdir(worktreesRoot, { recursive: true });
  await mkdir(logs, { recursive: true });
  await mkdir(tools);
  await writeFile(
    join(tools, "codex"),
    `#!/bin/sh
prompt=$(cat)
call=1
if [ -f "${calls}" ]; then call=$(( $(wc -l < "${calls}") + 1 )); fi
printf '%s\n' "$call" >> "${calls}"
printf '%s' "$prompt" > "${prompts}.$call"
if [ "$call" -eq 1 ]; then
  printf 'narrow repair\n' > worker.txt
else
  printf 'wide repair\n' > validation-fixed.txt
fi
${codexCompletionEvent("completed", "validation repair")}
`,
  );
  await chmod(join(tools, "codex"), 0o755);
  const git = async (...args: string[]) => {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
  };
  await git("init", "-b", "main");
  await git("config", "user.name", "LFI Test");
  await git("config", "user.email", "lfi@example.test");
  await writeFile(
    join(root, ".gitignore"),
    ".lfi/*\ntools/\nrepair-calls\nrepair-prompts.*\n",
  );
  await writeFile(join(root, "base.txt"), "base\n");
  await git("add", ".");
  await git("commit", "-m", "test: initialize repository");
  const remote = await mkdtemp(join(tmpdir(), "lfi-narrow-wide-origin-"));
  const initialized = await runCommand("git", ["init", "--bare", remote]);
  assert.equal(initialized.exitCode, 0, initialized.stderr);
  await git("remote", "add", "origin", remote);
  await git("push", "-u", "origin", "main");
  await git("switch", "-c", "lfi/lfi-1");
  await writeFile(join(root, "worker.txt"), "worker\n");
  await git("add", "worker.txt");
  await git("commit", "-m", "feat: worker result");
  await git("switch", "main");

  const originalPath = process.env.PATH;
  process.env.PATH = `${tools}:${originalPath ?? ""}`;
  try {
    await integrateAttempts({
      cwd: root,
      worktreesRoot,
      baseRef: "main",
      baseBranch: "main",
      runId: "narrow-wide-repair",
      log: { directory: logs, startedAt: new Date().toISOString(), iteration: 1 },
      attempts: [{
        task: {
          id: "LFI-1",
          number: 1,
          title: "Deliver worker result",
          sourcePath: join(root, "task.md"),
          body: "Deliver the result.",
        },
        accepted: true,
        summary: "implemented",
        worktreePath: root,
        branch: "lfi/lfi-1",
      }],
      config: {
        ...DEFAULT_CONFIG,
        ISOLATION_PROVIDER: "none",
        VALIDATION_RETRY_COUNT: 0,
        VALIDATION_REPAIR_ATTEMPTS: 2,
        VALIDATE_COMMAND:
          "if test -f worker.txt; then test -f validation-fixed.txt; else true; fi",
      },
      gitDirectory: join(root, ".git"),
      language: "en",
      beforeDelivery: async (integrationPath) => {
        await mkdir(join(integrationPath, ".scratch"), { recursive: true });
        await writeFile(
          join(integrationPath, ".scratch", "[DONE] LFI-1 — task.md"),
          "Type: task\nBlocked by: None\nTier: light\n\nDone.\n",
        );
        const added = await runCommand("git", ["add", ".scratch"], {
          cwd: integrationPath,
        });
        assert.equal(added.exitCode, 0, added.stderr);
        const committed = await runCommand(
          "git",
          ["commit", "-m", "chore(lfi): complete LFI-1"],
          { cwd: integrationPath },
        );
        assert.equal(committed.exitCode, 0, committed.stderr);
      },
    });
  } finally {
    process.env.PATH = originalPath;
  }

  assert.equal(await readFile(calls, "utf8"), "1\n2\n");
  assert.equal(
    await readFile(join(logs, "integration-validation-repair-1.log"), "utf8")
      .then(() => true),
    true,
  );
  assert.match(await readFile(`${prompts}.1`, "utf8"), /stay within the listed paths/u);
  assert.match(await readFile(`${prompts}.2`, "utf8"), /full worktree access is available/u);
  assert.match(await readFile(`${prompts}.2`, "utf8"), /Integrated changed paths:\n- worker\.txt/u);
  assert.equal(await readFile(join(root, "validation-fixed.txt"), "utf8"), "wide repair\n");
});

test("integration refuses delivery when accepted work was not recorded as done", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-missing-completion-"));
  const worktreesRoot = join(root, ".lfi", "worktrees");
  const logs = join(root, ".lfi", "logs");
  await mkdir(worktreesRoot, { recursive: true });
  await mkdir(logs, { recursive: true });
  const git = async (...args: string[]) => {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
  };
  await git("init", "-b", "main");
  await git("config", "user.name", "LFI Test");
  await git("config", "user.email", "lfi@example.test");
  await mkdir(join(root, ".scratch"), { recursive: true });
  await writeFile(
    join(root, ".scratch", "[READY] LFI-1 — task.md"),
    "Type: task\nBlocked by: None\nTier: light\n\nDo the work.\n",
  );
  await git("add", ".");
  await git("commit", "-m", "test: initialize repository");
  const remote = await mkdtemp(join(tmpdir(), "lfi-missing-completion-origin-"));
  const initialized = await runCommand("git", ["init", "--bare", remote]);
  assert.equal(initialized.exitCode, 0, initialized.stderr);
  await git("remote", "add", "origin", remote);
  await git("push", "-u", "origin", "main");
  await git("switch", "-c", "lfi/lfi-1");
  await writeFile(join(root, "implemented.txt"), "implemented\n");
  await git("add", "implemented.txt");
  await git("commit", "-m", "feat: implement LFI-1");
  await git("switch", "main");

  await assert.rejects(
    integrateAttempts({
      cwd: root,
      worktreesRoot,
      baseRef: "main",
      baseBranch: "main",
      runId: "missing-completion",
      log: { directory: logs, startedAt: new Date().toISOString(), iteration: 1 },
      attempts: [
        {
          task: {
            id: "LFI-1",
            number: 1,
            title: "Task",
            sourcePath: join(root, ".scratch", "[READY] LFI-1 — task.md"),
            body: "Do the work.",
          },
          accepted: true,
          summary: "implemented",
          worktreePath: root,
          branch: "lfi/lfi-1",
        },
      ],
      config: { ...DEFAULT_CONFIG, VALIDATE_COMMAND: "true" },
      gitDirectory: join(root, ".git"),
      language: "en",
      beforeDelivery: async () => undefined,
    }),
    /Completion checkpoint is missing for LFI-1/u,
  );
});

// A base branch that merely moved ahead is now relocated onto and delivered
// (see test/integration-relocate.test.ts); delivery is still refused when the
// host worktree itself blocks the update, which relocation cannot fix.
test("integration refuses delivery when the host worktree blocks the fast-forward", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-host-update-"));
  const worktreesRoot = join(root, ".lfi", "worktrees");
  const logs = join(root, ".lfi", "logs");
  await mkdir(worktreesRoot, { recursive: true });
  await mkdir(logs, { recursive: true });
  const git = async (...args: string[]) => {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
  };
  await git("init", "-b", "main");
  await git("config", "user.name", "LFI Test");
  await git("config", "user.email", "lfi@example.test");
  await writeFile(join(root, "base.txt"), "base\n");
  await git("add", ".");
  await git("commit", "-m", "test: initialize repository");
  const remote = await mkdtemp(join(tmpdir(), "lfi-host-update-origin-"));
  const initialized = await runCommand("git", ["init", "--bare", remote]);
  assert.equal(initialized.exitCode, 0, initialized.stderr);
  await git("remote", "add", "origin", remote);
  await git("push", "-u", "origin", "main");
  await git("switch", "-c", "lfi/lfi-1");
  await writeFile(join(root, "worker.txt"), "worker\n");
  await git("add", "worker.txt");
  await git("commit", "-m", "feat: worker result");
  await git("switch", "main");

  const attempt = () =>
    integrateAttempts({
      cwd: root,
      worktreesRoot,
      baseRef: "main",
      baseBranch: "main",
      runId: "localized-host-update",
      log: { directory: logs, startedAt: new Date().toISOString(), iteration: 1 },
      attempts: [
        {
          task: {
            id: "LFI-1",
            number: 1,
            title: "Deliver worker result",
            sourcePath: join(root, "task.md"),
            body: "Deliver the result.",
          },
          accepted: true,
          summary: "implemented",
          worktreePath: root,
          branch: "lfi/lfi-1",
        },
      ],
      config: { ...DEFAULT_CONFIG, VALIDATE_COMMAND: "true" },
      gitDirectory: join(root, ".git"),
      language: "ru",
      beforeDelivery: async (integrationPath) => {
        await mkdir(join(integrationPath, ".scratch"), { recursive: true });
        await writeFile(
          join(integrationPath, ".scratch", "[DONE] LFI-1 — task.md"),
          "Type: task\nBlocked by: None\nTier: light\n\nDone.\n",
        );
        const add = await runCommand("git", ["add", ".scratch"], {
          cwd: integrationPath,
        });
        assert.equal(add.exitCode, 0, add.stderr);
        const commit = await runCommand(
          "git",
          ["commit", "-m", "chore(lfi): complete LFI-1"],
          { cwd: integrationPath },
        );
        assert.equal(commit.exitCode, 0, commit.stderr);
      },
      beforeHostUpdate: async () => {
        await writeFile(join(root, "host.txt"), "host\n");
        await git("add", "host.txt");
        await git("commit", "-m", "test: advance host branch");
        // An untracked file stands where the update must write.
        await writeFile(join(root, "worker.txt"), "local edit\n");
      },
    });

  await assert.rejects(
    attempt(),
    /работа не доставлена[\s\S]*git merge --ff-only lfi\/integration-localized-host-update-1/u,
  );
  const localHead = await runCommand("git", ["log", "-1", "--format=%s"], {
    cwd: root,
  });
  assert.equal(localHead.stdout.trim(), "test: advance host branch");
  const remoteLog = await runCommand("git", ["log", "--format=%s", "main"], {
    cwd: remote,
  });
  assert.doesNotMatch(remoteLog.stdout, /chore\(lfi\): complete LFI-1/u);
});

test("an unreachable origin defers publication without failing delivery", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-push-deferred-"));
  const worktreesRoot = join(root, ".lfi", "worktrees");
  const logs = join(root, ".lfi", "logs");
  await mkdir(worktreesRoot, { recursive: true });
  await mkdir(logs, { recursive: true });
  const git = async (...args: string[]) => {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
  };
  await git("init", "-b", "main");
  await git("config", "user.name", "LFI Test");
  await git("config", "user.email", "lfi@example.test");
  await writeFile(join(root, "base.txt"), "base\n");
  await git("add", ".");
  await git("commit", "-m", "test: initialize repository");
  const remote = await mkdtemp(join(tmpdir(), "lfi-push-deferred-origin-"));
  const initialized = await runCommand("git", ["init", "--bare", remote]);
  assert.equal(initialized.exitCode, 0, initialized.stderr);
  await git("remote", "add", "origin", remote);
  await git("push", "-u", "origin", "main");
  await git("switch", "-c", "lfi/lfi-1");
  await writeFile(join(root, "worker.txt"), "worker\n");
  await git("add", "worker.txt");
  await git("commit", "-m", "feat: worker result");
  await git("switch", "main");
  await git("remote", "set-url", "origin", join(remote, "missing"));

  const result = await integrateAttempts({
    cwd: root,
    worktreesRoot,
    baseRef: "main",
    baseBranch: "main",
    runId: "push-deferred",
    log: { directory: logs, startedAt: new Date().toISOString(), iteration: 1 },
    attempts: [
      {
        task: {
          id: "LFI-1",
          number: 1,
          title: "Deliver worker result",
          sourcePath: join(root, "task.md"),
          body: "Deliver the result.",
        },
        accepted: true,
        summary: "implemented",
        worktreePath: root,
        branch: "lfi/lfi-1",
      },
    ],
    config: { ...DEFAULT_CONFIG, VALIDATE_COMMAND: "true" },
    gitDirectory: join(root, ".git"),
    language: "en",
    beforeDelivery: async (integrationPath) => {
      await mkdir(join(integrationPath, ".scratch"), { recursive: true });
      await writeFile(
        join(integrationPath, ".scratch", "[DONE] LFI-1 — task.md"),
        "Type: task\nBlocked by: None\nTier: light\n\nDone.\n",
      );
      const add = await runCommand("git", ["add", ".scratch"], {
        cwd: integrationPath,
      });
      assert.equal(add.exitCode, 0, add.stderr);
      const commit = await runCommand(
        "git",
        ["commit", "-m", "chore(lfi): complete LFI-1"],
        { cwd: integrationPath },
      );
      assert.equal(commit.exitCode, 0, commit.stderr);
    },
  });

  assert.equal(result.delivered, true);
  assert.equal(result.push, "deferred");
  assert.ok(result.pushNote);
  assert.match(result.pushNote, /Delivered locally.*next run/u);
  const localHead = await runCommand("git", ["log", "-1", "--format=%s"], {
    cwd: root,
  });
  assert.equal(localHead.stdout.trim(), "chore(lfi): complete LFI-1");
});

// A project can be planned before it has anything to check. An empty
// VALIDATE_COMMAND then means "no gate", so integration assembles and delivers
// the work instead of refusing the run.
test("an empty validation command delivers the integration unvalidated", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-no-validation-"));
  const worktreesRoot = join(root, ".lfi", "worktrees");
  const logs = join(root, ".lfi", "logs");
  await mkdir(worktreesRoot, { recursive: true });
  await mkdir(logs, { recursive: true });
  const git = async (...args: string[]) => {
    const result = await runCommand("git", args, { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
  };
  await git("init", "-b", "main");
  await git("config", "user.name", "LFI Test");
  await git("config", "user.email", "lfi@example.test");
  await writeFile(join(root, "base.txt"), "base\n");
  await git("add", ".");
  await git("commit", "-m", "test: initialize repository");
  await git("switch", "-c", "lfi/lfi-1");
  await writeFile(join(root, "worker.txt"), "worker\n");
  await git("add", "worker.txt");
  await git("commit", "-m", "feat: worker result");
  await git("switch", "main");

  const result = await integrateAttempts({
    cwd: root,
    worktreesRoot,
    baseRef: "main",
    baseBranch: "main",
    runId: "no-validation",
    log: { directory: logs, startedAt: new Date().toISOString(), iteration: 1 },
    attempts: [
      {
        task: {
          id: "LFI-1",
          number: 1,
          title: "Deliver worker result",
          sourcePath: join(root, "task.md"),
          body: "Deliver the result.",
        },
        accepted: true,
        summary: "implemented",
        worktreePath: root,
        branch: "lfi/lfi-1",
      },
    ],
    config: { ...DEFAULT_CONFIG, VALIDATE_COMMAND: "" },
    gitDirectory: join(root, ".git"),
    language: "en",
    beforeDelivery: async (integrationPath) => {
      await mkdir(join(integrationPath, ".scratch"), { recursive: true });
      await writeFile(
        join(integrationPath, ".scratch", "[DONE] LFI-1 — task.md"),
        "Type: task\nBlocked by: None\nTier: light\n\nDone.\n",
      );
      const add = await runCommand("git", ["add", ".scratch"], {
        cwd: integrationPath,
      });
      assert.equal(add.exitCode, 0, add.stderr);
      const commit = await runCommand(
        "git",
        ["commit", "-m", "chore(lfi): complete LFI-1"],
        { cwd: integrationPath },
      );
      assert.equal(commit.exitCode, 0, commit.stderr);
    },
  });

  assert.equal(result.delivered, true);
  const head = await runCommand("git", ["log", "-1", "--format=%s"], {
    cwd: root,
  });
  assert.equal(head.stdout.trim(), "chore(lfi): complete LFI-1");
});
