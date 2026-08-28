import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  assertNoDirectInstalledSkillReference,
  defaultMergePrompt,
  defaultRemediationPrompt,
  defaultReReviewPrompt,
  defaultReviewPrompt,
  defaultTaskPrompt,
  hashPromptText,
  isKnownStockPromptText,
  legacyDefaultMergePromptHashes,
  legacyDefaultReReviewPromptHashes,
  legacyDefaultReviewPromptHashes,
  legacyDefaultTaskPromptHashes,
  loadPromptTemplates,
  mergerPrompt,
  reReviewPrompt,
  remediationPrompt,
  reviewPrompt,
  renderWorkerPrompt,
  stockMergePromptHashes,
  stockReReviewPromptHashes,
  stockReviewPromptHashes,
  stockTaskPromptHashes,
  validatePromptTemplates,
} from "../src/prompts.js";
import type { WorkItem } from "../src/runner-types.js";

// LFI inlines skill bodies itself, so every prompt that names a skill reads it
// from disk. The tests own a skill root instead of the installed one, which a
// machine running the suite need not have.
const skillRoot = mkdtempSync(join(tmpdir(), "lfi-prompt-skills-"));
const skillBodies: Readonly<Record<string, string>> = {
  tdd: "TDD SKILL BODY.",
  "code-review": "CODE REVIEW SKILL BODY.",
  "resolving-merge-conflicts": "MERGE SKILL BODY.",
  implement: "IMPLEMENT SKILL BODY.",
};
for (const [name, body] of Object.entries(skillBodies)) {
  mkdirSync(join(skillRoot, name), { recursive: true });
  writeFileSync(join(skillRoot, name, "SKILL.md"), `---\nname: ${name}\n---\n\n${body}\n`);
}

// Prompt-template validation now checks skill names, so the tests that only
// care about other rules declare the skills the built-in templates name.
const builtInSkills: ReadonlySet<string> = new Set(Object.keys(skillBodies));

const task: WorkItem = {
  id: "LFI-3",
  number: 3,
  title: "Bound autonomous review convergence",
  sourcePath: ".scratch/review/issues/[READY] LFI-3 — convergence.md",
  body: "Implement the review-convergence contract.",
};

test("English worker prompt contains implementation, safety, and completion constraints", () => {
  const prompt = renderWorkerPrompt(
    "Start {{TASK_ID}}.",
    task,
    "codex",
    "en",
  );

  assert.match(prompt, /Use \$tdd where appropriate/u);
  assert.match(prompt, /focused tests and typechecking/u);
  assert.match(prompt, /Never deploy, use production SSH/u);
  assert.match(prompt, /force-push/u);
  assert.match(prompt, /Do not stage or commit changes yourself/u);
  assert.match(prompt, /actually run the command/u);
  assert.match(prompt, /stderr or exit code/u);
  assert.match(
    prompt,
    /End your final response with this LFI completion block/u,
  );
  assert.match(prompt, /<lfi:completion>/u);
  assert.match(prompt, /<\/lfi:completion>/u);
  assert.match(prompt, /LFI records the final worktree/u);
});

test("Russian worker prompt contains implementation, safety, and completion constraints", () => {
  const prompt = renderWorkerPrompt(
    "Начни {{TASK_ID}}.",
    task,
    "codex",
    "ru",
  );

  assert.match(prompt, /# Задача/u);
  assert.match(prompt, /# Ограничения LFI/u);
  assert.match(prompt, /Используй \$tdd, где это уместно/u);
  assert.match(prompt, /узкие тесты и typecheck/u);
  assert.match(prompt, /Никогда не выполняй deploy, не используй production SSH/u);
  assert.match(prompt, /force-push/u);
  assert.match(prompt, /Не добавляй изменения в индекс и не создавай commit/u);
  assert.match(prompt, /фактически выполни команду/u);
  assert.match(prompt, /stderr или exit code/u);
  assert.match(
    prompt,
    /Заверши финальный ответ этим блоком завершения LFI/u,
  );
  assert.match(prompt, /<lfi:completion>/u);
  assert.match(prompt, /<\/lfi:completion>/u);
});

test("English and Russian merger prompts require the completion block", () => {
  const english = mergerPrompt({
    context: "Resolve integration.",
    agent: "codex",
    language: "en",
    skillRoot,
  });
  const russian = mergerPrompt({
    context: "Разреши интеграцию.",
    agent: "codex",
    language: "ru",
    skillRoot,
  });

  assert.match(english, /End your final response with this LFI completion block/u);
  assert.match(english, /"status":"completed"/u);
  assert.match(english, /status "incomplete"/u);
  assert.match(russian, /Заверши финальный ответ этим блоком завершения LFI/u);
  assert.match(russian, /"status":"completed"/u);
  assert.match(russian, /статус "incomplete"/u);
  for (const prompt of [english, russian]) {
    assert.match(prompt, /<lfi:completion>/u);
    assert.match(prompt, /<\/lfi:completion>/u);
  }
});

test("Russian worker prompt delegates commit creation to LFI", () => {
  const prompt = renderWorkerPrompt("Начни {{TASK_ID}}.", task, "codex", "ru");

  assert.match(prompt, /Не добавляй изменения в индекс и не создавай commit/u);
  assert.match(prompt, /LFI зафиксирует итоговый worktree/u);
  assert.match(prompt, /фактически выполни команду/u);
  assert.match(prompt, /stderr или exit code/u);
});

test("worker prompts contain no provider-specific review protocol", () => {
  const customizedTemplate = "Custom task template for {{TASK_ID}}. Keep this text.";
  const prompts = [
    renderWorkerPrompt(customizedTemplate, task, "codex", "en"),
    renderWorkerPrompt(customizedTemplate, task, "pi", "en"),
    renderWorkerPrompt("Пользовательский шаблон для {{TASK_ID}}.", task, "codex", "ru"),
    renderWorkerPrompt("Пользовательский шаблон для {{TASK_ID}}.", task, "pi", "ru"),
  ];

  for (const prompt of prompts) {
    assert.doesNotMatch(prompt, /code-review/u);
    assert.doesNotMatch(prompt, /confirmation|подтвержден/u);
    assert.doesNotMatch(prompt, /known blocking finding|известным блокирующим замечанием/u);
    assert.doesNotMatch(prompt, /full-history fork/u);
  }
  assert.match(prompts[0] ?? "", /Custom task template for LFI-3\. Keep this text\./u);
});

test("built-in templates name skills through placeholders", () => {
  const english = defaultTaskPrompt("en");
  const russian = defaultTaskPrompt("ru");

  for (const prompt of [english, russian]) {
    assert.match(prompt, /\{\{SKILL:tdd\}\}/u);
    assert.doesNotMatch(prompt, /\$tdd/u);
  }
  assert.match(english, /do not run repository-wide checks/u);
  assert.match(english, /LFI runs those after review/u);
  assert.doesNotMatch(english, /run the full test suite once at the end/u);
  assert.doesNotMatch(
    english,
    /Run typechecking and focused test files regularly; LFI runs repository-wide validation after review\./u,
  );
  assert.match(russian, /не запускай проверки уровня всего репозитория/u);
  assert.match(russian, /их после ревью выполняет LFI/u);
  assert.doesNotMatch(russian, /полный прогон тестов — один раз в конце/u);
  assert.doesNotMatch(
    russian,
    /Регулярно запускай typecheck и точечные тестовые файлы; полную проверку репозитория после ревью запускает LFI\./u,
  );
});

test("built-in task templates warn that the working directory does not persist between tool calls", () => {
  const english = defaultTaskPrompt("en");
  const russian = defaultTaskPrompt("ru");

  assert.match(english, /working directory does not persist between tool calls/u);
  assert.match(russian, /Рабочая директория не сохраняется между вызовами инструментов/u);
});

test("every built-in template names the skill its phase runs on", () => {
  // LFI substitutes the skill body itself, so a placeholder is honoured
  // wherever it sits rather than only at the start of a prompt (pi's rule for
  // `/skill:<name>`). What still has to hold is that each phase template asks
  // for its skill at all: nothing else puts the skill into the model's context.
  const templatesBySkill: ReadonlyArray<readonly [string, readonly string[]]> = [
    ["tdd", [defaultTaskPrompt("en"), defaultTaskPrompt("ru")]],
    ["code-review", [defaultReviewPrompt("en"), defaultReviewPrompt("ru")]],
    [
      "resolving-merge-conflicts",
      [defaultMergePrompt("en"), defaultMergePrompt("ru")],
    ],
  ];

  for (const [skill, templates] of templatesBySkill) {
    for (const template of templates) {
      assert.ok(
        template.includes(`{{SKILL:${skill}}}`),
        `built-in template does not reference {{SKILL:${skill}}}`,
      );
    }
  }
});

test("legacy prompt hashes are recorded, not their full text", () => {
  // Prompts.ts only stores hashes for superseded stock templates now (LFI-*:
  // storing every past wording verbatim made the file grow unboundedly).
  // These sets still need to carry every past version's fingerprint, and
  // stay distinct from the current defaults' fingerprints.
  assert.ok(legacyDefaultTaskPromptHashes.size >= 8);
  assert.ok(legacyDefaultReviewPromptHashes.size >= 2);
  assert.ok(legacyDefaultReReviewPromptHashes.size >= 2);
  assert.ok(legacyDefaultMergePromptHashes.size >= 2);

  const currentTaskHashes = new Set([
    hashPromptText(defaultTaskPrompt("en")),
    hashPromptText(defaultTaskPrompt("ru")),
  ]);
  for (const hash of legacyDefaultTaskPromptHashes) {
    assert.ok(!currentTaskHashes.has(hash), "legacy task hash collides with a current default");
  }
});

test("hashPromptText recognises current defaults and recorded legacy versions as stock, and rejects user text", () => {
  assert.ok(isKnownStockPromptText(stockTaskPromptHashes, defaultTaskPrompt("en")));
  assert.ok(isKnownStockPromptText(stockTaskPromptHashes, defaultTaskPrompt("ru")));
  assert.ok(isKnownStockPromptText(stockReviewPromptHashes, defaultReviewPrompt("en")));
  assert.ok(isKnownStockPromptText(stockReReviewPromptHashes, defaultReReviewPrompt("en")));
  assert.ok(isKnownStockPromptText(stockMergePromptHashes, defaultMergePrompt("en")));

  // A superseded stock task prompt, quoted verbatim as a fixture (not read
  // back out of prompts.ts, which no longer stores it) so the test proves
  // the recorded hash actually matches the historical text it stands in for.
  const supersededTaskPrompt =
    "Приступай к реализации: {{TASK_ID}}\n\nИспользуй {{SKILL:implement}}.\n\nВсе необходимые локальные изменения в рамках задачи заранее разрешены. Работай только в текущем worktree. Production deploy и SSH запрещены.\n";
  assert.ok(isKnownStockPromptText(stockTaskPromptHashes, supersededTaskPrompt));

  assert.ok(!isKnownStockPromptText(stockTaskPromptHashes, "My own custom task template.\n"));
});

test("hashing normalizes CRLF so a Windows-saved stock file is still recognised", () => {
  const supersededTaskPrompt =
    "Приступай к реализации: {{TASK_ID}}\n\nИспользуй {{SKILL:implement}}.\n\nВсе необходимые локальные изменения в рамках задачи заранее разрешены. Работай только в текущем worktree. Production deploy и SSH запрещены.\n";
  const crlfVariant = supersededTaskPrompt.replace(/\n/gu, "\r\n");

  assert.equal(hashPromptText(crlfVariant), hashPromptText(supersededTaskPrompt));
  assert.ok(isKnownStockPromptText(stockTaskPromptHashes, crlfVariant));

  const crlfDefault = defaultTaskPrompt("en").replace(/\n/gu, "\r\n");
  assert.ok(isKnownStockPromptText(stockTaskPromptHashes, crlfDefault));
});

test("review prompt identifies the diff and external findings channel per provider", () => {
  const findingsPath = "/var/tmp/lfi-3-review-findings.json";
  const codex = reviewPrompt({ baseRef: "main", findingsPath, agent: "codex", language: "en", skillRoot });
  const pi = reviewPrompt({ baseRef: "main", findingsPath, agent: "pi", language: "en", skillRoot });
  const russian = reviewPrompt({ baseRef: "main", findingsPath, agent: "codex", language: "ru", skillRoot });

  assert.match(codex, /^<skill name="code-review" location="/u);
  assert.match(codex, /CODE REVIEW SKILL BODY\./u);
  assert.doesNotMatch(codex, /\{\{SKILL:/u);
  assert.match(codex, /Base ref: main/u);
  assert.match(codex, /Findings file: \/var\/tmp\/lfi-3-review-findings\.json/u);
  assert.match(codex, /JSON array/u);
  assert.match(codex, /"standards" or "spec"/u);
  assert.match(codex, /"blocking" or "advisory"/u);
  assert.match(codex, /"failureScenario"/u);
  assert.match(codex, /blocking finding must provide a non-empty "failureScenario"/u);
  assert.match(codex, /concrete input or state and the incorrect behavior/u);
  assert.match(codex, /<lfi:completion>/u);
  // The inlined body does not depend on which CLI runs the stage.
  assert.equal(pi, codex);
  assert.match(russian, /^<skill name="code-review" location="/u);
  assert.match(russian, /CODE REVIEW SKILL BODY\./u);
  assert.match(russian, /единственный канал замечаний/u);
  assert.match(russian, /"failureScenario"/u);
  assert.match(russian, /блокирующего замечания обязательно непустое поле "failureScenario"/u);
  assert.match(russian, /конкретным входом или состоянием и неверным поведением/u);
  assert.match(russian, /Заверши финальный ответ этим блоком завершения LFI/u);
});

test("an uninstalled skill in a template stops prompt rendering in both languages", () => {
  assert.throws(
    () => reviewPrompt({
      baseRef: "main",
      findingsPath: "/var/tmp/review.json",
      agent: "codex",
      language: "en",
      template: "Use {{SKILL:absent}}.",
      skillRoot,
    }),
    /unknown skill \{\{SKILL:absent\}\}/u,
  );
  assert.throws(
    () => reviewPrompt({
      baseRef: "main",
      findingsPath: "/var/tmp/review.json",
      agent: "codex",
      language: "ru",
      template: "Используй {{SKILL:absent}}.",
      skillRoot,
    }),
    /неизвестный skill \{\{SKILL:absent\}\}/u,
  );
  assert.throws(
    () => renderWorkerPrompt("Do {{TASK_ID}} with {{SKILL:absent}}.", task, "codex", "en", skillRoot),
    /unknown skill \{\{SKILL:absent\}\}/u,
  );
});

test("skill bodies are inlined wherever the placeholder sits, more than once", () => {
  const prompt = renderWorkerPrompt(
    "Lead in. {{SKILL:tdd}} then {{TASK_ID}} with {{SKILL:implement}} and {{SKILL:tdd}} again.",
    task,
    "codex",
    "en",
    skillRoot,
  );

  assert.match(prompt, /^Lead in\. <skill name="tdd" location="/u);
  assert.equal(prompt.match(/<skill name="tdd"/gu)?.length, 2);
  assert.match(prompt, /IMPLEMENT SKILL BODY\./u);
  assert.match(prompt, /References are relative to /u);
  assert.doesNotMatch(prompt, /\{\{SKILL:/u);
});

test("review prompt requires an absolute findings path", () => {
  assert.throws(
    () => reviewPrompt({ baseRef: "main", findingsPath: "findings.json", agent: "codex", language: "en" }),
    /absolute/u,
  );
});

test("remediation and verification prompts preserve bounded findings context", () => {
  const findings = '[{ "axis": "spec", "severity": "blocking", "description": "Missing behavior." }]';
  assert.match(remediationPrompt({ findings, language: "en" }), new RegExp(findings.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  const prompt = reReviewPrompt({
    baseRef: "main",
    verdictsPath: "/var/tmp/re-review.json",
    originalFindings: findings,
    agent: "codex",
    language: "en",
  });
  assert.match(prompt, /resolved each original blocking finding/u);
  assert.match(prompt, /Do not search for new problems/u);
  assert.match(prompt, new RegExp(findings.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
});

test("verification prompt appends a localized verdict contract to the existing re-review template", () => {
  const findings = '[{"axis":"spec","severity":"blocking","description":"Exact original.","failureScenario":"Input fails."}]';
  const english = reReviewPrompt({
    baseRef: "main",
    verdictsPath: "/var/tmp/verdicts.json",
    originalFindings: findings,
    agent: "codex",
    language: "en",
    template: "CUSTOM RE-REVIEW WITHOUT FINDINGS PLACEHOLDER",
  });
  const russian = reReviewPrompt({
    baseRef: "main",
    verdictsPath: "/var/tmp/verdicts-ru.json",
    originalFindings: findings,
    agent: "codex",
    language: "ru",
    template: "СВОЯ ПРОВЕРКА БЕЗ PLACEHOLDER",
  });

  assert.match(english, /CUSTOM RE-REVIEW WITHOUT FINDINGS PLACEHOLDER/u);
  assert.match(english, /Original findings \(verbatim\):\n.*Exact original/u);
  assert.match(english, /Verdicts file: \/var\/tmp\/verdicts\.json/u);
  assert.match(english, /"verdict" \("resolved" or "unresolved"\).*"rationale"/u);
  assert.match(english, /non-blocking observations.*run log.*do not affect verdicts or acceptance/u);
  assert.match(english, /Do not modify the worktree or create a commit/u);
  assert.match(russian, /СВОЯ ПРОВЕРКА БЕЗ PLACEHOLDER/u);
  assert.match(russian, /Исходные замечания \(дословно\):\n.*Exact original/u);
  assert.match(russian, /Verdicts file: \/var\/tmp\/verdicts-ru\.json/u);
  assert.match(russian, /"verdict" \("resolved" или "unresolved"\).*"rationale"/u);
  assert.match(russian, /Неблокирующие наблюдения.*журнал запуска.*не влияют на вердикты или приёмку/u);
  assert.match(russian, /Не изменяй worktree и не создавай commit/u);
});

test("direct installed skill references are refused with their placeholder", () => {
  assert.throws(
    () => assertNoDirectInstalledSkillReference("Use $implement.", new Set(["implement"])),
    /Use \{\{SKILL:implement\}\} instead/u,
  );
  assert.throws(
    () => assertNoDirectInstalledSkillReference("Используй $implement.", new Set(["implement"]), "ru"),
    /\{\{SKILL:implement\}\}/u,
  );
});

test("direct references that are not installed skills are allowed", () => {
  assert.doesNotThrow(() =>
    assertNoDirectInstalledSkillReference("The shell expands $HOME.", new Set(["implement"])),
  );
});

test("phase template validation rejects an uninstalled skill before the run starts", async () => {
  const lfiRoot = await mkdtemp(join(tmpdir(), "lfi-uninstalled-skill-"));
  await mkdir(join(lfiRoot, "prompts"));
  await writeFile(join(lfiRoot, "prompts", "task.md"), "Do {{TASK_ID}} with {{SKILL:absent}}.\n");

  await assert.rejects(
    async () =>
      validatePromptTemplates(await loadPromptTemplates(lfiRoot, "en"), builtInSkills),
    /\.lfi\/prompts\/task\.md.*\{\{SKILL:absent\}\}.*lfi init/su,
  );
  await assert.rejects(
    async () =>
      validatePromptTemplates(await loadPromptTemplates(lfiRoot, "ru"), builtInSkills, "ru"),
    /\.lfi\/prompts\/task\.md.*\{\{SKILL:absent\}\}.*lfi init/su,
  );
});

test("phase template validation rejects a built-in template's skill when nothing is installed", async () => {
  const lfiRoot = await mkdtemp(join(tmpdir(), "lfi-no-skills-installed-"));

  await assert.rejects(
    async () => validatePromptTemplates(await loadPromptTemplates(lfiRoot, "en"), new Set()),
    /\{\{SKILL:tdd\}\}.*lfi init/su,
  );
});

test("phase template validation rejects unknown scoped placeholders before rendering", async () => {
  const lfiRoot = await mkdtemp(join(tmpdir(), "lfi-invalid-placeholder-"));
  await mkdir(join(lfiRoot, "prompts"));
  await writeFile(join(lfiRoot, "prompts", "review.md"), "Review {{ISSUE_NUMBER}}.\n");

  await assert.rejects(
    async () => validatePromptTemplates(await loadPromptTemplates(lfiRoot, "en"), builtInSkills),
    /\.lfi\/prompts\/review\.md.*\{\{ISSUE_NUMBER\}\}/u,
  );
});


test("phase template validation rejects empty placeholders", async () => {
  const lfiRoot = await mkdtemp(join(tmpdir(), "lfi-empty-placeholder-"));
  await mkdir(join(lfiRoot, "prompts"));
  await writeFile(join(lfiRoot, "prompts", "review.md"), "Review {{}}.\n");

  await assert.rejects(
    async () => validatePromptTemplates(await loadPromptTemplates(lfiRoot, "en"), builtInSkills),
    /\.lfi\/prompts\/review\.md.*\{\{\}\}/u,
  );
});

test("phase template validation rejects empty custom and legacy files", async () => {
  const customRoot = await mkdtemp(join(tmpdir(), "lfi-empty-custom-prompt-"));
  await mkdir(join(customRoot, "prompts"));
  await writeFile(join(customRoot, "prompts", "merge.md"), " \n\t");
  const legacyRoot = await mkdtemp(join(tmpdir(), "lfi-empty-legacy-prompt-"));
  await writeFile(join(legacyRoot, "task-prompt.md"), "\n \t");

  await assert.rejects(
    async () => validatePromptTemplates(await loadPromptTemplates(customRoot, "en"), builtInSkills),
    /\.lfi\/prompts\/merge\.md.*empty/u,
  );
  await assert.rejects(
    async () => validatePromptTemplates(await loadPromptTemplates(legacyRoot, "en"), builtInSkills),
    /\.lfi\/task-prompt\.md.*empty/u,
  );
});

test("phase template validation rejects installed skill references in every phase", async () => {
  const lfiRoot = await mkdtemp(join(tmpdir(), "lfi-direct-skill-phase-"));
  await mkdir(join(lfiRoot, "prompts"));
  await writeFile(join(lfiRoot, "prompts", "re-review.md"), "Use $implement.\n");

  await assert.rejects(
    async () => validatePromptTemplates(await loadPromptTemplates(lfiRoot, "en"), builtInSkills),
    /Use \{\{SKILL:implement\}\} instead/u,
  );
});

test("valid phase templates pass validation", async () => {
  const lfiRoot = await mkdtemp(join(tmpdir(), "lfi-valid-phase-prompts-"));
  await mkdir(join(lfiRoot, "prompts"));
  await writeFile(join(lfiRoot, "prompts", "task.md"), "Do {{TASK_ID}} with {{SKILL:implement}}.\n");
  await writeFile(join(lfiRoot, "prompts", "review.md"), "Check {{BASE_REF}} at {{FINDINGS_FILE}}.\n");
  await writeFile(join(lfiRoot, "prompts", "remediation.md"), "Fix {{FINDINGS}}.\n");
  await writeFile(join(lfiRoot, "prompts", "re-review.md"), "Recheck {{BASE_REF}} {{FINDINGS_FILE}} {{FINDINGS}}.\n");
  await writeFile(join(lfiRoot, "prompts", "merge.md"), "Merge {{INTEGRATION_CONTEXT}} {{ALLOWED_PATHS}}.\n");

  await assert.doesNotReject(
    async () => validatePromptTemplates(await loadPromptTemplates(lfiRoot, "en"), new Set(["implement"])),
  );
});

test("phase templates resolve custom files, legacy task fallback, and built-in defaults", async () => {
  const lfiRoot = await mkdtemp(join(tmpdir(), "lfi-prompts-"));
  await mkdir(join(lfiRoot, "prompts"));
  await writeFile(join(lfiRoot, "task-prompt.md"), "Legacy task {{TASK_ID}}.\n");
  await writeFile(join(lfiRoot, "prompts", "review.md"), "Custom review {{BASE_REF}}.\n");

  const templates = await loadPromptTemplates(lfiRoot, "en");

  assert.equal(templates.task.content, "Legacy task {{TASK_ID}}.\n");
  assert.equal(templates.task.source.kind, "legacy");
  assert.equal(templates.review.content, "Custom review {{BASE_REF}}.\n");
  assert.deepEqual(templates.review.source, {
    kind: "custom",
    path: join(".lfi", "prompts", "review.md"),
  });
  assert.equal(templates.remediation.source.kind, "built-in");
  assert.equal(templates["re-review"].source.kind, "built-in");
  assert.equal(templates.merge.source.kind, "built-in");
});

test("a phase file takes precedence over the legacy task template", async () => {
  const lfiRoot = await mkdtemp(join(tmpdir(), "lfi-task-prompt-"));
  await mkdir(join(lfiRoot, "prompts"));
  await writeFile(join(lfiRoot, "task-prompt.md"), "Legacy task.\n");
  await writeFile(join(lfiRoot, "prompts", "task.md"), "Custom task.\n");

  const templates = await loadPromptTemplates(lfiRoot, "en");

  assert.equal(templates.task.content, "Custom task.\n");
  assert.equal(templates.task.source.kind, "custom");
});

test("a missing prompts directory resolves every phase to stock behavior", async () => {
  const lfiRoot = await mkdtemp(join(tmpdir(), "lfi-stock-prompts-"));

  const templates = await loadPromptTemplates(lfiRoot, "ru");

  assert.equal(templates.task.content, defaultTaskPrompt("ru"));
  for (const phase of ["task", "review", "remediation", "re-review", "merge"] as const) {
    assert.equal(templates[phase].source.kind, "built-in");
  }
});

test("built-in editable substance excludes runner-owned protocols", () => {
  const editable = [
    defaultReviewPrompt("en"),
    defaultRemediationPrompt("en"),
    defaultReReviewPrompt("en"),
    defaultMergePrompt("en"),
  ];

  for (const template of editable) {
    assert.doesNotMatch(template, /<lfi:completion>/u);
    assert.doesNotMatch(template, /Do not (?:stage|modify the worktree)/u);
  }
  assert.doesNotMatch(defaultReviewPrompt("en"), /Findings file:/u);
  assert.doesNotMatch(defaultReviewPrompt("en"), /only findings channel/u);
  assert.doesNotMatch(defaultReReviewPrompt("en"), /Findings file:/u);
});

test("custom phase substance receives scoped placeholders while runner protocols remain appended", () => {
  const findings = '[{"axis":"spec","severity":"blocking","description":"Fix this."}]';
  const review = reviewPrompt({
    baseRef: "main",
    findingsPath: "/var/tmp/review.json",
    agent: "pi",
    language: "en",
    template: "Review {{BASE_REF}} at {{FINDINGS_FILE}} with {{SKILL:code-review}}.",
    skillRoot,
  });
  const taskPrompt = renderWorkerPrompt(
    "Do {{TASK_ID}} / {{ISSUE_NUMBER}} / {{ISSUE_TITLE}} / {{ISSUE_URL}} with {{SKILL:implement}}.",
    task,
    "pi",
    "en",
    skillRoot,
  );
  const remediation = remediationPrompt({
    findings,
    language: "en",
    agent: "pi",
    template: "Repair verbatim: {{FINDINGS}} using {{SKILL:implement}}.",
    skillRoot,
  });
  const reReview = reReviewPrompt({
    baseRef: "origin/main",
    verdictsPath: "/var/tmp/re-review.json",
    originalFindings: findings,
    agent: "pi",
    language: "en",
    template: "Recheck {{BASE_REF}} at {{FINDINGS_FILE}}: {{FINDINGS}} {{SKILL:code-review}}.",
    skillRoot,
  });
  const merge = mergerPrompt({
    context: "Resolve conflict A.",
    agent: "pi",
    language: "en",
    allowedPaths: ["one.ts", "two.ts"],
    template:
      "Integrate {{INTEGRATION_CONTEXT}}\n{{ALLOWED_PATHS}}\n{{SKILL:resolving-merge-conflicts}}",
    skillRoot,
  });

  assert.match(taskPrompt, /Do LFI-3 \/ 3 \/ Bound autonomous review convergence/u);
  assert.match(taskPrompt, /IMPLEMENT SKILL BODY\./u);
  assert.match(review, /Review main at \/var\/tmp\/review\.json with <skill name="code-review"/u);
  assert.match(review, /CODE REVIEW SKILL BODY\./u);
  assert.match(review, /JSON array/u);
  assert.match(review, /findings file is the only findings channel/u);
  assert.match(review, /Do not modify the worktree or create a commit/u);
  assert.match(remediation, /Repair verbatim: \[\{"axis"/u);
  assert.match(remediation, /IMPLEMENT SKILL BODY\./u);
  assert.match(remediation, /Do not stage or commit/u);
  assert.match(reReview, /Recheck origin\/main at \/var\/tmp\/re-review\.json/u);
  assert.match(reReview, /Fix this/u);
  assert.match(reReview, /JSON array/u);
  assert.match(merge, /Integrate Resolve conflict A\./u);
  assert.match(merge, /- one\.ts\n- two\.ts/u);
  assert.match(merge, /MERGE SKILL BODY\./u);
  assert.match(merge, /Do not stage or commit/u);
  for (const prompt of [review, remediation, reReview, merge]) {
    assert.match(prompt, /<lfi:completion>/u);
    assert.match(prompt, /<\/lfi:completion>/u);
  }
});

test("worker prompt names the writable worktree and the read-only main checkout when the workspace is known", () => {
  const workspace = {
    worktreePath: "/repo/.lfi/worktrees/lfi-3",
    repoRoot: "/repo",
  };
  const en = renderWorkerPrompt("Start {{TASK_ID}}.", task, "codex", "en", undefined, workspace);
  assert.match(en, /worktree `\/repo\/\.lfi\/worktrees\/lfi-3`; it is the only writable location/u);
  assert.match(en, /main checkout `\/repo` is read-only/u);
  assert.match(en, /EROFS error means the path is outside the worktree/u);

  const ru = renderWorkerPrompt("Начни {{TASK_ID}}.", task, "codex", "ru", undefined, workspace);
  assert.match(ru, /worktree `\/repo\/\.lfi\/worktrees\/lfi-3`; это единственное место, куда разрешена запись/u);
  assert.match(ru, /checkout `\/repo` доступен только для чтения/u);

  const without = renderWorkerPrompt("Start {{TASK_ID}}.", task, "codex", "en");
  assert.doesNotMatch(without, /only writable location/u);
});
