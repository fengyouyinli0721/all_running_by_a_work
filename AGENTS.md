# Development handoff

This repository implements a local DSH–Codex task bridge. The root service and CLI are native Node.js ESM, the dashboard uses browser APIs, and `dsh-plugin/` is a Host-only DSH bundle.

## Work and validation

- Use Node.js 22+ and Git. There are no runtime dependencies or build step.
- Run `npm test`; it uses deterministic replacement runners and does not call paid models.
- For CLI/UI-only changes, syntax checks are `node --check src/cli.mjs` and `node --check web/app.mjs`.
- `dsh-plugin/scripts/installed-runtime-check.mjs` is a **manual** Electron/ASAR check, not a Node unit test. Read the plugin README for its invocation.
- Coordinate file ownership before concurrent edits. Engine work belongs in `src/engine.mjs`, transport in `src/server.mjs`, UI in `web/`, and DSH integration in `dsh-plugin/`.

## Invariants

- Bind HTTP only to `127.0.0.1`; validate Host/Origin and bearer authentication. Never commit discovery tokens, user Codex configuration, API keys, state, or logs.
- Different isolated worktrees may run in parallel. The same canonical execution directory must remain exclusive, including continuations and retries. Cancelling a queued task must not abort the active task on its worker.
- An explicit continuation creates a new task record, retains worktree/lineage, and resumes the exact thread. Count thread usage across ancestors and queued siblings; recheck the limit after obtaining the workspace lock. New-session handoffs carry the original objective and latest result.
- A process failure remains failed even if a partial agent message exists. Preserve its thread and partial result. A transient JSONL error followed by a completed turn can recover only with successful process exit.
- Close must flush ordered event writes; shutdown/late results must not overwrite interrupted/cancelled task state.
- DSH status uses bounded summaries. Cursor event retrieval pages forward; dashboard tail retrieval is explicit. Render untrusted model output using textContent.
- Install/update bundles using DSH's plugin manager. Do not patch the installed DSH ASAR or profile files manually.
- Do not auto-merge/push task worktrees. Integrate reviewed changes deliberately. When repository changes pass checks, commit and push the configured remote branch as requested by the owner.

## Current verification

On 2026-12-11 the full suite passed **45/45**; after the final DSH health projection adjustment, the plugin suite passed **13/13**. The installed DSH 0.2.2-rc.5 ToolsService accepted all six definitions; the bundle was installed and applied in the desktop profile. A live `araw_status` call reached the three-worker service on port 43120.

Real Codex CLI 0.174.0-alpha.17 initially started a thread and returned a partial connectivity reply, then failed with HTTP 502 from the machine's configured CC Switch gateway. An initial follow-up also failed there. On the user's requested retry, resuming that exact saved thread succeeded with process exit code 0 and final message `ARAW_RESUMED`. The real thread-resumption path is now verified; earlier failures demonstrate retained thread IDs and partial results. Do not mark provider health as verified from `login status` alone. No user credentials or gateway configuration were changed.

Live DSH acceptance also passed: two `araw_submit` tasks ran in overlapping intervals on worker-1 and worker-2, each in its own Git worktree and branch, returning `ARAW_WORKER_1_OK` and `ARAW_WORKER_2_OK`. Then `araw_continue` with freshSession=false reused worker-1's exact thread and workspace, reached conversationTurns=2, and returned `ARAW_CONTINUE_OK`. A concurrent freshSession=true continuation reused worker-2's workspace, created a different thread with conversationTurns=1, and returned `ARAW_HANDOFF_OK`. All four service tasks finished succeeded with no project edits requested.

Browser visual verification remains incomplete because desktop window activation was denied. Multi-window transport behavior is covered by two simultaneous authenticated event streams in the test suite; actual browser layout, popup behavior, focus retention, and reconnect visuals still need manual acceptance.
