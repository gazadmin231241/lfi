import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseEnvConfig } from "../src/config.js";
import {
  advancedSettingsOptions,
  initializeProject,
  projectMenuOptions,
} from "../src/init.js";
import {
  defaultMergePrompt,
  defaultReviewPrompt,
  defaultTaskPrompt,
} from "../src/prompts.js";

// A superseded stock task prompt, quoted verbatim as a fixture. prompts.ts
// only keeps a hash of this text (see legacyDefaultTaskPromptHashes there),
// so the literal has to live here to exercise the upgrade path end to end.
const supersededStockTaskPrompt =
  "Приступай к реализации: {{TASK_ID}}\n\nИспользуй {{SKILL:implement}}.\n\nВсе необходимые локальные изменения в рамках задачи заранее разрешены. Работай только в текущем worktree. Production deploy и SSH запрещены.\n";

test("repeated init localizes stock templates and adds missing config settings", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-init-reconcile-"));
  const lfiRoot = join(root, ".lfi");
  await mkdir(join(lfiRoot, "prompts"), { recursive: true });
  await writeFile(
    join(lfiRoot, "config.env"),
    "BASE_BRANCH=main\nVALIDATE_COMMAND=pnpm check\n",
  );
  await writeFile(join(lfiRoot, "prompts", "review.md"), defaultReviewPrompt("en"));
  await writeFile(join(lfiRoot, "prompts", "merge.md"), "My merge instructions.\n");
  await writeFile(join(lfiRoot, "task-prompt.md"), defaultTaskPrompt("en"));

  assert.equal(
    await initializeProject({ cwd: root, language: "ru", yes: true }),
    "exists",
  );

  assert.equal(
    await readFile(join(lfiRoot, "prompts", "review.md"), "utf8"),
    defaultReviewPrompt("ru"),
  );
  assert.equal(
    await readFile(join(lfiRoot, "prompts", "task.md"), "utf8"),
    defaultTaskPrompt("ru"),
  );
  assert.equal(
    await readFile(join(lfiRoot, "prompts", "merge.md"), "utf8"),
    "My merge instructions.\n",
  );
  const configSource = await readFile(join(lfiRoot, "config.env"), "utf8");
  assert.match(configSource, /^REVIEW_ENABLED=true # /mu);
  assert.match(configSource, /^MAX_REMEDIATION_ROUNDS=1 # /mu);
  assert.match(configSource, /Добавлено повторным `lfi init`/u);
  assert.equal(parseEnvConfig(configSource).VALIDATE_COMMAND, "pnpm check");
});

test("repeated init upgrades a superseded stock task prompt", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-init-stock-upgrade-"));
  const lfiRoot = join(root, ".lfi");
  await mkdir(join(lfiRoot, "prompts"), { recursive: true });
  await writeFile(join(lfiRoot, "config.env"), "BASE_BRANCH=main\n");
  await writeFile(
    join(lfiRoot, "prompts", "task.md"),
    supersededStockTaskPrompt,
  );

  await initializeProject({ cwd: root, language: "ru", yes: true });

  assert.equal(
    await readFile(join(lfiRoot, "prompts", "task.md"), "utf8"),
    defaultTaskPrompt("ru"),
  );
});

test("repeated init upgrades the superseded stock re-review prompt to verification", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-init-verification-upgrade-"));
  const lfiRoot = join(root, ".lfi");
  await mkdir(join(lfiRoot, "prompts"), { recursive: true });
  await writeFile(join(lfiRoot, "config.env"), "BASE_BRANCH=main\n");
  await writeFile(
    join(lfiRoot, "prompts", "re-review.md"),
    `Perform one targeted re-review of the committed remediation. Check only the original findings below and regression risk in the remediated area; do not broaden the review.

Base ref: {{BASE_REF}}

Original findings (verbatim):
{{FINDINGS}}
`,
  );

  await initializeProject({ cwd: root, language: "ru", yes: true });

  assert.match(
    await readFile(join(lfiRoot, "prompts", "re-review.md"), "utf8"),
    /Проверь, устранено ли каждое исходное блокирующее замечание/u,
  );
});

test("repeated init keeps a custom legacy task prompt", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-init-custom-legacy-"));
  const lfiRoot = join(root, ".lfi");
  await mkdir(lfiRoot, { recursive: true });
  await writeFile(join(lfiRoot, "config.env"), "BASE_BRANCH=main\n");
  await writeFile(join(lfiRoot, "task-prompt.md"), "My task instructions.\n");

  await initializeProject({ cwd: root, language: "ru", yes: true });

  await assert.rejects(readFile(join(lfiRoot, "prompts", "task.md"), "utf8"));
  assert.equal(
    await readFile(join(lfiRoot, "task-prompt.md"), "utf8"),
    "My task instructions.\n",
  );
});

test("repeated init applies explicit configuration options", async () => {
  const root = await mkdtemp(join(tmpdir(), "lfi-init-options-"));
  const lfiRoot = join(root, ".lfi");
  await mkdir(lfiRoot, { recursive: true });
  await writeFile(join(lfiRoot, "config.env"), "BASE_BRANCH=main\nMAX_PARALLEL=2\n");

  await initializeProject({
    cwd: root,
    language: "en",
    yes: true,
    model: "gpt-test",
    reasoning: "high",
    retentionDays: 9,
  });

  const config = parseEnvConfig(await readFile(join(lfiRoot, "config.env"), "utf8"));
  assert.equal(config.DEFAULT_MODEL, "codex:gpt-test:high");
  assert.equal(config.LIGHT_MODEL, "codex:gpt-test:high");
  assert.equal(config.REASONING_EFFORT, "high");
  assert.equal(config.LOG_RETENTION_DAYS, 9);
  assert.equal(config.MAX_PARALLEL, 2);
});

test("the project menu lists every action in both languages", () => {
  const ru = projectMenuOptions("ru");
  assert.deepEqual(
    ru.map((option) => option.value),
    ["models", "language", "advanced", "exit"],
  );
  assert.deepEqual(
    ru.map((option) => option.label),
    [
      "Сменить модели",
      "Сменить язык",
      "Расширенные настройки",
      "Выход",
    ],
  );
  assert.equal(ru[1]?.hint, "(ru)");

  const en = projectMenuOptions("en");
  assert.deepEqual(
    en.map((option) => option.label),
    [
      "Change models",
      "Change language",
      "Advanced settings",
      "Exit",
    ],
  );
  assert.equal(en[1]?.hint, "(en)");
});

test("the advanced entry carries no hint", () => {
  for (const language of ["ru", "en"] as const) {
    const advanced = projectMenuOptions(language)[2];
    assert.equal(advanced?.value, "advanced");
    assert.equal(advanced?.hint, undefined);
  }
});

test("advancedSettingsOptions lists all settings with hints in Russian and English", () => {
  const config = {
    ...parseEnvConfig(""),
    BASE_BRANCH: "develop",
    VALIDATE_COMMAND: "npm test",
    WORKTREE_SETUP_COMMAND: "npm install",
    MAX_PARALLEL: 4,
    MAX_STAGES: 12,
    IDLE_TIMEOUT_MINUTES: 15,
    ISOLATION_PROVIDER: "local" as const,
  };

  const ru = advancedSettingsOptions(config, "ru");
  assert.equal(ru.length, 9);
  assert.deepEqual(
    ru.map((o) => o.value),
    [
      "baseBranch",
      "validateCommand",
      "taskValidateCommand",
      "worktreeSetupCommand",
      "maxParallel",
      "maxStages",
      "idleTimeout",
      "isolationProvider",
      "back",
    ],
  );
  assert.equal(ru[0]?.label, "Основная ветка");
  assert.equal(ru[0]?.hint, "[develop]");
  assert.equal(ru[7]?.label, "Провайдер изоляции");
  assert.equal(ru[7]?.hint, "[local]");
  assert.equal(ru[8]?.label, "Назад");

  const en = advancedSettingsOptions(config, "en");
  assert.equal(en[0]?.label, "Base branch");
  assert.equal(en[0]?.hint, "[develop]");
  assert.equal(en[8]?.label, "Back");
});
