# LFI — Let’s Fucking Implement

[Русский](README.ru.md)

LFI turns local Markdown tasks into reviewed, validated commits using pluggable
coding agents and isolated Git worktrees. Tasks never leave the local tracker;
GitHub hosts the repository and receives validated code.

> LFI pushes validated changes directly to the default branch. Start with
> `lfi run --dry-run`.

## Requirements

- Node.js 22+
- Git
- [GitHub CLI](https://cli.github.com/) authenticated with `gh auth login`
- at least one configured agent: [Codex CLI](https://developers.openai.com/codex/cli/)
  authenticated with `codex login`, Pi authenticated for its configured
  provider, or [Antigravity CLI](#google-antigravity-agy) signed in to Google
- pnpm for building/linking LFI from source

## Install from source

```bash
git clone https://github.com/gazadmin231241/lfi.git
cd lfi
pnpm install
pnpm build
npm link
```

`npm link` is used because it works with the active Node installation. If your
pnpm global bin directory is configured, `pnpm link --global` is equivalent.

Then, in a target repository:

```bash
lfi skills install
lfi init
lfi doctor
lfi run --dry-run
lfi run
```

`lfi skills install` installs a pinned minimal bundle from
[`mattpocock/skills`](https://github.com/mattpocock/skills). Open Codex in the
target repository and use `to-spec`/`to-tickets`; local initialization writes
the project's tracker contract automatically. Skills are installed exactly as
published upstream, so they behave the same in LFI and non-LFI repositories.

## Task storage

`lfi init` creates the Local Markdown tracker:

```text
.scratch/
  local-first-workflow/
    [SPEC] LFI-1 — local-first-workflow.md
    issues/
      [READY] LFI-2 — implement-parser.md
      [DONE] LFI-3 — publish-release.md
  [DONE 5-7] release-automation/
    [SPEC] LFI-5 — release-automation.md
    issues/
      [DONE] LFI-6 — tag-the-release.md
      [DONE] LFI-7 — publish-the-notes.md
  [READY] LFI-4 — one-off-maintenance.md
```

Each specification has its own directory: its specification document is at the
root and its tasks are in `issues/`. Tasks without a specification sit directly
at `.scratch/`. LFI preserves the directory slug chosen when the specification
is created, including when the specification document is renamed. The
directory's completion mark is LFI's own: once a feature has tasks and every
document in its `issues/`, manual checks included, is done or cancelled, the
directory reads
`[DONE <first>-<last>] <slug>`, spanning the identifiers it holds, and the mark
comes off again as soon as open work returns. When `TRACKER_ARCHIVE_DAYS` is
set, LFI moves closed standalone documents and completed feature directories
untouched for that many days into `.scratch/archive/`, keeping their names;
never create documents there or look there for current work. These files are versioned; `.lfi/logs`, `.lfi/state`, and
`.lfi/worktrees` remain local. Documents use plain Markdown marker lines and one
shared `LFI-N` ID sequence. Status is derived only from the filename;
in-progress and blocked display states are derived from run state and blockers.

Each local task ends with clickable `Specification` and `Blocked by` sections.
LFI updates their exact relative file links whenever a status rename occurs.

Task status output uses `[READY]`, `[RUNNING]`, `[BLOCKED]`, and `[DONE]`.
Only documents declaring `Type: task` are executable; `spec`, `research`,
`prototype`, `grilling`, and `check` (a manual check sheet) are not. `Blocked by:` declares local dependencies,
and `Tier:` accepts `light`, `standard`, or `deep`. A missing tier runs as
`standard` with a warning; a missing `Type:` is malformed.

## Commands

```text
lfi init
lfi doctor
lfi run [LFI-ID|N|N-M...]
lfi run SPEC-ID   # every task of that specification
lfi run 616 then 607 610   # finish 616 before starting 607 and 610
lfi run --dry-run
lfi plan [LFI-ID|N|N-M...] [--yes]   # an agent proposes the stages
lfi status [--all|--ready|--blocked|--completed]
lfi logs
lfi logs LFI-ID
lfi logs prune
lfi logs prune --all
lfi skills install
lfi skills list
lfi skills doctor
lfi skills update
lfi dsh install|status
lfi config language en|ru
```

`then` splits a selection into stages: a stage starts only once every selected
task of the stages before it is done, while tasks within a stage run in
parallel as usual. A task keeps the earliest stage that names it, directly or
through its specification.

`lfi plan` asks an agent in which order to run the selected work — or all open
work when nothing is named — and prints the stages, one sentence per unit on
why it sits there, and the `lfi run … then …` command that carries them out. A
unit is a whole specification, a task without one, or a task named on its own.
Closed units are skipped; a single unit needs no agent. The agent runs at the
`deep` tier inside LFI's isolation boundary, on a throwaway checkout of `HEAD`,
and decides from the meaning of the specifications: what one introduces that
another relies on, and what two of them both change. Its answer must name every
unit once and keep every `Blocked by:` in order; an invalid answer gets one
revision, and a second one — like a provider failure — ends with code 1 and no
fallback plan. `y` at the prompt, or `--yes`, starts that run in the same
process; anything else, or a non-interactive terminal, only prints it. The plan
never changes the tracker and takes no run lock. `lfi logs plan` shows the
agent session and the plan.

## Configuration

When run interactively in a TTY, `lfi init` asks for log retention and then
opens an arrow-key model binding screen. In a new project, the screen is
pre-filled with the recommended Luna/Terra/Sol mapping:

```text
  DEFAULT   codex:gpt-5.6-terra:medium
  light     (inherits DEFAULT) codex:gpt-5.6-terra:medium
  standard  codex:gpt-5.6-terra:medium
  deep      codex:gpt-5.6-sol:high
  merger    (inherits standard) codex:gpt-5.6-terra:medium
  reviewer  (inherits standard) codex:gpt-5.6-terra:medium
```

All six bindings can be edited directly:
- `DEFAULT` is the root fallback for worker tiers.
- `light`, `standard`, and `deep` map task execution tiers. When empty, a tier
  inherits `DEFAULT`.
- `merger` configures the integration agent. When empty, it inherits `standard`
  (and through it, `DEFAULT`).
- `reviewer` configures the review and verification agent. When empty, it
  inherits `standard` (and through it, `DEFAULT`).

The screen displays the resolved model string for every binding so inherited
values are always visible. Selecting a binding walks through:
1. **Choose an agent** from `codex`, `pi`, `claude`, `dsh`, and `agy`. The first option is
   `— inherit —`, which clears the binding back to its inherited fallback.
2. **Preset** (only for `dsh`): `standard`, `minimal`, `code`, `cordis`, or `custom preset…`.
3. **Route** (only for `dsh`): `deepseek-official`, `opencode-go`, or `custom…`.
4. **Choose a model** from the installed Codex catalog, the live catalog for
   `pi`, `agy`, or `dsh:opencode-go`, or a curated list. LFI uses its curated Codex
   list if the installed CLI cannot supply a catalog. Use `custom model…` to
   enter a model manually.
5. **Reasoning effort:** only levels supported by the selected agent are offered.

Pressing `Esc` in a sub-menu cancels the selection and returns to the main list;
`Esc` on the main screen exits without saving changes.

Rerunning `lfi init` on an existing project opens the same model binding screen
pre-populated with current values from `.lfi/config.env`, providing the standard
way to change model bindings later. The screen writes directly to
`.lfi/config.env` without replacing manual editing: the configuration file format
is unchanged, and both methods lead to the same file.

Non-interactive initialization bypasses the screen:
- Passing `--model <value>` sets `DEFAULT_MODEL` and skips the screen.
- Passing `--yes` uses defaults (or existing configuration) without prompts.
- When run without a TTY, the screen is not shown.

Other settings remain editable in `.lfi/config.env`, or interactively via
`lfi init --advanced` (which prompts for non-model settings such as branch,
validation and worktree commands, concurrency, stage count, timeout, and
isolation provider):

- parallel workers and stage count
- default branch
- validation and worktree setup commands
- whether the review phase runs and the maximum remediation rounds
- inactivity timeout
- isolation provider (`local` by default — bubblewrap on Linux, Seatbelt on
  macOS — or explicit `none` for a disposable environment)

### Prompt templates

`lfi init` creates `.lfi/prompts/` with one plain Markdown template per fixed
phase:

| File | Phase placeholders |
| --- | --- |
| `task.md` | `{{TASK_ID}}`, `{{ISSUE_URL}}`, `{{ISSUE_NUMBER}}`, `{{ISSUE_TITLE}}` |
| `review.md` | `{{BASE_REF}}`, `{{FINDINGS_FILE}}` |
| `remediation.md` | `{{FINDINGS}}` |
| `re-review.md` | `{{BASE_REF}}`, `{{FINDINGS_FILE}}`, `{{FINDINGS}}` |
| `merge.md` | `{{INTEGRATION_CONTEXT}}`, `{{ALLOWED_PATHS}}` |

`{{SKILL:name}}` is also valid in every template. It is expanded to the
provider-specific skill syntax at runtime, so templates remain portable
between Codex and Pi. Other placeholders are invalid for that phase.

For each phase, LFI resolves templates in this order:

1. `.lfi/prompts/<phase>.md`;
2. for the task phase only, the legacy `.lfi/task-prompt.md`;
3. the built-in default for the configured language.

Removing a phase file restores the built-in behaviour. Initialization never
overwrites an existing template (and preserves the legacy task prompt), so
local edits survive repeated `lfi init` runs.

Run logs name the resolved source for every phase that runs: the custom file,
the legacy task file, or the built-in default.

Templates control editable guidance only. The runner appends non-editable
protocol outside every template: the LFI completion block for all phases; the
findings-file path and exact JSON findings contract for review; the verdicts-
file path and exact positional JSON verdict contract for verification; the no-
worktree-changes/no-commit rule for both; and the no-stage/no-commit rule for
remediation and merge. The task prompt also receives the runner-owned LFI
safety constraint list. These blocks cannot be changed by editing a template.

LFI validates all resolved templates before starting any agent. A custom or
legacy template that is empty or whitespace-only, uses an unknown or
phase-inappropriate placeholder, or directly references an installed skill
with `$skill` instead of `{{SKILL:skill}}` fails fast. Built-in defaults are
always available when files are absent.

### Step settings

The following settings are in `.lfi/config.env`:

- `REVIEW_ENABLED=true` by default. Set it to `false` to skip review,
  remediation, and verification; implementation, validation, merge, and delivery
  are unaffected.
- `MAX_REMEDIATION_ROUNDS=1` by default. It must be a safe integer greater
  than or equal to zero. Zero stops after the first blocking review; a positive
  value is the remediation-attempt ceiling. Verification asks only whether
  each original blocker was resolved; it cannot introduce new findings.
- `LIGHT_TIER_REVIEW=full` by default, which keeps the current behaviour: a
  `Tier: light` task goes through the same review, remediation, and
  verification cycle as every other tier. Set it to `advisory` to review light
  tasks without ever remediating them - blocking findings are kept as advisory
  notes, recorded in the run log and printed under the task, and the task is
  accepted. Set it to `off` to skip the review stage for light tasks entirely.
  Only `Tier: light` tasks are affected; `standard` and `deep` always take the
  full cycle. Whenever a light task takes the lightened path, LFI prints which
  path it took and which blocking findings were left unaddressed, so the lower
  bar stays visible.
- `VALIDATE_COMMAND` defaults to empty. An empty command disables the validation
  phase; otherwise its command is run at the existing validation gates. This
  switch is independent of `REVIEW_ENABLED`: disabling review does not disable
  validation. `lfi run` no longer refuses to start without it: a project that has
  only just been planned has nothing to check yet, so the run prints a notice
  that changes are merged unvalidated and proceeds.
- `TASK_VALIDATE_COMMAND` defaults to empty, and an empty value runs
  `VALIDATE_COMMAND` at the per-task gate, so an existing configuration keeps
  working unchanged. When set, it replaces `VALIDATE_COMMAND` for the per-task
  gate only; integration keeps running `VALIDATE_COMMAND` over the merged
  result. Use it when the project owns a cheaper check that knows the range a
  task changed, instead of paying for the full repository run twice. The value
  may contain `{{BASE_REF}}` (the ref the task branched from) and `{{HEAD}}`
  (the commit being validated); both are substituted immediately before the
  command runs, and a value without placeholders is run as written.
- `WORKTREE_SETUP_COMMAND` defaults to empty. When set, it runs once to prepare
  a task's worktree (e.g. installing dependencies) before the agent starts,
  and again if that worktree is later reused but never finished setup
  successfully. It must be idempotent - LFI may run it more than once against
  the same worktree.
- `VALIDATION_RETRY_COUNT=1` retries a failed validation command before a model
  is involved. A successful retry is accepted and remains visible in the log.
- `VALIDATION_REPAIR_ATTEMPTS=2` bounds model-driven validation repair. After
  every repair LFI reruns the full command itself; zero disables model repair,
  never the validation gate.
- `EXCLUDED_TOOLS` defaults to empty. It is a comma-separated denylist of built-in
  and extension-registered tool names for `pi`, `claude`, and `dsh` in all roles. It keeps
  interactive-only or unwanted tools out of unattended runs without changing the
  agent's own configuration, so the same tools stay available when you run the
  agent yourself. `pi` and `claude` hide those tools. `dsh` shows the tools and
  denies calls to them.

`REVIEW_ENABLED` must be exactly `true` or `false`. Invalid values, negative or
fractional remediation rounds, and other invalid configuration values are
reported before agents start.

### Environment variables

Everything project-specific lives in `.lfi/config.env`. One setting is a
property of the machine instead and is read from the environment:

- `LFI_SKILL_ROOT` — the directory holding the installed skills. It defaults to
  `~/.agents/skills`. Most machines never need it. Set it when the skills live
  somewhere else - a shared or read-only checkout, a home directory that is not
  where the skills are kept, or a throwaway root you want a single run to use.
  `lfi init`, `lfi doctor`, and the `{{SKILL:…}}` inlining in prompt templates
  all read from the same root, so one value covers every command.

## Safety and completion

Each task gets a persistent worktree. A branch is eligible for integration
only after its configured agent reports completion through the tagged LFI
completion block.
Every worker and merger runs
inside LFI's local isolation boundary, with the agent's own sandbox retained
inside it. The filesystem is read-only except for the worktree, Git metadata,
temporary storage, and package-manager caches; code-host credentials are hidden
and network access remains available. `local` names that boundary rather than
one implementation of it: on Linux it is built from bubblewrap, and on macOS,
where user namespaces do not exist, from Seatbelt (`sandbox-exec`). Both are
held to the same assertions. Two things differ on macOS: the Linux mechanism
also separates process, IPC, and host namespaces, for which macOS offers no
equivalent; and a credential is refused rather than replaced by an empty file,
so the repository's own configuration stays readable while the settings that
carry code-host credentials — a remote URL, an authorization header, a
credential helper — are emptied for everything running inside. A token written
into a URL-rewrite rule (`url.<base>.insteadOf`) is the one place that reaches
neither way, and remains readable and usable on macOS. Codex's own
sandbox stands down there, because macOS will not apply a second Seatbelt
profile inside the first. Set `ISOLATION_PROVIDER=none` only when
the surrounding environment is already disposable. Agents stage and commit
their own work, and LFI accepts a successful exit only with commits ahead of
the base. Uncommitted leftovers do not reject an attempt — the worktree is
kept, with its path and cleanup command printed. `lfi run` never fetches or
merges `origin` into your working tree, so an uncommitted or stale checkout
does not block a run; a reused task worktree is fast-forwarded from
`origin/<base branch>` only when that is provably safe, and any failure there
is logged rather than fatal. The combined integration branch must pass the
configured validation
command. A failed command is retried before model repair. Persistent task
failures give the repair model exact redacted diagnostics and are always
followed by another full validation. A reviewed checkpoint lets a later run
resume there without repeating worker or review. For combined validation LFI
also checks a separately prepared base worktree. A green base uses narrow
integrated-diff repair first and wide repair later; a red base is passed as
diagnostic context to wide repair and never permits red delivery. LFI pushes
only the validated integration branch to the configured default
branch. Any integration failure preserves the integration worktree and prints
its branch and path for recovery.

At execution time, `LIGHT_MODEL`, `STANDARD_MODEL`, and `DEEP_MODEL` map the
task tier to an agent, model, and reasoning level, falling back to
`DEFAULT_MODEL` when a tier mapping is empty. Use
`<cli>:<model>:<reasoning>` (for example, `codex:gpt-5.6-sol:medium`,
`pi:openai/gpt-5.6:high`, `claude:sonnet:high`, or `dsh:deepseek-v4-pro:high`).
The supported CLIs are `codex`, `pi`, `claude`, `dsh`, and `agy`. The model part is
passed to the CLI verbatim, so `claude` takes either an alias (`sonnet`,
`opus`, `fable`, `haiku`) or a full model name (`claude-opus-5`), and `dsh` takes
whatever model name the DeepSeek Harness accepts without LFI validating it
against a catalog. `claude` and `dsh` support every reasoning level except
`ultra`; `dsh` maps LFI's scale onto the harness's own `low`, `high`, and
`max`. `claude` runs with `--dangerously-skip-permissions`, which Claude Code
refuses under root — keep `ISOLATION_PROVIDER=local`, or run the container as
a non-root user. `MERGER_MODEL` is independent and falls
back through `STANDARD_MODEL`, then `DEFAULT_MODEL`. `REVIEWER_MODEL` is
independent and falls back to the worker resolution when unset.
`VERIFIER_MODEL` (with `VERIFIER_REASONING_EFFORT`) selects the model for the
verification pass that re-checks remediated findings; empty, it inherits
`REVIEWER_MODEL`, so the default behaviour is unchanged. Verification only
answers "resolved / unresolved" for findings review already stated, so a
cheaper model there lowers the load review itself needs. If an agent rejects an
explicitly configured worker model, LFI logs it, does not silently substitute
another model, skips remaining tasks using that agent-model pair for that run,
and continues other tiers.

### Google Antigravity (`agy`)

Install the [Antigravity CLI](https://antigravity.google/docs/cli/install/) and
sign in through `agy` once. In `lfi init`, choose `agy` for a task tier, review,
verification, or integration. The picker loads the models available to your
account from `agy models` and offers manual entry for model slugs.

For example, to run light tasks through Antigravity, set this in
`.lfi/config.env`:

```dotenv
LIGHT_MODEL=agy:gemini-4-neon-low:low
```

Use a slug from your catalog and an effort supported by that model. `agy` accepts
`low`, `medium`, `high`, `xhigh`, and `max`. `lfi run` reuses Antigravity's saved
login and runs its tools inside LFI's isolation boundary.

### DeepSeek Harness (`dsh`)

Routing an agent-model pair to `dsh` runs it through the
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), a developer preview.
Install it globally at LFI's exact pin, then create the `lfi` profile it
boots:

```bash
npm install -g @deepseek-ai/dsh@0.1.0-rc.7
lfi dsh install
```

`lfi dsh status` reports whether the pinned version and profile are in place;
`lfi doctor` checks both automatically once a model is routed to `dsh`. The
version is pinned exactly, not by range, because the preview promises
compatibility-breaking changes and LFI's bundle addresses the harness's
composition rows by id. Authentication is `DEEPSEEK_API_KEY` from the
environment.

A model may name the harness provider route in front of it, as
`dsh:<preset>/<route>/<model>:<reasoning>` (e.g. `dsh:standard/deepseek-official/deepseek-v4-flash:high` or `dsh:minimal/opencode-go/deepseek-v4-pro:high`); without preset and route it defaults to `standard` and `deepseek-official`,
the native DeepSeek API. The route LFI configures beyond that is
`opencode-go`, which bills through an [OpenCode Zen](https://opencode.ai/docs/zen/)
Go subscription rather than a DeepSeek key: set `OPENCODE_API_KEY` instead of
`DEEPSEEK_API_KEY` and route a tier to, for example,
`dsh:opencode-go/deepseek-v4-pro:high`. Nothing else changes — the models,
endpoint, and wire protocols come from the harness's own catalog. Which
thinking levels a model offers is part of that catalog and differs per model —
the DeepSeek models on this route publish only `off`, `high`, and `max`, so
LFI's `low` and `medium` tiers are refused there. LFI substitutes no
neighbouring level: the run fails before any provider request, names the tier,
and skips further tasks on that agent and model until you configure a level the
model offers.

The harness confines writes to a single workspace root with no
`--add-dir` equivalent, so LFI runs it with
`DSH_PERMISSION_MODE=danger-full-access` and relies on its own sandbox as the
only write boundary.

Worker prompts pre-approve required local code, migration, dependency, lockfile,
and configuration work. They explicitly forbid production deploys, SSH,
production-data changes, destructive database resets, secret exposure, and
force-push.

Worker review is bounded without removing the independent quality gate. After
focused implementation checks, a worker invokes `$code-review` once; its
Standards and Spec reviewers run in parallel as one complete review. Findings
are remediated as a batch. Substantive fixes receive targeted confirmation only
from the affected review axes, and the complete diff is not reviewed again. A
known unresolved blocker produces `incomplete`. The repository-wide validation
runs on the final review-adjusted code, while combined integration validation
remains a separate required gate.

## Logs

The terminal emphasizes iterations, worker completion, integration, validation,
and the final result. `.lfi/logs/run.log` mirrors that LFI-owned stdout/stderr
stream in real time. The shell prompt itself is not part of the log.

`.lfi/logs` is flat: tasks use `LFI-2.log` and combined validation uses
`integration.log`. Repeated
attempts append timestamped iteration sections. Task logs stream readable agent
messages, commands, token usage, stderr, exit status, and the final summary in
real time; failed workers use the same task log instead of a separate raw
artifact.

`lfi logs` shows recent runs as a localized table. `lfi logs LFI-2` prints the
latest task section and points to the full history. Log
sections and legacy timestamp directories expire according to
`LOG_RETENTION_DAYS` (three days by default); `0` retains them indefinitely.
The same age applies to review findings and verification verdicts filed
beside the logs. Age alone does not bound a busy log, so `LOG_MAX_FILE_MB`
(five by default, `0` for no ceiling) caps each log file: once a file passes
the ceiling its oldest whole runs are dropped, so the runs that remain stay
readable end to end. `run.log` is capped at the start of each run rather than
during one.

`TRACKER_ARCHIVE_DAYS` (`0` by default, disabling the mechanism) ages
completed tracker documents out the same way: once a standalone document or a
fully completed feature directory has gone that many days without a touch to
any of its documents, `lfi run` moves it into `.scratch/archive/` at the start
of the run and commits the move. 14 days is the recommended value.

## Development

```bash
pnpm test
pnpm typecheck
pnpm build
pnpm check
```

Licensed under the [MIT License](LICENSE).
