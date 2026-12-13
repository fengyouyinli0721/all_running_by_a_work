# All running by a work — DSH bundle

This Host bundle connects DSH to the local multi-agent queue. Install this directory through **Plugins → Add plugin** after starting the service under the same OS account. It adds seven Agent tools:

| Tool | Purpose |
| --- | --- |
| `araw_status` | Latest 100 task summaries, total/state counts, workers, settings, and Codex/DSH/Claude Code readiness |
| `araw_submit` | Submit to a selected Agent (including Claude Code) with an absolute `cwd`; Git worktree isolation is the default |
| `araw_task` | Task, result, Agent session/lineage fields, and recent ordered events; optional `after` cursor |
| `araw_delegate` | Create linked Codex, DSH, Claude Code, or configured Agent child windows |
| `araw_continue` | Continue a finished Agent task with a new prompt, or hand it off with `freshSession:true` |
| `araw_cancel` | Cancel a queued/running task and stop its active process tree |
| `araw_retry` | Retry a failed, cancelled, or interrupted task with saved execution settings |

## Continue and hand off

1. Submit `araw_submit({prompt:"Implement the change", cwd:"C:\\projects\\example", agentId:"claude-code"})` to choose Claude Code, or omit `agentId` to use the service default.
2. Inspect the returned task ID with `araw_task({taskId:"…"})` until the task finishes, and read its result/events.
3. Call `araw_continue({taskId:"…", prompt:"Review the result and fix the remaining issue"})`. The default `freshSession:false` resumes the saved session for that Agent.
4. Inspect the **new** returned task ID. Repeat continuation against the latest task in the conversation chain.
5. For an explicit fresh-session handoff, call `araw_continue({taskId:"…", prompt:"Continue with the next stage", freshSession:true})`. The service prepares the handoff context and reuses saved execution settings.

The status request uses `GET /api/status`: it returns at most the latest 100 summaries with `totalTasks`, `counts`, `workers`, `settings`, and `hasMore`. Summaries omit large prompts/results/errors. Use a known task ID with `araw_task` for older tasks; a complete history listing is not exposed by the status tool. `araw_delegate` creates linked child windows for any enabled Agent ID in the service registry. Task/event HTTP bodies are streamed with a hard 16 MiB cap.

The continuation request is `POST /api/tasks/:id/continue` with `{prompt,freshSession}`. The service returns `{task}`; the tool returns `{ok:true,task}` with no extra nesting. Task fields such as `threadId`, `conversationTurns`, `previousTaskId`, and `rootTaskId` pass through unchanged. Use `araw_status` to inspect the configured per-session turn limit (service default 90, configurable from 1 through 100). The service resumes an available thread below that limit; a missing thread, a reached limit, or `freshSession:true` creates a fresh-session handoff carrying the original goal, latest result/error, and current request. Conversation turns reset for the new session while task lineage is retained. Nonterminal tasks and other rejected requests return `{ok:false,error}` with the service message.

## Compatibility and installation prerequisites

Verified against the running **DSH 0.2.2-rc.5 Desktop** installation, its `@deepseek-ai/dsh-tools` **0.2.2-rc.5**, Electron **44.7.0**, and embedded Node **24.21.0**. The bundle declares `engines.dsh >=0.2.2-rc.5` and Node 22 or newer. Later DSH versions remain subject to their API compatibility.

The bundle has no runtime dependencies, build step, or install scripts. It uses the named Host `apply`/`inject` export form, effect-owned registration, mandatory `output.schema` and `output.render`, supported raw JSON schemas, explicit argument checks, and lossless JSON outputs. Every HTTP operation forwards DSH's `exec.signal` and has a local timeout. Cancelling a DSH request stops waiting for the HTTP operation; use `araw_cancel` to stop an accepted queue task.

Before installation:

- Start a service version that implements `GET /api/status` and the continuation endpoint with its `{task}` response.
- Run the service and DSH as the same OS user. The service must write its local connection file into the default `~/.all-running-by-a-work/` directory, or configure this plugin's `dataDir` to match.
- Have each Agent CLI you plan to use available and authenticated for that account. `araw_status` reports Codex, DSH, and Claude Code CLI readiness; installing this bundle does not start or install an Agent CLI or the service.
- Keep DSH's `tools` service and an Agent tool executor enabled. This bundle declares `inject=['tools']`; it does not replace the Agent preset.
- Supply the absolute project directory on every submit. DSH's tool execution context does not contain a `cwd`; the plugin does not infer a project from the Desktop process directory.

The manifest exports the bundle patch, English/Chinese metadata, and icon; its package file list includes the detail document. Installation is intentionally left to the main agent/operator. After installing, inspect the install result for `application`/warnings, verify all seven tools in a new Agent session, call `araw_status`, and check both locale titles and the icon in Plugins. Replacing an already installed module generation can require a DSH restart. Live plugin registration and rendered inventory remain unverified until that step.

## Security and execution behavior

The bundle reads its bearer token from local `bridge.json`, restricts the connection URL to loopback `127.0.0.1` HTTP, rejects redirects, and excludes connection credentials from its own results. `dataDir` is needed only for a nondefault connection location.

The default task mode creates a separate Git worktree from a clean source `HEAD`; worktree changes are not automatically merged. Explicit `isolation:"shared"` operates in the original directory. Continuation inherits the saved project/execution settings, so inspect the resulting task's `executionCwd`, branch, and lineage when collecting changes. Each selected Agent uses its normal local authentication/configuration and runner settings.

## Tests and installed-source evidence

Run `node --test dsh-plugin/test/plugin.test.mjs` from the repository root, or `npm test --prefix dsh-plugin`. If a confined Windows environment blocks the test runner's subprocess pipe with `spawn EPERM`, Node 24 supports `node --test --test-isolation=none dsh-plugin/test/plugin.test.mjs`.

The tests cover all seven registrations and disposal, rollback on registration failure, exact continuation requests and response shape, fresh-session handoff, service errors, argument validation including required `cwd`, JSON rendering, token exclusion, cancellation, delegation, and submission/inspection against a real local bridge with a fake Codex runner.

An optional read-only probe uses the installed DSH registry itself. From a DSH PowerShell session at the repository root:

```powershell
$start = [System.Diagnostics.ProcessStartInfo]::new($env:DSH_NODE_EXECUTABLE)
$start.ArgumentList.Add((Join-Path $PWD 'dsh-plugin/scripts/installed-runtime-check.mjs'))
$start.Environment['ELECTRON_RUN_AS_NODE'] = '1'
$start.UseShellExecute = $false
$process = [System.Diagnostics.Process]::Start($start)
$process.WaitForExit()
if ($process.ExitCode -ne 0) { throw "Installed-runtime check failed: $($process.ExitCode)" }
```

This checks the actual shipped `ToolsService.register`, parameter/output schemas, rendering, and cleanup using an in-memory registry seam. It does not mount the plugin, change the profile, execute Codex, or modify ASAR. The runtime reports its actual versions; use those when comparing installations.

Installed-source facts used for compatibility (all under the verified installation's `node_modules/@deepseek-ai/`):

- `dsh/package.json`: CLI version `0.2.2-rc.5`.
- `dsh-tools/package.json`: tools version `0.2.2-rc.5`.
- `dsh-tools/src/index.ts:128–152`: `register` requires `output.schema` and callable `output.render`, and returns a disposer.
- `dsh-tools/src/contracts.ts:16–40,245–262`: canonical JSON output, cooperative `exec.signal`, and execution context with no `cwd`.
- `dsh-tools/src/json-schema.ts:1–10,31–56`: supported raw schema vocabulary; length/range checks belong in the tool body.
- `dsh-tools/src/schema.ts:555–601`: `defineTool` validates arguments; this dependency-free raw-definition bundle performs its own checks.
- The installed `dsh-doc` skill's `references/host-plugin.md:58–65`: named Host exports plus effect-owned cleanup.

See [the detail document](docs/DETAIL.md) for the operator-facing overview.
