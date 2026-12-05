# Checkout-flow example

A runnable demonstration of the full loop against a throwaway project:

```bash
npm run example
```

What it does, in a fresh temporary directory:

1. Creates a small project with `fixture.txt`, a real check script
   (`demo-check.mjs`), and a `.dsh-verified-loop.json` configuration.
2. Starts a task, capturing a git baseline.
3. Records an edit to `fixture.txt` with its before image.
4. Runs the `fixture` verification command — it fails first, because the file
   does not contain the expected marker, and the failure is classified.
5. Asks the recovery manager for the next action (`RETRY`).
6. Runs the check again — it passes the second time, because step 3 changed the
   file.
7. Runs the read-only diff audit.
8. Evaluates the completion gate. The expected verdict is `COMPLETED`.

The example never writes to this repository; it only reads the example files.
The printed `project:` and `state:` paths can be inspected afterwards and are
safe to delete.

## Using the same flow from an agent

The example drives the controller directly. In a real session the model uses
the registered tools instead:

1. `verified_task_start` with `goal`, `cwd`, and (optionally) explicit
   `verifyCommands` — or rely on `.dsh-verified-loop.json`.
2. Edit files with `write`/`edit`; the plugin records the before image and the
   changed file automatically.
3. `verified_task_verify` with each required command name.
4. `verified_task_decide` with the returned failure id when a run fails.
5. `verified_task action=audit`, then `verified_task_complete`.
