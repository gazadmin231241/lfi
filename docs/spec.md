# LFI v1 specification

LFI (“Let’s Fucking Implement”) is a bilingual TypeScript CLI for unattended
implementation of local Markdown tasks with pluggable coding agents.

## User workflow

1. Install/link `lfi`, select English or Russian once, and run `lfi init` in a
   Git repository. Tasks live only in the local Markdown tracker.
2. Local tracker documents are versioned under `.scratch/`: each
   specification has a directory containing its specification document and
   `issues/` subdirectory, while tasks without a specification are at the root.
   A feature whose tasks and manual checks are all closed is marked in its directory name
   (`[DONE <first>-<last>] <slug>`). When `TRACKER_ARCHIVE_DAYS` is set, LFI
   moves closed standalone documents and completed feature directories
   untouched for that many days into `.scratch/archive/`. All documents
   share one stable `LFI-N` namespace. Transient state remains ignored. Status
   exists only in the filename; `Type:`, `Blocked by:`, and `Tier:` are plain
   marker lines in the Markdown body.
3. `lfi run --dry-run` reports eligible and blocked work without mutations.
4. `lfi run` performs at most ten stages, with at most three workers in
   parallel. Each task runs in `.lfi/worktrees/lfi-N`.
5. Only documents declaring `Type: task` are executable. Specifications,
   wayfinding documents, and `Type: check` manual check sheets are not. Unfinished local dependencies declared by the
   task document block execution.
6. Each execution tier selects an agent-model pair. Workers invoke that agent
   with the configured reasoning, the editable `task-prompt.md`, and the
   agent-specific expansion of the implementation-skill placeholder. Local changes are
   pre-approved; deploy, SSH, production changes, force-push, destructive
   database resets, and secrets remain forbidden.
7. Each worker performs one complete `$code-review`, consisting of parallel
   Standards and Spec axes. It batches remediation and, for substantive
   review-driven changes, requests targeted confirmation only from axes that
   produced the relevant findings. A second complete review is forbidden, but
   a known blocker may not be ignored: unresolved blockers produce
   `incomplete`. Workers use focused tests and typechecking; LFI owns the
   repository-wide validation on the final review-adjusted code.
8. A worker result is accepted only when the selected agent exits successfully,
   emits the required tagged completion block with `completed` status, and
   creates commits ahead of the base. A session that exits successfully but
   emits no completion block at all reports nothing about work it may well have
   done, so it is given one more turn — told to inspect the worktree, finish
   only what is missing, and report — before the attempt is judged. A block
   that arrives malformed, a non-zero exit, and a refusal by the provider each
   state their own reason and are judged as they are. Uncommitted changes never reject an
   attempt: only committed work reaches integration, and a worktree left dirty
   is preserved with its path and cleanup command instead of being removed.
   Agents, setup, and validation commands run inside LFI's isolation boundary;
   an agent's own sandbox remains enabled inside it, except where it would be a
   second Seatbelt profile inside LFI's, which macOS refuses to apply. The
   boundary is one promise built by whichever mechanism the platform supplies —
   bubblewrap on Linux, Seatbelt on macOS — and both are verified against the
   same filesystem and credential assertions. Two guarantees are weaker on
   macOS. The Linux mechanism additionally separates process, IPC, and host
   namespaces, which macOS has no equivalent for. And where bubblewrap covers
   the repository's configuration with an empty file, Seatbelt can only refuse a
   read, which git does not survive, so the file stays readable while the
   settings that carry a code-host credential are emptied through environment
   configuration: a credential is unusable inside rather than absent, and one
   written into a URL-rewrite rule is neither.
9. Successful branches merge into a temporary integration worktree. Conflicts
   invoke the merger model with `$resolving-merge-conflicts`. After a combined
   validation failure, LFI retries before invoking a model and then runs the
   same command in a separately prepared base worktree. A green base routes the
   first repair through the integrated-diff allowlist; a later repair is wide.
   A red base is diagnostic context for wide repair and never permission to
   deliver red code. Every repair is followed by the full command. Reviewed
   task checkpoints resume validation without re-running worker or review.
10. The validated integration branch is pushed to the configured default
    branch on GitHub. When git refuses the local fast-forward even though the
    base did not diverge, the cause is a local file on a path the update must
    write. An untracked file whose bytes already equal what the branch
    delivers there is removed and the fast-forward retried — the retry writes
    the identical content back. Real local edits are set aside in a labeled
    git stash, the delivery lands, and the edits are reapplied on top; a
    conflicting reapply is resolved in place by the merge agent as uncommitted
    work in the operator's checkout — the host branch stays the delivered
    revision, and the original edits also stay in the stash. When even that
    fails, the delivered content stands and the edits wait in the stash, said
    so in the run summary. Only an obstruction the stash cannot take fails the
    delivery, with the blocking paths named, never blamed on divergent
    commits.
11. Successful worktrees/branches are removed unless they hold uncommitted
    changes; unfinished ones persist and are updated from the latest base
    before another attempt. `lfi run` does not touch the host working tree's
    branch: it neither fetches nor merges `origin` there, so a dirty or stale
    checkout never blocks a run, and keeping the base branch current is the
    operator's call. A reused task worktree is refreshed from
    `origin/<base branch>` with `merge --ff-only`, and only when it is clean,
    on its branch, and strictly behind: an unreachable `origin`, a diverged
    branch, or uncommitted work skips the refresh with a log line instead of
    failing the run.

## Operations

- `doctor`, `status`, and `logs` make prerequisites and progress inspectable.
- `.lfi/logs/run.log` mirrors LFI's terminal output in real time. Flat,
  task-oriented logs stream readable worker details for both successful and
  failed attempts, with timestamped iteration sections.
- Log sections, legacy run directories, and the review findings and
  verification verdicts filed beside them expire by age (three days by
  default); active logs are preserved.
- Each log file also has a byte ceiling (five megabytes by default). A file
  over it loses its oldest whole runs, never part of one, and the newest run
  is kept even when it alone exceeds the ceiling.
- The pinned `lfi skills` bundle installs eight Matt Pocock skills verbatim,
  including their `agents/openai.yaml`; LFI does not modify upstream skill
  instructions.
- GitHub auth is provided by `gh auth login`. Each configured agent manages its
  own authentication; code-host credentials stay outside the isolation boundary.
- The CLI runs in one foreground terminal and does not open terminal windows.
