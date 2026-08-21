import assert from "node:assert/strict";
import test from "node:test";

import {
  reReviewPrompt,
  remediationPrompt,
  reviewPrompt,
} from "../src/prompts.js";

// The review, remediation, and re-review renderers take a parameter object:
// with a task context added, the positional forms had six and seven
// interchangeable string arguments, which is trivial to transpose silently.

const taskContext = {
  taskId: "LFI-90",
  issueUrl: "docs/agents/LFI-90.md",
  taskSummary: "Added the widget.",
};

const findings = '[{"axis":"spec","severity":"blocking","description":"Fix this."}]';

test("every phase renderer takes its inputs by name", () => {
  const review = reviewPrompt({
    baseRef: "main",
    findingsPath: "/var/tmp/lfi-90-review.json",
    agent: "codex",
    language: "en",
    taskContext,
  });
  const remediation = remediationPrompt({
    findings,
    agent: "codex",
    language: "en",
    taskContext,
  });
  const reReview = reReviewPrompt({
    baseRef: "main",
    verdictsPath: "/var/tmp/lfi-90-verdicts.json",
    originalFindings: findings,
    agent: "codex",
    language: "en",
    taskContext,
  });

  for (const prompt of [review, remediation, reReview]) {
    assert.match(prompt, /Task: LFI-90/u);
    assert.match(prompt, /Task document: docs\/agents\/LFI-90\.md/u);
    assert.match(prompt, /Implementer's summary: Added the widget\./u);
    assert.doesNotMatch(prompt, /\{\{[A-Z_]+\}\}/u);
  }
  assert.match(review, /Base ref: main/u);
  assert.match(review, /Findings file: \/var\/tmp\/lfi-90-review\.json/u);
  assert.match(remediation, /Fix this\./u);
  assert.match(reReview, /Verdicts file: \/var\/tmp\/lfi-90-verdicts\.json/u);
});

test("optional fields keep their defaults when the object omits them", () => {
  const review = reviewPrompt({
    baseRef: "main",
    findingsPath: "/var/tmp/lfi-90-review.json",
    agent: "codex",
  });
  const remediation = remediationPrompt({ findings });
  const reReview = reReviewPrompt({
    baseRef: "main",
    verdictsPath: "/var/tmp/lfi-90-verdicts.json",
    originalFindings: findings,
    agent: "codex",
  });

  for (const prompt of [review, remediation, reReview]) {
    // English is the default language, and an omitted task context renders as
    // empty rather than leaving a placeholder behind.
    assert.doesNotMatch(prompt, /\{\{[A-Z_]+\}\}/u);
  }
  assert.match(review, /Findings file:/u);
  assert.match(remediation, /Do not stage or commit the remediation/u);
  assert.match(reReview, /Original findings \(verbatim\)/u);
});

test("an absolute output path stays required in the object form", () => {
  assert.throws(
    () => reviewPrompt({ baseRef: "main", findingsPath: "findings.json", agent: "codex" }),
    /absolute/u,
  );
  assert.throws(
    () => reReviewPrompt({
      baseRef: "main",
      verdictsPath: "verdicts.json",
      originalFindings: findings,
      agent: "codex",
    }),
    /absolute/u,
  );
});
