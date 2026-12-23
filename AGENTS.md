# LFI agent instructions

LFI is a zero-runtime-dependency TypeScript CLI that orchestrates coding agents
over local Markdown tasks and Git worktrees, alongside its Orca task-board
plugin in `orca-plugin/`.

- Keep user-facing behavior available in English and Russian.
- Keep process execution behind `src/process.ts`.
- Test domain behavior at exported seams with `node:test`.
- Preserve strict TypeScript settings and avoid unsafe casts.
- Never log credentials, process environments, or GitHub tokens.
- Run `pnpm check` before committing.
- Do not publish packages or mutate a user's remote repository from tests.

## Orca plugin (`orca-plugin/`)

- **Editing `orca-plugin/`:** read `orca-plugin/README.md` and
  `orca-plugin/CONTEXT.md`; validate with
  `pnpm exec tsc --noEmit -p orca-plugin/tsconfig.json` and
  `orca plugin validate/check/test orca-plugin --json` (`pnpm check` covers
  only the CLI), then run `orca plugin update local.lfi-tasks --json` to
  refresh the installed plugin.
- **Changing the `.scratch/` tracker layout, marker/status conventions, or
  `lfi run` CLI surface:** inspect `orca-plugin/` for compatibility — it scans
  and mutates `.scratch/` directly and launches `lfi run`.

<!-- lfi:agent-tracker:begin -->
## Навыки агентов

### Трекер задач

Задачи и спецификации используют LFI Local Markdown. См. `docs/agents/issue-tracker.md`.
<!-- lfi:agent-tracker:end -->
