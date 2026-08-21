import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  loadPromptTemplates,
  reReviewPrompt,
  remediationPrompt,
  reviewPrompt,
  validatePromptTemplates,
} from "../src/prompts.js";

// B1: the review, remediation, and re-review stages get an optional task
// context (task id, task document path, implementer's summary) so they don't
// have to rediscover the task themselves. These tests cover the new
// placeholders end to end: allowed per phase, substituted when passed,
// harmless when omitted.

const skillRoot = mkdtempSync(join(tmpdir(), "lfi-prompt-task-context-skills-"));
const skillBodies: Readonly<Record<string, string>> = {
  "code-review": "CODE REVIEW SKILL BODY.",
  tdd: "TDD SKILL BODY.",
  "resolving-merge-conflicts": "MERGE SKILL BODY.",
};
for (const [name, body] of Object.entries(skillBodies)) {
  mkdirSync(join(skillRoot, name), { recursive: true });
  writeFileSync(join(skillRoot, name, "SKILL.md"), `---\nname: ${name}\n---\n\n${body}\n`);
}
const builtInSkills: ReadonlySet<string> = new Set(Object.keys(skillBodies));

test("phase template validation still rejects a review-only placeholder in the task phase", async () => {
  const lfiRoot = await mkdtemp(join(tmpdir(), "lfi-cross-phase-placeholder-"));
  await mkdir(join(lfiRoot, "prompts"));
  await writeFile(join(lfiRoot, "prompts", "task.md"), "Do {{TASK_ID}} but also {{FINDINGS}}.\n");

  await assert.rejects(
    async () => validatePromptTemplates(await loadPromptTemplates(lfiRoot, "en"), builtInSkills),
    /\.lfi\/prompts\/task\.md.*\{\{FINDINGS\}\}/u,
  );
});

test("review, remediation, and re-review phases accept the new task-context placeholders", async () => {
  const lfiRoot = await mkdtemp(join(tmpdir(), "lfi-task-context-placeholders-"));
  await mkdir(join(lfiRoot, "prompts"));
  await writeFile(
    join(lfiRoot, "prompts", "review.md"),
    "Review {{BASE_REF}} {{FINDINGS_FILE}} {{TASK_ID}} {{ISSUE_URL}} {{TASK_SUMMARY}}.\n",
  );
  await writeFile(
    join(lfiRoot, "prompts", "remediation.md"),
    "Fix {{FINDINGS}} {{TASK_ID}} {{ISSUE_URL}} {{TASK_SUMMARY}}.\n",
  );
  await writeFile(
    join(lfiRoot, "prompts", "re-review.md"),
    "Recheck {{BASE_REF}} {{FINDINGS_FILE}} {{FINDINGS}} {{TASK_ID}} {{ISSUE_URL}} {{TASK_SUMMARY}}.\n",
  );

  await assert.doesNotReject(
    async () => validatePromptTemplates(await loadPromptTemplates(lfiRoot, "en"), builtInSkills),
  );
});

test("review prompt fills in task-context placeholders when a task context is passed", () => {
  const findingsPath = "/var/tmp/lfi-90-review-findings.json";
  const prompt = reviewPrompt({
    baseRef: "main",
    findingsPath,
    agent: "codex",
    language: "en",
    skillRoot,
    taskContext: {
      taskId: "LFI-90",
      issueUrl: "docs/agents/LFI-90.md",
      taskSummary: "Added the widget.",
    },
  });

  assert.match(prompt, /Task: LFI-90/u);
  assert.match(prompt, /Task document: docs\/agents\/LFI-90\.md/u);
  assert.match(prompt, /Implementer's summary: Added the widget\./u);
});

test("remediation and re-review prompts fill in task-context placeholders when a task context is passed", () => {
  const taskContext = {
    taskId: "LFI-90",
    issueUrl: "docs/agents/LFI-90.md",
    taskSummary: "Added the widget.",
  };
  const remediation = remediationPrompt({
    findings: "[]",
    language: "en",
    agent: "codex",
    taskContext,
  });
  const reReview = reReviewPrompt({
    baseRef: "main",
    verdictsPath: "/var/tmp/lfi-90-re-review.json",
    originalFindings: "[]",
    agent: "codex",
    language: "en",
    taskContext,
  });

  for (const prompt of [remediation, reReview]) {
    assert.match(prompt, /Task: LFI-90/u);
    assert.match(prompt, /Task document: docs\/agents\/LFI-90\.md/u);
    assert.match(prompt, /Implementer's summary: Added the widget\./u);
  }
});

test("review, remediation, and re-review prompts render safely without a task context", () => {
  const findingsPath = "/var/tmp/lfi-no-context-review.json";
  const review = reviewPrompt({
    baseRef: "main",
    findingsPath,
    agent: "codex",
    language: "en",
    skillRoot,
  });
  const remediation = remediationPrompt({ findings: "[]", language: "en", agent: "codex" });
  const reReview = reReviewPrompt({
    baseRef: "main",
    verdictsPath: "/var/tmp/lfi-no-context-re-review.json",
    originalFindings: "[]",
    agent: "codex",
    language: "en",
  });

  for (const prompt of [review, remediation, reReview]) {
    assert.doesNotMatch(prompt, /\{\{[A-Z_]+\}\}/u);
  }
});
