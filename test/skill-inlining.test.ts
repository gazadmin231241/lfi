import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { inlineSkillPlaceholders, renderSkillBlock } from "../src/skills.js";

const skillRootWith = async (
  skills: Readonly<Record<string, string>>,
): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "lfi-skill-blocks-"));
  for (const [name, body] of Object.entries(skills)) {
    await mkdir(join(root, name), { recursive: true });
    await writeFile(join(root, name, "SKILL.md"), body);
  }
  return root;
};

const tddSkill = `---
name: tdd
description: Test-driven development.
---

# TDD

Write the failing test first.
`;

test("a skill block carries the absolute path and the reference base", async () => {
  const root = await skillRootWith({ tdd: tddSkill });

  const block = renderSkillBlock("tdd", root);

  assert.equal(
    block,
    `<skill name="tdd" location="${join(root, "tdd", "SKILL.md")}">
References are relative to ${join(root, "tdd")}.

# TDD

Write the failing test first.
</skill>`,
  );
});

test("a skill block drops the YAML frontmatter", async () => {
  const root = await skillRootWith({ tdd: tddSkill });

  const block = renderSkillBlock("tdd", root);

  assert.doesNotMatch(block, /description: Test-driven development\./u);
  assert.doesNotMatch(block, /^---$/mu);
  assert.match(block, /Write the failing test first\./u);
});

test("a skill file without frontmatter is inlined verbatim", async () => {
  const root = await skillRootWith({ tdd: "# TDD\n\nNo frontmatter here.\n" });

  assert.match(renderSkillBlock("tdd", root), /<skill name="tdd".*>\n.*\n\n# TDD\n\nNo frontmatter here\.\n<\/skill>/su);
});

test("every skill placeholder is inlined wherever it sits in the template", async () => {
  const root = await skillRootWith({
    tdd: tddSkill,
    "code-review": "---\nname: code-review\n---\n\nReview both axes.\n",
  });

  const rendered = inlineSkillPlaceholders(
    "Lead in. {{SKILL:tdd}} then {{SKILL:code-review}} and {{SKILL:tdd}} again.",
    "en",
    root,
  );

  assert.doesNotMatch(rendered, /\{\{SKILL:/u);
  assert.equal(rendered.match(/<skill name="tdd"/gu)?.length, 2);
  assert.equal(rendered.match(/<skill name="code-review"/gu)?.length, 1);
  assert.match(rendered, /^Lead in\. <skill name="tdd"/u);
  assert.match(rendered, /Write the failing test first\./u);
  assert.match(rendered, /Review both axes\./u);
  assert.match(rendered, /<\/skill> again\.$/u);
});

test("an uninstalled skill name fails loudly in both languages", async () => {
  const root = await skillRootWith({ tdd: tddSkill });

  assert.throws(
    () => inlineSkillPlaceholders("Use {{SKILL:nonexistent}}.", "en", root),
    /unknown skill \{\{SKILL:nonexistent\}\}/u,
  );
  assert.throws(
    () => inlineSkillPlaceholders("Используй {{SKILL:nonexistent}}.", "ru", root),
    /неизвестный skill \{\{SKILL:nonexistent\}\}/u,
  );
  assert.throws(
    () => renderSkillBlock("nonexistent", root),
    new RegExp(join(root, "nonexistent", "SKILL.md").replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"),
  );
});

test("a template without placeholders is returned unchanged", async () => {
  const root = await skillRootWith({ tdd: tddSkill });

  assert.equal(
    inlineSkillPlaceholders("Plain text with $tdd and {{TASK_ID}}.", "en", root),
    "Plain text with $tdd and {{TASK_ID}}.",
  );
});
