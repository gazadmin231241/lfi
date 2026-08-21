import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { SKILL_PATHS } from "../src/skills.js";

export const fakeIsolationExecutable = (callsPath: string): string => `#!/bin/sh
printf '%s|%s\n' "$PWD" "$*" >> "${callsPath}"
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done
[ "$#" -gt 0 ] && shift
exec "$@"
`;

/**
 * Point the skill root at a throwaway tree holding every skill the built-in
 * prompt templates name. Prompt rendering inlines skill bodies from disk, so
 * without this a test that renders a stock template would depend on what the
 * developer happens to have installed under `~/.agents/skills`.
 */
export const useFixtureSkillRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "lfi-test-skills-"));
  for (const path of SKILL_PATHS) {
    const name = basename(path);
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(
      join(root, name, "SKILL.md"),
      `---\nname: ${name}\n---\n\nFixture body for ${name}.\n`,
    );
  }
  process.env.LFI_SKILL_ROOT = root;
  return root;
};
