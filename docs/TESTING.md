# 验证与验收

## 自动回归

在 Node.js 22+、Git CLI 可用的环境中执行：

```powershell
npm run check
npm test
```

没有依赖安装或编译步骤。测试使用 Node 内置 test runner，临时数据写入系统临时目录，Codex 进程输出使用替身。不会请求模型，也不读取个人 Codex 凭据。worktree 用例会创建临时 Git 仓库；若受限执行器禁止写入 `.git`，应在获准的正常开发环境重跑。

| 范围 | 自动覆盖内容 |
| --- | --- |
| 调度与持久化 | 槽位并发、同目录互斥、取消、重试、中断恢复、事件有序落盘、关闭后的写入拒绝 |
| 隔离与会话 | 干净源仓库要求、独立 worktree、精确 thread 续接、轮次上限、旧祖先与排队任务交接 |
| Codex JSONL | 分片 UTF-8、末行无换行、错误与部分结果、完成事件判定、进程失败、输出大小限制 |
| HTTP 与 DSH | Host/Origin/认证、双事件流、游标分页、六个工具注册、参数验证、取消信号、响应上限、凭据不回显 |
| CLI | 中文与空格路径、参数原文、任务提交与查询、续接与交接、错误退出、discovery 地址验证 |
| 控制台逻辑 | 文本安全渲染、草稿、双窗口状态同步、SSE 分片与重连、弹窗回退、接续提交期间的编辑保留 |
| Agent 与双通道 | `agents.json` 原子持久化、Agent CRUD/校验、Codex/DSH 元数据派发、DSH JSON runner 会话续接与错误保留 |

控制台测试在 Node VM 中执行真实 `web/app.mjs`，使用小型 DOM 和传输替身。它验证事件处理与状态变化；页面排版、浏览器弹窗策略和真实焦点行为需要以下人工验收。CI 在 Windows/Linux、Node.js 22/24 上运行 `check` 与 `test`。

## 浏览器与真实链路验收

先确认 Codex CLI 可单独执行，再启动服务并打开两个控制台窗口：

```powershell
node src/cli.mjs start --workers 3 --port 43120
# 在另一个终端执行
node src/cli.mjs open --windows 2
node src/cli.mjs doctor
```

1. 两个窗口分别保留一份不同草稿，观察任务更新时输入、选中槽位及焦点是否保持；调整窗口宽度，检查控件与长路径是否可读。
2. 在干净的测试仓库提交两个只要求返回指定标记的任务，分别指定 worker-1 和 worker-2；检查两窗口同步、执行目录不同且运行区间重叠。真实任务可能产生模型费用。
3. 打开任务详情与独立窗口。浏览器拦截弹窗时，检查提示和“在本页查看”回退。关闭控制台后重新打开，检查后台任务仍可查询。
4. 在终态任务上提交下一轮，检查新任务 ID、相同 thread/worktree 及轮次增加；勾选“新会话交接”，检查新 thread、同一 worktree 与历史关联。
5. 在浏览器离线/恢复联网后检查连接状态、自动重连及草稿。若重启服务导致 token 轮换，使用 `araw open` 重新打开；旧窗口应显示凭据失效。
6. 在 DSH 插件管理器安装并启用 `dsh-plugin/`，新建 Agent 会话调用 `araw_status`、`araw_submit`、`araw_task`、`araw_continue`，核对服务中的同一任务和 thread。安装运行时检查方式见插件 README。
7. 在控制台保留 Codex 与 DSH 两个勾选项，提交一个只返回固定标记且不改文件的短任务；确认队列出现两个任务、`runnerKind` 分别为 `codex` / `dsh`，并且 DSH 任务结果带有 `session-*` 会话 ID。真实链路会产生模型调用费用。

`doctor` 只检查 CLI 与本地认证配置。只有一次真实任务成功完成才能证明当时的模型上游可用。自动回归通过也不能替代浏览器视觉验收。
