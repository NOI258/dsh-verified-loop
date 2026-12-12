# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed

- A verification whose child process was killed on timeout or cancellation no
  longer hangs when a surviving descendant still holds the inherited stdio
  pipes. `close` may never fire in that situation, so the run is now settled on
  a 5-second hard deadline from the evidence already captured; the record marks
  `closeTimedOut: true` and reports the observed process state in
  `stillRunning`.
- Removed an unreachable branch in the completion gate that could never return
  `PARTIALLY_VERIFIED` for a missing required command; the gate now has a single
  rejection path, matching the documented rule that a required command without
  a run is not evidence of completion.

### Planned

- An `agent/pre-step` injection path once the harness exposes a supported way to
  add runtime context there; the current reminder is delivered through
  `tools/post-execute` `additionalContexts` only.
- Per-file rollback for `apply_patch`/`patch` tool calls (currently tracked for
  `write` and `edit` only).
- A `verified_task_list` action for tasks that are not pointed at by the
  current session.

## [0.1.0] - 2026-12-05

### Added

- Cordis plugin `dsh-verified-loop` with bundle patch (`cordis.patch.yml`).
- Durable per-task state: atomic writes, cross-process lock, schema version,
  corrupt-state fail-safe, per-session active-task pointer.
- Explicit task state machine with rejected illegal transitions:
  `IDLE → READING → EDITING → VERIFYING → ANALYZING → RETRYING/RECOVERING →
  AUDITING → COMPLETED/PARTIALLY_VERIFIED/FAILED/NEEDS_USER/ROLLED_BACK`.
- Verification executor: real child processes, persisted intent before spawn,
  timeout kill of the process group, cancellation, complete stdout/stderr with
  explicit truncation, exit code, duration, and spawn-error capture.
- Failure classifier with eight categories, stable rule ids, raw evidence
  lines, and repeat detection through normalized fingerprints.
- Recovery manager with per-category budgets, process-alive guard for timeouts,
  no-evidence-no-retry rule, and category-specific policies.
- Diff auditor: unexpected files, unverified files, dependency changes, open
  failures, baseline-aware handling of pre-existing dirty files.
- Completion gate: `COMPLETED` only with fresh audit and successful required
  commands after the last edit; `PARTIALLY_VERIFIED` when coverage is missing.
- Safe rollback: only recorded files, only when the current content still
  matches the observed hash, never deletes files, never runs destructive git.
- Seven model-facing tools (`verified_task_start`, `verified_task_edit`,
  `verified_task_verify`, `verified_task_decide`, `verified_task_complete`,
  `verified_task_rollback`, `verified_task` with actions
  `status|resume|audit|output|escalate`).
- Hooks: automatic before-image capture and edit recording on
  `tools/pre-execute` / `tools/post-execute`, turn-end reminder scheduling on
  `agent/turn-stopping`, one-per-turn advisory delivery through
  `tools/post-execute` `additionalContexts`.
- Project configuration through `.dsh-verified-loop.json`.
- English, Chinese, design, and integration documentation plus a runnable
  example (`npm run example`).
- 80 automated tests (unit + integration) using temporary directories and
  throwaway git repositories; no network and no LLM calls.

### Known limitations

- The reminder is advisory; it does not block a turn from ending, because the
  harness exposes no supported veto at `agent/turn-stopping`.
- Output capture is bounded per stream (default 1 MiB) and the full capture is
  written to an artifact file when it exceeds the in-state cap.
- Automatic edit tracking covers `write` and `edit`; other file tools need
  `verified_task_edit`, and those manual records are not rollbackable.
- Real-LLM integration is not exercised in this repository; hook/tool behavior
  is verified through a fake Cordis context and real child processes.
