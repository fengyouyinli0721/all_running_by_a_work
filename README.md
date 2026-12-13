# All running by a work

本项目把 DSH、Codex CLI 和多个并行工作窗口连成一个**本机任务控制台**。你可以从几个浏览器窗口或 DSH Agent 同时提交任务；一个常驻的本地服务负责分配工作槽位、保存队列与输出，并在同一 Git 仓库中为并行任务创建独立 worktree。

> 这里的“多个窗口”是共享同一个本地任务队列的多个控制台窗口。Codex thread 可以续接，DSH 聊天的隐藏上下文不会复制。关闭浏览器不会停止后台任务。

## 能做什么

- 本地 Web 控制台：提交、观察、取消和重试任务；多个窗口实时看到同一状态。
- 图形化并行指挥台：可同时选择 Codex、DSH Agent、Claude Code 和新增 Agent；选择文件夹按钮通过系统弹窗指定工作目录。一次提交选定一个主控；主控可把请求拆成不同子任务并派发给编队中的其他 Agent。
- Agent 管理：在控制台新增、编辑、启用/停用和删除 Agent 配置，可为每个 Agent 指定 Codex/DSH 通道、默认模型和 worker。
- DSH Host bundle：注册 `araw_status`、`araw_submit`、`araw_task`、`araw_delegate`、`araw_cancel`、`araw_retry`、`araw_continue` 七个 Agent 工具。
- 固定数量工作槽位：图形启动器默认 12 个，可通过 `--workers` 在 1–16 之间设置；同一槽位一次执行一个任务。
- CLI 与工具默认隔离：工作目录必须位于 Git 仓库内，每个任务从干净 Git HEAD 建立独立 `araw/<task-id>` 分支和 worktree，避免互相覆盖；服务会在创建任务前验证仓库路径。图形界面的快速开始默认在所选目录直接工作，因此普通文件夹也能使用；同一共享目录仍会串行执行。
- 本地持久化：任务状态和最近事件写入用户目录，服务重启不会悄悄重放未完成任务，而会标记为“已中断”；用户可手动重试。
- Codex JSONL、DSH JSON 与 Claude Code stream-json 输出可实时查看；任务结果和会话 ID 会在运行中持久化。
- 真正的会话续接：终态任务可继续同一个 Codex thread，保留项目、分支和 worktree。默认每个 thread 最多调用 90 次，之后生成交接提示并开启新 thread；也可随时手动交接。
- 独立窗口：每个 worker/任务可打开单独窗口，窗口共享同一服务和实时状态。服务与任务数据独立于当前 DSH 聊天进程保存。
- 多窗口编队：一次最多运行 12 个 Codex/DSH 任务窗口，指定一个主控任务，其余窗口由主控拆分任务后创建；主控详情可继续派发子窗口、查看状态、取消或续接。

## 环境要求

- Node.js 22 或更新版本
- Git CLI
- 已安装、已登录且可单独运行的 Codex CLI
- DSH（可选，用于 Agent 工具）
- Claude Code CLI（可选；需要使用 Claude Code Agent 时安装并完成其本机认证）

Codex 和 Claude Code 使用各自本机已配置的账户与配置。仓库不包含 API 凭据，也不代替 CLI 登录。

## Windows 快速开始

双击项目根目录的 **`Start-Command-Center.cmd`**。它会在后台启动服务并打开图形指挥台；已有新版服务时直接复用。在“快速开始”中选择文件夹、写下任务要求并点击“开始工作”；默认选择 Claude Code，可从下拉框切换 Agent，任务会直接在所选目录执行。并行编队可展开后启用；点击“＋新增 Agent”可添加 Codex、DSH 或 Claude Code Agent，配置会在窗口间共享并在重启后保留。

若需要手动启动或排查问题：

```powershell
# 从项目目录启动；会依次尝试本地 npm CLI、Windows Store Codex 和 PATH
node .\src\cli.mjs start --workers 3 --port 43120
```

若有多个 Codex CLI，或自动探测不到，可手动指定：

```powershell
$codex = Join-Path (Get-AppxPackage -Name OpenAI.Codex).InstallLocation 'app\resources\codex.exe'
node .\src\cli.mjs start --workers 3 --codex $codex
```

也可通过 `CODEX_CLI_PATH` 环境变量配置；不要把这台机器的安装路径硬编码进其他用户的配置。
Claude Code CLI 默认从 Windows npm 安装路径或 `PATH` 探测；若需要指定，可使用 `node .\src\cli.mjs start --claude <Claude CLI 路径>` 或设置 `CLAUDE_CODE_CLI_PATH`。

启动后，终端会打印仪表盘 URL 与一次性本地访问凭据；然后：

```powershell
node .\src\cli.mjs open --windows 3
node .\src\cli.mjs doctor
```

`open --windows 3` 会打开三个按 worker 筛选的控制台。浏览器可按其设置打开为标签页；界面中的“独立窗口”按钮也可打开单个 worker 或任务。

控制台默认包含三个 Agent：`codex-main` 使用 Codex CLI，`dsh-host` 使用本机 DSH 的 headless JSON runner，`claude-code` 使用 Claude Code CLI。图形界面快速开始默认使用一个 Claude Code 窗口；“并行编队”中可增加窗口并选择其他 Agent。Agent 配置持久化在 `%USERPROFILE%\.all-running-by-a-work\agents.json`。DSH Agent 要求本机可执行 `dsh --profile headless --json`；找不到时可设置 `DSH_CLI_PATH` 指向 DSH CLI 或其 `lib/bin.js`。

DSH CLI 使用自己 `headless` profile 的账户、工具及模型，不会复制 DSH 桌面聊天的隐藏上下文。当前 DSH CLI 版本需要 Node.js 24.9+；仅使用 Codex 队列时服务仍支持 Node.js 22+。各 Agent 会话 ID 保存在任务的 `threadId` 字段，详情中的“提交下一轮”可继续同一会话。模型覆盖可用于 Codex 与 Claude Code。

默认 90 次调用交接，可通过 `start --turn-limit 90` 修改（1–100）。这个数字统计控制台发起的 Codex 调用次数，不是模型内部工具调用数，也不能修改 DSH 自身的轮次上限。每个任务只执行一次显式指令；后续任务需要通过窗口、CLI 或 DSH 工具提交，不会无限自发续跑。

服务默认监听 `127.0.0.1:43120`。如端口被占用，可以指定 `--port 0` 让系统分配临时端口；服务实际地址会显示在启动输出和 `bridge.json` 中。

也可以不打开浏览器，通过 CLI 管理任务：

```powershell
node .\src\cli.mjs submit --cwd "C:\projects\my-app" --title "修复测试" --prompt "修复失败测试并运行相关测试"
node .\src\cli.mjs status
node .\src\cli.mjs status <task-id>
node .\src\cli.mjs cancel <task-id>
node .\src\cli.mjs retry <task-id>
node .\src\cli.mjs continue <task-id> --prompt "继续运行测试并修复失败项"
node .\src\cli.mjs continue <task-id> --fresh-session --prompt "接手任务，完善文档"
node .\src\cli.mjs children <task-id>
node .\src\cli.mjs delegate <task-id> --agent dsh-host --prompt "独立审查边界情况"
```

CLI 与服务的 `data-dir` 必须相同；默认是 `%USERPROFILE%\.all-running-by-a-work`。

## 安装 DSH bundle

1. 先启动上面的本地服务，并确保 DSH 与它运行在同一个 Windows 用户账户下。
2. 在 DSH 的 **Plugins → Add plugin** 选择本仓库里的 `dsh-plugin/` 目录。
3. 启用 **All running by a work** 插件。若服务用了默认数据目录，不需要修改 `dataDir`；否则在插件配置中填入同一个绝对 `dataDir`。
4. 在新的 DSH Agent 会话中使用 `araw_status` 检查连接，再用 `araw_submit` 提交任务。

此 bundle 只调用 loopback 服务，并从 `bridge.json` 读取认证信息；工具结果不会返回 bearer token。它不安装或更改 Codex，也不在 DSH 配置里保存密钥。

## 隔离与合并

- 默认 worktree 要求源仓库是干净的 Git 工作区；存在暂存、未暂存或未跟踪文件时，任务会失败并说明原因，不会偷偷退回共享目录。
- 每个任务从其源仓库的当前 `HEAD` 创建新分支。并行任务都能同时开始；它们不会自动看到另一个任务尚未合并的改动。
- 任务完成后，变更留在 `%USERPROFILE%\.all-running-by-a-work\worktrees\<task-id>`，分支为 `araw/<task-id>`。请先检查、运行测试，再由你手动 cherry-pick/合并。系统不会自动合并、推送或删除 worktree。
- 显式使用 `shared` 可在原目录执行；相同规范化目录会排队串行。这种模式会让 Codex 直接修改原工作区，请只在理解风险后使用。
- `retry` 会在同一任务/工作槽位重新执行指令；它不是 Codex 会话的对话式 resume，也不会回滚原工作区/worktree 中已经存在的改动。重试前请先检查状态。
- `continue` 创建关联的新任务，继承原 worktree、分支和 worker；有 thread ID 时使用 Codex `exec resume`，达到 `--turn-limit` 或指定 `--fresh-session` 时开启新 thread。交接包含原始目标与最近结果，任务历史通过 `previousTaskId` / `rootTaskId` 可追踪。
- 同一执行目录（包括复用的 worktree）中的任务会串行执行。不同 worktree 可同时执行。
- DSH 会话达到自身轮次上限后，可在新 DSH 会话中调用 `araw_status` / `araw_task` 找回任务，再用 `araw_continue` 继续；主控窗口可创建并行 Codex、DSH 或 Claude Code 子窗口。服务重启后中断任务须明确重试或接续。当前聊天的隐藏上下文不会被复制，只会保留显式提交的任务和交接资料。

## 本地数据与安全

- 服务只绑定 `127.0.0.1`，并要求随机 bearer token；其他设备无法通过局域网访问。
- `bridge.json` 保存本地服务地址和 bearer token，应像本机凭据一样保护。默认目录在当前用户的主目录下。
- 任务指令和项目内容会交给被选中的本机 Codex、DSH 或 Claude Code CLI；其处理方式受对应账户、配置与策略约束。不要提交密码、API key、客户数据或你无权发送的内容。
- 本地 HTTP 认证只隔离非授权的本机请求，不防同一 Windows 用户下的恶意程序。
- 模型生成的代码可能有误。人工 review 和测试后再合并、提交或推送。

## 故障排查

- `doctor` 的 `authConfigured`（及兼容字段 `authenticated`）只表示 Codex 本地认证配置存在，不保证模型网关当前可用。若任务错误包含 HTTP 502，请检查 Codex 已配置的上游网关；失败任务保留 thread ID、部分结果及错误，恢复后用 `continue` 接续。
- `araw_status` 返回最近 100 条摘要和全量状态计数，避免长历史输出超过工具限制。更早任务可以凭任务 ID 用 `araw_task` 或 CLI `status <task-id>` 查询。
- 输出事件默认按 `after` 游标向前分页，每批最多 200 条；控制台使用显式 `tail=1` 获取最近输出。内存与重启加载仅保留每任务最近 1,000 条事件，游标较旧时可能存在已被保留窗口淘汰的缺口。
- 同一数据目录只允许一个服务。正常崩溃遗留的 `server.lock` 会在确认 PID 已退出后回收；若启动过程中崩溃遗留 `server-start.lock`，请先核实其中 PID 已不运行，再手动删除该文件，避免双服务写坏状态。
- 服务不会注册开机自启。重启电脑后按快速开始重新启动服务，已有任务和会话关联会从数据目录恢复。

## 开发与验证

```powershell
npm run check
npm test
npm run doctor
```

`npm run check` 会检查服务、控制台、插件和测试脚本的 JavaScript 语法。`npm test` 会运行 bridge、DSH 工具、浏览器控制台状态机和 CLI 的确定性回归测试，使用替代 runner，不会调用模型或产生计费请求。GitHub Actions 会在 Node.js 22 和 24 的 Linux、Windows 环境运行两项检查。

覆盖范围与真实浏览器、DSH 链路验收步骤见 [验证与验收](docs/TESTING.md)。

许可证：MIT。
