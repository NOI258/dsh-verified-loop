# dsh-verified-loop

> An evidence-based engineering verification loop for DeepSeek Harness coding agents: **edit one step, verify one step, roll back if needed.**

`dsh-verified-loop` is a Cordis plugin, not a prompt template. It turns "edit → verify → classify → bounded retry/stop/recover → audit → completion gate" into an executable state machine:

- verification is a **real child process**: exit code and complete original output, never a model's claim that tests passed;
- every recorded edit keeps a before image for safe rollback, while the user's pre-existing uncommitted changes stay protected;
- failures are classified into eight categories with stable rule ids and raw evidence lines;
- each category has a persisted retry budget; an identical error with no new evidence stops instead of looping;
- `COMPLETED` requires fresh verification evidence and a clean audit; without coverage the best verdict is `PARTIALLY_VERIFIED`.

---

## Why this exists

Coding agents rarely fail because they cannot write code. They fail because they:

1. declare "done" without running the checks;
2. hit the same failure, change two lines, and repeat the same error;
3. report "tests failed" while the original stderr is gone;
4. get interrupted and lose track of where they were;
5. roll back with a destructive git command that also removes the user's uncommitted work.

This plugin addresses each one: real verification records, persisted retry budgets, faithful raw output, on-disk recovery, and scoped rollback.

## Features

| Capability | Implementation |
|---|---|
| Task state machine | `IDLE → READING → EDITING → VERIFYING → ANALYZING → RETRYING/RECOVERING → AUDITING → COMPLETED/PARTIALLY_VERIFIED/FAILED/NEEDS_USER/ROLLED_BACK`; illegal transitions are rejected |
| Verification | Shell commands (`npm test`, `npm run build`, `tsc --noEmit`, `cargo check`, project scripts); complete stdout/stderr, exit code, duration, timeout and cancellation state |
| Failure classification | `COMPILE_ERROR` / `ASSERTION_FAILURE` / `TIMEOUT` / `ENVIRONMENT_ERROR` / `COMMAND_NOT_FOUND` / `PERMISSION_ERROR` / `DEPENDENCY_ERROR` / `UNKNOWN_ERROR` |
| Retry control | Persisted per-category budget, default 3; timeout 2; environment/permission/config 0–1; identical fingerprint with no change stops |
| Persistence | One state file per task, atomic writes, cross-process lock, schema version, corrupt-state fail-safe |
| Recovery | A new process reloads disk state, checks git HEAD, worktree and a live `running` pid; `action=resume` |
| Audit | Unrecorded file changes, unverified edits, dependency/lockfile changes, unresolved failures |
| Rollback | Only files recorded by this task, only when their content still matches the observed hash; never deletes files; never runs `git reset/checkout/clean` |
| Completion gate | Last run of every required command succeeded, fresh clean audit, no unresolved failures, workspace matches |
| Reminder | After a turn ends with unverified edits, one advisory reminder is attached to the next tool result (never blocks the turn) |

## Architecture

```
Cordis Plugin (src/index.ts)
├── tools/pre-execute    → capture the before image of write/edit
├── tools/post-execute   → record edits; deliver the one-shot reminder
├── agent/turn-stopping  → inspect unverified state, schedule a reminder
└── 7 tools
     ├── verified_task_start / edit / verify / decide / complete / rollback
     └── verified_task (status | resume | audit | output | escalate)

TaskController ── Verifier          (real child processes)
      │        ├─ FailureClassifier (8 categories + fingerprint)
      │        ├─ RecoveryManager   (budget + policy)
      │        ├─ DiffAuditor      (read-only git)
      │        └─ CompletionGate   (evidence gate)
      └── StateStore              (atomic writes + lock + schema)
```

See [DESIGN.md](./DESIGN.md) for the source-level investigation, event signatures, risks, and the full test plan.

## Installation

Requires Node.js >= 22 and DSH `0.2.2-rc.1` (peer dependency `@deepseek-ai/cordis ~4.1.0`).

```bash
# 1. Clone and build
git clone https://github.com/NOI258/dsh-verified-loop dsh-verified-loop
cd dsh-verified-loop
npm install
npm run build          # output goes to lib/

# 2. Install into a profile (dsh plugin forwards arguments to pnpm)
dsh plugin --profile web add /absolute/path/to/dsh-verified-loop

# 3. Restart DSH (or reload the profile)
```

After pushing to GitHub you can also install directly:

```bash
dsh plugin --profile web add github:NOI258/dsh-verified-loop
```

**Three-step verification** (three distinct success conditions — do not treat the first as the last):

1. `plugin_manager` `list_plugins` lists `dsh-verified-loop` with `fiberPhase: "active"`;
2. calling `verified_task { "action": "status" }` returns the structured error `no active task for this session` (proving the tool is registered), not "unknown tool";
3. start a task and complete one real verification.

## Configuration

### Plugin configuration

| Field | Default | Purpose |
|---|---|---|
| `stateDir` | `$DSH_PROFILE_DIR/verified-loop` (fallback `~/.dsh/verified-loop`) | Where task state lives |
| `projectConfigFile` | `.dsh-verified-loop.json` | Project configuration file, relative to the task cwd |
| `defaultTimeoutMs` | `120000` | Default timeout for commands that do not set one |
| `maxCaptureBytes` | `1048576` | Per-stream capture cap; truncation is always marked |
| `reminderEnabled` | `true` | Advisory unverified-work reminder at turn end |

### Project configuration

Verification commands must come from the user or the project; the plugin **never guesses** a project's test command:

```json
{
  "verifyCommands": [
    { "name": "typecheck", "command": "npx tsc --noEmit", "timeoutMs": 120000 },
    { "name": "unit", "command": "npm test", "timeoutMs": 300000 },
    { "name": "build", "command": "npm run build", "timeoutMs": 300000 }
  ],
  "requiredCommands": ["typecheck", "unit", "build"],
  "retryBudget": {
    "COMPILE_ERROR": 3,
    "ASSERTION_FAILURE": 3,
    "TIMEOUT": 2,
    "ENVIRONMENT_ERROR": 1,
    "COMMAND_NOT_FOUND": 0,
    "PERMISSION_ERROR": 0,
    "DEPENDENCY_ERROR": 1,
    "UNKNOWN_ERROR": 1
  }
}
```

The same `verifyCommands` / `requiredCommands` / `retryBudget` can be passed directly to `verified_task_start`. A malformed configuration file fails the start with the file name and the reason — it never silently degrades into "no verification commands".

## Usage

### Typical flow (model's perspective)

```text
verified_task_start {
  goal: "make npm test pass",
  verifyCommands: [{ name: "unit", command: "npm test" }],
  requiredCommands: ["unit"]
}
→ taskId, status READING, git baseline captured

(edit files with write / edit; the plugin records changed files and before images)

verified_task_verify { commandName: "unit" }
→ success: status VERIFYING, verificationId
→ failure: status ANALYZING, failureId + category + evidence lines + raw-output handle

verified_task_decide { failureId: "failure_..." }
→ RETRY / STOP / ROLLBACK / ASK_USER, with remaining budget and rule id

(fix and verify again; on STOP/ASK_USER, stop automatic repair)

verified_task { action: "audit" }
→ unrecorded files, unverified edits, dependency changes, unresolved failures

verified_task_complete {}
→ COMPLETED / PARTIALLY_VERIFIED / REJECTED with reasons
```

### Tools

| Tool | Purpose |
|---|---|
| `verified_task_start` | Start a task: git baseline, protected user changes, verification commands |
| `verified_task_edit` | Record a manual edit (no before image is available, so it is marked not rollbackable) |
| `verified_task_verify` | Run one configured command: real exit code + complete output |
| `verified_task_decide` | Produce and persist the recovery decision for a failure |
| `verified_task_complete` | Force a fresh audit, then evaluate the completion gate |
| `verified_task_rollback` | Safely restore files recorded by this task |
| `verified_task` | `status` / `resume` / `audit` / `output` (paged full raw output) / `escalate` |

### State machine

```
IDLE → READING → EDITING → VERIFYING → ANALYZING → RETRYING → EDITING
                     │           │           ├→ RECOVERING → ROLLED_BACK / NEEDS_USER
                     │           │           └→ FAILED / NEEDS_USER
                     │           └→ AUDITING → COMPLETED / PARTIALLY_VERIFIED
                     └→ FAILED / NEEDS_USER
```

Terminal states do not come back to life; start a new task for new work.

## Example

A runnable example is included (temporary directory, real git, real child processes):

```bash
npm run example
```

It prints: task start → first verification fails → recovery decision `RETRY` → recorded edit → second verification passes → diff audit → `COMPLETED`. Source: [`examples/checkout-flow/`](./examples/checkout-flow/).

## Development

```bash
npm install
npm run typecheck   # tsc --noEmit
npm run lint        # entry points, imports, secrets, console.*, .only
npm run build       # src/ → lib/
npm test            # build, then run all tests
npm run check       # typecheck + lint + test
```

Layout:

```
src/              TypeScript sources (12 modules)
test/unit/        classifier, state machine, state store, recovery, gate, verifier
test/integration/ real child processes + throwaway git repos + fake Cordis context
examples/         runnable example
scripts/          lint
```

## Testing

```bash
npm test
```

Current result: **81 tests passing** (unit + integration), covering all 16 required scenarios — compile failure, assertion failure, timeout, missing command, environment error, exhausted budget, state corruption, unexpected file changes, completion without verification, protection of user edits, duplicate task, task isolation, interruption recovery, duplicate execution while a process is still alive, and a timed-out run whose descendant keeps the stdio pipes open. Tests use temporary directories and throwaway git repositories only; no network and no LLM calls.

## Limitations

1. `agent/turn-stopping` is observational; the reminder is advisory and does not block a turn from ending.
2. Output capture is capped per stream (1 MiB by default). Excess output is written to an artifact file; state keeps the first 16 KiB and marks truncation explicitly.
3. Automatic edit tracking covers `write` and `edit`; `apply_patch` and similar tools require `verified_task_edit`, and manual records are not rollbackable.
4. Real-LLM end-to-end testing is not included; hook/tool behavior is verified through a fake Cordis context and real processes.
5. Verification commands run with the DSH process's permissions. This is not a sandbox; configure only trusted commands.
6. On Windows, timeout kills degrade to `child.kill()` and process-group semantics are weaker than on POSIX.
7. If a descendant keeps the stdio pipes open after a timeout or cancellation, `close` may never fire. The run is then settled on a 5-second hard deadline from the evidence already captured, with `closeTimedOut` set to `true` and `stillRunning` reporting the observed process state.
8. The state directory lives outside the task repository, so `git diff` audits do not include it. If you relocate it inside a repository, add it to `.gitignore`.

## License

MIT — see [LICENSE](./LICENSE).
