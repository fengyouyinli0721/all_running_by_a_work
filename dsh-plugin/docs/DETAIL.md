# All running by a work for DSH

This Host bundle connects DSH Agent tools to the local parallel Codex queue. It does not start the service or install Codex. It targets DSH 0.2.2-rc.5 or newer; the current Desktop installation's actual registry accepted all seven definitions in the read-only compatibility probe.

## Setup

1. Start a continuation-capable service as the same OS user as DSH, with Codex available and authenticated.
2. Install the repository's `dsh-plugin/` directory through **Plugins → Add plugin**. No build step, external dependencies, or install scripts are needed.
3. Set `dataDir` only for a nondefault service connection directory; otherwise leave it empty.
4. In a new Agent session, call `araw_status` to check readiness and `settings.maxConversationTurns`. Status uses `GET /api/status` and returns the latest 100 task summaries, total/state counts, workers/settings, and `hasMore`; prompts/results/errors are omitted. To inspect older tasks, use `araw_task` with a known task ID.
5. Call `araw_submit` with a prompt and the **absolute project `cwd`**. That directory is required; the Desktop process directory is never used as a substitute.

## Continue a conversation or hand it off

Use `araw_task` to inspect status, result, recent events, and the saved thread/lineage fields. Once a task finishes, `araw_continue` accepts its `taskId`, a new `prompt`, and optional `freshSession`:

- Omit `freshSession` or set it to `false` to resume the saved Codex thread.
- Set `freshSession:true` to request a new Codex session with service-generated handoff context and saved execution settings.

The continue endpoint receives `{prompt,freshSession}` and returns `{task}`. The tool returns `{ok:true,task}`; follow the **new returned task ID** for each subsequent turn. It preserves `threadId`, `conversationTurns`, `previousTaskId`, and `rootTaskId` in task results. The service requires a finished task. It resumes an available thread below the per-session limit (default 90, configurable 1–100); a missing thread, a reached limit, or `freshSession:true` starts a new session with the original goal, latest result/error, and current request. The new session resets its turn count and retains task lineage. A rejected request is returned as `{ok:false,error}` with the server's message.

`araw_delegate` creates linked Codex or DSH child windows under a parent task, and `araw_task` returns their current receipts. `araw_cancel` stops a queued/running task, including its active process tree. `araw_retry` reruns a failed, cancelled, or interrupted task with saved settings. All seven tool outputs include a JSON renderer for DSH Native/PTC execution. Cancelling an individual DSH HTTP request stops waiting; call `araw_cancel` when you need to stop a task already accepted by the service.

## Execution and connection

The default task mode creates a separate Git worktree from a clean source `HEAD`; changes are not automatically merged. Explicit `shared` mode uses the original project directory. Continue inherits saved project/execution settings; inspect the task's execution directory and branch when collecting changes. Codex uses its normal local authentication/configuration and the service's `workspace-write` sandbox.

The connection file contains a loopback URL and local bearer token. The plugin restricts the URL to `127.0.0.1` HTTP, rejects redirects, and keeps connection credentials out of its results. Missing/stopped services produce actionable connection errors. The DSH `tools` service and an Agent tool executor must be enabled. Use a service implementing both `GET /api/status` and `POST /api/tasks/:id/continue` with a `{task}` response. Task/event HTTP bodies have a hard streaming limit of 16 MiB.

Installation and live inventory/rendered-icon verification are left to the operator/main agent. Check `application`/warnings in the installation result, confirm the English/Chinese plugin metadata, and verify all seven tools in a new session. Updating an already loaded module generation may require restarting DSH. The plugin README documents regression tests and the reproducible read-only installed-runtime probe.
