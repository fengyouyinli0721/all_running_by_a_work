import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { access, appendFile, mkdir, readFile, readdir, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { runClaude, resolveClaudeCommand } from './claude-runner.mjs';
import { runDsh, resolveDshCommand } from './dsh-runner.mjs';

const execFileAsync = promisify(execFile);
const EVENT_LIMIT = 1000;
const MAX_PROMPT_CHARS = 20_000;
const MAX_TITLE_CHARS = 100;
const MAX_MODEL_CHARS = 100;
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);
const VALID_ISOLATION = new Set(['worktree', 'shared']);
let cachedAutoCodexCommand;

const now = () => new Date().toISOString();
const clone = value => value == null ? value : JSON.parse(JSON.stringify(value));
const asError = error => error instanceof Error ? error : new Error(String(error));

async function pathExists(path) {
  try { await access(path); return true; } catch { return false; }
}

async function canonicalDirectory(value) {
  const path = resolve(String(value || ''));
  const info = await stat(path).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`cwd is not a directory: ${path}`);
  return resolve(await realpath(path));
}

function workerIds(count) {
  return Array.from({ length: count }, (_, index) => `worker-${index + 1}`);
}

function validateMaxConcurrency(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 16) throw new Error('maxConcurrency must be an integer from 1 to 16');
  return n;
}

function validateMaxConversationTurns(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 100) throw new Error('maxConversationTurns must be an integer from 1 to 100');
  return n;
}

function commandDescription(command) {
  if (Array.isArray(command)) return command.join(' ');
  return command || 'codex';
}

/**
 * Find a Codex CLI without invoking a shell. A JavaScript npm entry point is
 * run through the current Node executable; native executables are spawned
 * directly. npm .cmd shims are deliberately not passed to a shell.
 */
export async function resolveCodexCommand(explicit) {
  explicit ??= process.env.CODEX_CLI_PATH || undefined;
  if (Array.isArray(explicit) && explicit.length) {
    const [file, ...prefix] = explicit;
    return { file: String(file), prefix: prefix.map(String) };
  }
  if (explicit) {
    const file = String(explicit);
    if (file.toLowerCase().endsWith('.cmd')) {
      const candidate = resolve(dirname(file), '..', '@openai', 'codex', 'bin', 'codex.js');
      if (await pathExists(candidate)) return { file: process.execPath, prefix: [candidate] };
      throw new Error('codexCommand .cmd shims are not executed through a shell; use codex.js or a native executable');
    }
    return file.toLowerCase().endsWith('.js')
      ? { file: process.execPath, prefix: [resolve(file)] }
      : { file, prefix: [] };
  }
  if (cachedAutoCodexCommand) return { ...cachedAutoCodexCommand, prefix: [...cachedAutoCodexCommand.prefix] };
  const roots = [];
  let cursor = resolve(process.cwd());
  for (;;) {
    roots.push(cursor);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  for (const root of roots) {
    const candidate = join(root, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (await pathExists(candidate)) {
      cachedAutoCodexCommand = { file: process.execPath, prefix: [candidate] };
      return { ...cachedAutoCodexCommand, prefix: [...cachedAutoCodexCommand.prefix] };
    }
  }
  if (process.platform === 'win32') {
    try {
      const result = await execFileAsync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        "Get-AppxPackage -Name 'OpenAI.Codex' | Select-Object -First 1 -ExpandProperty InstallLocation",
      ], { windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024 });
      const installLocation = String(result.stdout || '').trim();
      const appxCodex = installLocation ? join(installLocation, 'app', 'resources', 'codex.exe') : '';
      if (appxCodex && await pathExists(appxCodex)) {
        cachedAutoCodexCommand = { file: appxCodex, prefix: [] };
        return { ...cachedAutoCodexCommand, prefix: [] };
      }
    } catch { /* The optional Store package may be absent; fall back to PATH. */ }
  }
  // A native `codex` is safe to pass to spawn: shell expansion is disabled.
  return { file: process.platform === 'win32' ? 'codex.exe' : 'codex', prefix: [] };
}

function killProcessTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    // taskkill receives an argv array, never a shell-interpolated command.
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, shell: false, stdio: 'ignore' });
    killer.on('error', () => { try { child.kill(); } catch {} });
    return;
  }
  try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
}

/** Default process runner. It emits bounded JSONL output through onEvent. */
const CODEX_HOST_CONTEXT_ENV = new Set([
  'CODEX_INTERNAL_ORIGINATOR_OVERRIDE', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CODEX_TOOL_CALL_ID',
  'CODEX_TASK_WORKSPACE_VERIFYING_IDENTITY', 'CODEX_SAGE_BACKFILL_TRACKER_TAB_REUSE',
  'CODEX_WINDOWS_REGISTERED_CORE', 'CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY',
  'CODEX_PERMISSION_PROFILE', 'CODEX_DESKTOP_MCP_BINDINGS', 'CODEX_MCP_PARENT_BINDING', 'CODEX_MCP_PARENT_PID',
]);
function codexChildEnvironment(environment = process.env) {
  const childEnv = { ...environment };
  for (const key of Object.keys(childEnv)) {
    const normalized = key.toUpperCase();
    if (normalized.startsWith('CODEX_APP_') || CODEX_HOST_CONTEXT_ENV.has(normalized)) delete childEnv[key];
  }
  return childEnv;
}

export async function runCodex({ cwd, prompt, model, signal, onEvent, codexCommand, threadId = null, spawnProcess = spawn, environment = process.env, coordinationDirectory }) {
  const command = await resolveCodexCommand(codexCommand);
  if (signal?.aborted) throw Object.assign(new Error('Process cancelled'), { code: 'CANCELLED', threadId });
  const args = [...command.prefix, '--ask-for-approval', 'never', '--config', 'approval_policy="never"', '--config', 'approvals_reviewer="auto_review"', 'exec', '--json', '--color', 'never', '--sandbox', 'workspace-write', '-C', cwd];
  if (coordinationDirectory) args.push('--add-dir', coordinationDirectory);
  if (model) args.push('--model', String(model));
  if (threadId) args.push('resume', String(threadId));
  args.push('-');
  let child;
  try {
    child = spawnProcess(command.file, args, {
      cwd, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
      env: codexChildEnvironment(environment),
    });
  } catch (error) { throw Object.assign(asError(error), { threadId }); }
  let settled = false;
  let stderrTail = '';
  let lastMessage = null;
  let eventCount = 0;
  let protocolError = null;
  let turnCompleted = false;
  let ioError = null;
  const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
  const buffers = { stdout: '', stderr: '' };
  const diagnosticLimit = 64 * 1024;
  const lineLimit = 1024 * 1024;
  const emitLine = (stream, line) => {
    if (!line) return;
    let value;
    try { value = JSON.parse(line); } catch { value = line; }
    eventCount++;
    if (stream === 'stdout') {
      if (value?.type === 'thread.started' && typeof value.thread_id === 'string') threadId = value.thread_id;
      if (value?.type === 'item.completed' && value.item?.type === 'agent_message' && typeof value.item.text === 'string') lastMessage = value.item.text;
      if (value?.type === 'turn.started') { turnCompleted = false; lastMessage = null; }
      if (value?.type === 'turn.completed') { turnCompleted = true; protocolError = null; }
      if (value?.type === 'error' || value?.type === 'turn.failed') {
        if (value?.type === 'turn.failed') turnCompleted = false;
        protocolError = value.error?.message || value.message || 'Codex turn failed';
      }
    }
    onEvent?.({ type: 'output', stream, value });
  };
  const consume = (stream, text, flush = false) => {
    if (stream === 'stderr') stderrTail = (stderrTail + text).slice(-diagnosticLimit);
    buffers[stream] += text;
    let newline;
    while ((newline = buffers[stream].indexOf('\n')) !== -1) {
      if (newline > lineLimit) {
        buffers[stream] = '';
        throw new Error(`Codex ${stream} line exceeds ${lineLimit} characters`);
      }
      const line = buffers[stream].slice(0, newline).replace(/\r$/, '');
      buffers[stream] = buffers[stream].slice(newline + 1);
      emitLine(stream, line);
    }
    if (buffers[stream].length > lineLimit) {
      buffers[stream] = '';
      throw new Error(`Codex ${stream} line exceeds ${lineLimit} characters`);
    }
    if (flush && buffers[stream]) { emitLine(stream, buffers[stream].replace(/\r$/, '')); buffers[stream] = ''; }
  };
  const abort = () => { if (!settled) killProcessTree(child); };
  const failIO = error => { ioError ||= asError(error); abort(); };
  let parsingFailed = false;
  const onData = stream => chunk => {
    if (parsingFailed) return;
    try { consume(stream, decoders[stream].write(chunk)); } catch (error) { parsingFailed = true; failIO(error); }
  };
  const stdoutData = onData('stdout');
  const stderrData = onData('stderr');
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const completion = new Promise((resolveExit, reject) => {
      child.once('error', reject);
      child.once('close', (code, signalName) => resolveExit({ code, signalName }));
    });
    child.stdout.on('data', stdoutData);
    child.stderr.on('data', stderrData);
    child.stdout.on('error', failIO);
    child.stderr.on('error', failIO);
    // EPIPE commonly accompanies a CLI usage/startup failure. Keep collecting its
    // stderr and exit status before choosing the most useful diagnostic.
    child.stdin.on('error', error => { ioError ||= asError(error); });
    child.stdin.end(String(prompt ?? ''));
    if (signal?.aborted) abort();
    const exit = await completion;
    consume('stdout', decoders.stdout.end(), true);
    consume('stderr', decoders.stderr.end(), true);
    if (signal?.aborted) throw Object.assign(new Error('Process cancelled'), { code: 'CANCELLED', exitCode: exit.code });
    if (exit.code !== 0 || protocolError || ioError || !turnCompleted || lastMessage === null) {
      const protocolFailure = exit.code !== 0 ? null : !turnCompleted
        ? 'Codex exited without a completed turn'
        : lastMessage === null ? 'Codex completed a turn without an agent message' : null;
      const error = new Error(protocolError || stderrTail.trim() || ioError?.message || protocolFailure || `Codex exited with ${exit.signalName ? `signal ${exit.signalName}` : `code ${exit.code ?? 'unknown'}`}`);
      error.exitCode = exit.code;
      if (ioError?.code) error.code = ioError.code;
      throw error;
    }
    return { exitCode: exit.code, result: { threadId, lastMessage, eventCount } };
  } catch (error) {
    const failure = asError(error);
    failure.threadId = threadId;
    failure.result = { threadId, lastMessage, eventCount };
    throw failure;
  } finally {
    settled = true;
    signal?.removeEventListener('abort', abort);
    child.stdout.off('data', stdoutData);
    child.stderr.off('data', stderrData);
  }
}

async function git(args, options = {}) {
  return execFileAsync('git', args, { windowsHide: true, maxBuffer: 2 * 1024 * 1024, ...options });
}

async function gitRepositoryRoot(path) {
  try {
    const { stdout } = await git(['-C', path, 'rev-parse', '--show-toplevel'], { timeout: 10_000 });
    const root = String(stdout || '').trim();
    if (root) return resolve(root);
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error('找不到 Git CLI，无法创建独立 worktree；请安装 Git，或明确勾选“共享原目录”。');
  }
  throw new Error(`默认独立 worktree 需要选择 Git 仓库内的目录；当前目录不是仓库：${path}。请选择实际仓库目录（例如 all_running_by_a_work 子目录），或勾选“共享原目录”。`);
}

export class TaskEngine extends EventEmitter {
  constructor({ dataDir, maxConcurrency = 3, maxConversationTurns = 90, runner, codexCommand, dshCommand, claudeCommand } = {}) {
    super();
    if (!dataDir) throw new Error('dataDir is required');
    this.dataDir = resolve(dataDir);
    this.maxConcurrency = validateMaxConcurrency(maxConcurrency);
    this.maxConversationTurns = validateMaxConversationTurns(maxConversationTurns);
    this.codexCommand = codexCommand;
    this.dshCommand = dshCommand;
    this.claudeCommand = claudeCommand;
    this.runner = runner || ((options) => {
      const cli = fileURLToPath(new URL('../agent-tools/coordination.mjs', import.meta.url));
      const coordinationDirectory = dirname(cli);
      const commands = `node "${cli}"`;
      const scope = ` --data-dir "${this.dataDir}"`;
      const coordination = options.task?.runnerKind === 'dsh'
        ? `Delegate work with the DSH tool araw_delegate({taskId:"${options.task.id}",tasks:[{agentId:"codex-main",prompt:"Specific subtask"}]}). Use araw_task({taskId:"${options.task.id}"}) to inspect the children and their results. Choose any enabled Agent ID, including codex-main, dsh-host or claude-code. Do not use a shell or run local CLI commands.`
        : `List child results: ${commands} children ${options.task.id}${scope}\nDelegate work: ${commands} delegate ${options.task.id} --agent codex-main --prompt "Specific subtask"${scope}\nChoose any enabled Agent ID, including codex-main, dsh-host or claude-code. Inspect: ${commands} status TASK_ID${scope}\nContinue a finished child: ${commands} continue TASK_ID --prompt "Next instruction"${scope}\nCancel: ${commands} cancel TASK_ID${scope}`;
      const prompt = `${options.prompt}\n\n[Local window coordination]\nYour task ID: ${options.task.id}. Group: ${options.task.orchestrationId || options.task.id}. Role: ${options.task.orchestrationRole || 'leader'}.\nYou may create and direct child Codex, DSH or Claude Code task windows using the coordination mechanism below. They run independently and return task IDs; the group has a limit of 12 independent windows.\n${coordination}\nNew children use the original source project in isolated worktrees; inspect their executionCwd before integrating changes. Do not claim they share your uncommitted edits.\nNever wait for a child while occupying its only available worker; delegate then finish this turn and review later if the queue cannot run it. Do not auto-merge child worktrees.\n[/Local window coordination]`;
      if (options.task?.runnerKind === 'dsh') return runDsh({ ...options, prompt, dshCommand: this.dshCommand, additionalDirectories: [coordinationDirectory] });
      if (options.task?.runnerKind === 'claude') return runClaude({ ...options, prompt, claudeCommand: this.claudeCommand, additionalDirectories: [coordinationDirectory] });
      return runCodex({ ...options, prompt, codexCommand: this.codexCommand, coordinationDirectory });
    });
    if (typeof this.runner !== 'function') throw new TypeError('runner must be a function');
    this.tasks = new Map();
    this.events = new Map();
    this.active = new Map();
    this.sharedLocks = new Map();
    this._nextWorker = 0;
    this._persistChain = Promise.resolve();
    this._eventWriteChain = Promise.resolve();
    this._pumping = false;
    this.closed = false;
    this.initialized = false;
    this._healthCache = null;
  }

  async init() {
    if (this.initialized) return this;
    await mkdir(join(this.dataDir, 'events'), { recursive: true, mode: 0o700 });
    await mkdir(join(this.dataDir, 'worktrees'), { recursive: true, mode: 0o700 });
    let state = {};
    try { state = JSON.parse(await readFile(join(this.dataDir, 'state.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw new Error(`Invalid state.json: ${error.message}`); }
    for (const raw of Array.isArray(state.tasks) ? state.tasks : []) {
      if (!raw?.id || !raw.prompt) continue;
      const task = { ...raw };
      task.status = task.status || 'queued';
      task.isolation = VALID_ISOLATION.has(task.isolation) ? task.isolation : 'worktree';
      task.executionCwd ??= null;
      task.result ??= null;
      task.error ??= null;
      task.exitCode ??= null;
      task.branch ??= null;
      task.baseCommit ??= null;
      task.threadId ??= task.result?.threadId || null;
      task.conversationTurns = Number.isSafeInteger(task.conversationTurns) && task.conversationTurns >= 0 ? task.conversationTurns : (task.threadId ? 1 : 0);
      task.previousTaskId ??= null;
      task.rootTaskId ??= task.id;
      task.originalPrompt ??= task.prompt;
      const ids = workerIds(this.maxConcurrency);
      if (!ids.includes(task.workerId)) task.workerId = ids[this._nextWorker++ % ids.length];
      this.tasks.set(task.id, task);
    }
    await this._loadEvents();
    let interrupted = false;
    for (const task of this.tasks.values()) {
      if (task.status === 'running' || task.status === 'preparing') {
        task.status = 'interrupted';
        task.finishedAt = now();
        task.error = task.error || 'Interrupted by engine restart';
        interrupted = true;
        this._recordEvent(task, 'interrupted', { error: task.error });
      }
    }
    this.initialized = true;
    if (interrupted) await this._persist();
    else await this._persist();
    this._pump();
    return this;
  }

  async _loadEvents() {
    let files = [];
    try { files = await readdir(join(this.dataDir, 'events')); } catch { return; }
    for (const file of files.filter(name => name.endsWith('.jsonl'))) {
      const id = file.slice(0, -6);
      const values = [];
      try {
        const content = await readFile(join(this.dataDir, 'events', file), 'utf8');
        for (const line of content.split(/\r?\n/).filter(Boolean)) {
          try { values.push(JSON.parse(line)); } catch {}
        }
      } catch {}
      this.events.set(id, values.slice(-EVENT_LIMIT));
    }
  }

  _serializableState() { return { version: 1, tasks: [...this.tasks.values()].map(clone) }; }

  _persist() {
    this._persistChain = this._persistChain.catch(() => {}).then(async () => {
      const target = join(this.dataDir, 'state.json');
      const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
      await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
      await writeFile(temp, JSON.stringify(this._serializableState(), null, 2), { mode: 0o600 });
      await rename(temp, target);
    });
    return this._persistChain;
  }

  _recordEvent(task, type, fields = {}) {
    const list = this.events.get(task.id) || [];
    const event = { id: (list.at(-1)?.id || 0) + 1, taskId: task.id, at: now(), type, ...clone(fields) };
    list.push(event);
    if (list.length > EVENT_LIMIT) list.splice(0, list.length - EVENT_LIMIT);
    this.events.set(task.id, list);
    this._eventWriteChain = this._eventWriteChain.catch(() => {}).then(() =>
      appendFile(join(this.dataDir, 'events', `${task.id}.jsonl`), `${JSON.stringify(event)}\n`)
    ).catch(error => this.emit('persistenceError', error));
    this.emit('event', clone(event));
    return event;
  }

  async _changed(task, eventType, fields) {
    if (eventType) this._recordEvent(task, eventType, fields);
    await this._persist();
    this.emit('change', this.snapshot());
  }

  snapshot() {
    const ids = workerIds(this.maxConcurrency);
    const workers = ids.map(id => {
      const active = this.active.get(id);
      return { id, status: active ? active.task.status : 'idle', taskId: active?.task.id || null };
    });
    return { tasks: [...this.tasks.values()].map(clone), workers, settings: { maxConcurrency: this.maxConcurrency, maxConversationTurns: this.maxConversationTurns, codexCommand: commandDescription(this.codexCommand) } };
  }

  async createTask({ prompt, cwd, title, workerId, isolation = 'worktree', model, agentId = null, agentName = null, runnerKind = 'codex', orchestrationId = null, parentTaskId = null, orchestrationRole, windowIndex = null } = {}) {
    this._assertOpen();
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('prompt is required');
    if (prompt.length > MAX_PROMPT_CHARS) throw new Error(`prompt must be at most ${MAX_PROMPT_CHARS} characters`);
    if (title !== undefined && title !== null && typeof title !== 'string') throw new Error('title must be a string');
    if (typeof title === 'string' && title.length > MAX_TITLE_CHARS) throw new Error(`title must be at most ${MAX_TITLE_CHARS} characters`);
    if (model !== undefined && model !== null && typeof model !== 'string') throw new Error('model must be a string');
    if (typeof model === 'string' && model.length > MAX_MODEL_CHARS) throw new Error(`model must be at most ${MAX_MODEL_CHARS} characters`);
    if (!['codex', 'dsh', 'claude'].includes(runnerKind)) throw new Error('runnerKind must be codex, dsh or claude');
    if (runnerKind === 'dsh' && model) throw new Error('DSH uses its headless profile model; configure that model in DSH');
    if (orchestrationId != null && (typeof orchestrationId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(orchestrationId))) throw new Error('orchestrationId must be 1-64 letters, numbers, _ or -');
    if (parentTaskId != null && (typeof parentTaskId !== 'string' || !this.tasks.has(parentTaskId))) throw new Error('parentTaskId must reference an existing task');
    if (windowIndex != null && (!Number.isSafeInteger(windowIndex) || windowIndex < 1 || windowIndex > 12)) throw new Error('windowIndex must be an integer from 1 to 12');
    const parent = parentTaskId ? this.tasks.get(parentTaskId) : null;
    const normalizedOrchestrationId = orchestrationId || parent?.orchestrationId || parent?.id || randomUUID();
    const normalizedRole = orchestrationRole || (parentTaskId ? 'worker' : 'leader');
    if (!['leader', 'worker'].includes(normalizedRole) || (parentTaskId && normalizedRole !== 'worker') || (!parentTaskId && normalizedRole !== 'leader')) throw new Error('orchestrationRole must be leader for root tasks and worker for child tasks');
    if (parent && parent.orchestrationId && parent.orchestrationId !== normalizedOrchestrationId) throw new Error('Child task must use its parent orchestrationId');
    if (!VALID_ISOLATION.has(isolation)) throw new Error("isolation must be 'worktree' or 'shared'");
    const canonical = await canonicalDirectory(cwd);
    if (isolation === 'worktree') await gitRepositoryRoot(canonical);
    this._assertOpen();
    const group = [...this.tasks.values()].filter(task => (task.orchestrationId || task.id) === normalizedOrchestrationId && !task.previousTaskId);
    if (group.length >= 12) throw new Error('An orchestration may contain at most 12 windows');
    if (windowIndex != null && group.some(task => task.windowIndex === windowIndex)) throw new Error('windowIndex is already used in this orchestration');
    const assignedWindowIndex = windowIndex ?? (Math.max(0, ...group.map(task => task.windowIndex || 1)) + 1);
    const ids = workerIds(this.maxConcurrency);
    if (workerId != null && !ids.includes(workerId)) throw new Error(`workerId must be one of ${ids.join(', ')}`);
    const assigned = workerId || ids[this._nextWorker++ % ids.length];
    const task = {
      id: randomUUID(), title: title || prompt.trim().split(/\r?\n/, 1)[0].slice(0, 120), prompt, cwd: canonical,
      executionCwd: null, isolation, workerId: assigned, model: model || null, status: 'queued',
      createdAt: now(), startedAt: null, finishedAt: null, result: null, error: null, exitCode: null,
      branch: null, baseCommit: null, threadId: null, conversationTurns: 0, previousTaskId: null, rootTaskId: null, originalPrompt: prompt,
      agentId, agentName, runnerKind,
      orchestrationId: normalizedOrchestrationId, parentTaskId, orchestrationRole: normalizedRole, windowIndex: assignedWindowIndex,
    };
    task.rootTaskId = task.id;
    this.tasks.set(task.id, task);
    await this._changed(task, 'queued');
    this._pump();
    return clone(task);
  }

  _threadState(threadId, runnerKind = 'codex') {
    let turns = 0; let latest = null;
    for (const task of this.tasks.values()) {
      if (!threadId || task.threadId !== threadId || (task.runnerKind || 'codex') !== runnerKind) continue;
      turns = Math.max(turns, task.conversationTurns);
      if (TERMINAL.has(task.status) && (!latest || task.conversationTurns >= latest.conversationTurns)) latest = task;
    }
    return { turns, latest };
  }

  _handoffPrompt(previous, request, originalPrompt) {
    const latest = typeof previous.result === 'string' ? previous.result : previous.result?.lastMessage ?? previous.result;
    return [
      'Continue the following task in this existing workspace. Inspect its current state before making changes.',
      `Original goal:\n${originalPrompt}`,
      `Most recent result (${previous.status}):\n${typeof latest === 'string' ? latest : JSON.stringify(latest ?? null)}`,
      ...(previous.error ? [`Most recent error:\n${previous.error}`] : []),
      `Current request:\n${request}`,
    ].join('\n\n');
  }

  async continueTask(id, { prompt, freshSession = false } = {}) {
    this._assertOpen();
    const previous = this.tasks.get(id);
    if (!previous) return null;
    if (!TERMINAL.has(previous.status)) throw new Error('Only a finished task can be continued');
    if (prompt != null && (typeof prompt !== 'string' || !prompt.trim())) throw new Error('prompt must be a nonempty string');
    if (typeof prompt === 'string' && prompt.length > MAX_PROMPT_CHARS) throw new Error(`prompt must be at most ${MAX_PROMPT_CHARS} characters`);
    if (typeof freshSession !== 'boolean') throw new Error('freshSession must be a boolean');
    const request = prompt ?? 'Continue working toward the original goal.';
    const progress = this._threadState(previous.threadId, previous.runnerKind || 'codex');
    const resume = !freshSession && previous.threadId && progress.turns < this.maxConversationTurns;
    const originalPrompt = previous.originalPrompt || this.tasks.get(previous.rootTaskId)?.prompt || previous.prompt;
    const handoff = resume ? request : this._handoffPrompt(progress.latest || previous, request, originalPrompt);
    const task = {
      ...clone(previous), id: randomUUID(), prompt: handoff, title: request.trim().split(/\r?\n/, 1)[0].slice(0, 120),
      status: 'queued', createdAt: now(), startedAt: null, finishedAt: null, result: null, error: null, exitCode: null,
      threadId: resume ? previous.threadId : null, conversationTurns: resume ? progress.turns : 0,
      previousTaskId: previous.id, rootTaskId: previous.rootTaskId || previous.id, originalPrompt, continuationPrompt: request,
    };
    this.tasks.set(task.id, task);
    await this._changed(task, 'queued', { previousTaskId: previous.id, freshSession: !resume });
    this._pump();
    return clone(task);
  }

  getTask(id) { return clone(this.tasks.get(id) || null); }

  _assertOpen() {
    if (this.closed) throw new Error('Task engine is closing or closed');
  }

  getEvents(id, after = 0) {
    if (!this.tasks.has(id)) return [];
    const n = Number(after);
    if (!Number.isSafeInteger(n) || n < 0) throw new Error('after must be a nonnegative integer');
    return clone((this.events.get(id) || []).filter(event => event.id > n));
  }

  _nextRunnable() {
    const busyWorkers = new Set(this.active.keys());
    for (const task of this.tasks.values()) {
      if (task.status !== 'queued' || busyWorkers.has(task.workerId)) continue;
      if (this.sharedLocks.has(this._workspaceKey(task))) continue;
      return task;
    }
    return null;
  }

  _lockKey(path) { return process.platform === 'win32' ? path.toLowerCase() : path; }

  _workspaceKey(task) {
    return this._lockKey(task.executionCwd || (task.isolation === 'shared' ? task.cwd : join(this.dataDir, 'worktrees', task.id)));
  }

  _pump() {
    if (this.closed || this._pumping) return;
    this._pumping = true;
    try {
      while (this.active.size < this.maxConcurrency) {
        const task = this._nextRunnable();
        if (!task) break;
        const lockKey = this._workspaceKey(task);
        this.sharedLocks.set(lockKey, task.id);
        this.active.set(task.workerId, { task, controller: new AbortController(), lockKey });
        const slot = this.active.get(task.workerId);
        slot.done = this._run(task, slot).catch(error => this._failTask(task, error));
      }
    } finally { this._pumping = false; }
  }

  async _prepareWorktree(task, signal) {
    if (signal.aborted) throw Object.assign(new Error('Task cancelled'), { code: 'CANCELLED' });
    if (task.isolation === 'shared') { task.executionCwd = task.cwd; return; }
    if (task.executionCwd) {
      if (!await pathExists(task.executionCwd)) throw new Error(`Previous execution workspace is missing: ${task.executionCwd}`);
      return;
    }
    const root = await gitRepositoryRoot(task.cwd);
    const { stdout: dirty } = await git(['-C', root, 'status', '--porcelain', '--untracked-files=all']);
    if (dirty.trim()) throw new Error('Cannot create isolated worktree from a dirty source repository');
    const { stdout: baseOut } = await git(['-C', root, 'rev-parse', 'HEAD']);
    const baseCommit = baseOut.trim();
    const path = join(this.dataDir, 'worktrees', task.id);
    const branch = `araw/${task.id}`;
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await git(['-C', root, 'worktree', 'add', '-b', branch, path, baseCommit]);
    task.branch = branch; task.baseCommit = baseCommit;
    const subdir = relative(root, task.cwd);
    task.executionCwd = subdir && subdir !== '.' ? join(path, subdir) : path;
    await this._changed(task, 'worktree', { branch, baseCommit, executionCwd: task.executionCwd });
  }

  async _run(task, slot) {
    try {
      task.status = 'preparing'; task.startedAt ||= now();
      await this._changed(task, 'preparing');
      await this._prepareWorktree(task, slot.controller.signal);
      if (slot.controller.signal.aborted || TERMINAL.has(task.status)) return;
      if (task.threadId) {
        const progress = this._threadState(task.threadId, task.runnerKind || 'codex');
        task.conversationTurns = progress.turns;
        if (progress.turns >= this.maxConversationTurns) {
          task.prompt = this._handoffPrompt(progress.latest || this.tasks.get(task.previousTaskId) || task, task.continuationPrompt || task.prompt, task.originalPrompt || task.prompt);
          task.threadId = null;
          task.conversationTurns = 0;
          this._recordEvent(task, 'handoff', { reason: 'conversation turn limit' });
        }
      }
      task.status = 'running';
      task.conversationTurns++;
      await this._changed(task, 'running');
      if (slot.controller.signal.aborted || TERMINAL.has(task.status)) return;
      const output = await this.runner({ task: clone(task), cwd: task.executionCwd, prompt: task.prompt, model: task.model, threadId: task.threadId, signal: slot.controller.signal, onEvent: event => {
        if (this.closed) return;
        const value = event?.stream === 'stdout' ? event.value : null;
        const id = task.runnerKind === 'dsh'
          ? (value?.type === 'session' ? value.sessionId : null)
          : task.runnerKind === 'claude'
            ? value?.session_id
            : (value?.type === 'thread.started' ? value.thread_id : null);
        if (typeof id === 'string' && id !== task.threadId) {
          task.threadId = id;
          this._persist().catch(error => this.emit('persistenceError', error));
        }
        this._recordEvent(task, event?.type || 'output', Object.fromEntries(Object.entries(event || {}).filter(([key]) => key !== 'type')));
      }});
      if (task.status === 'cancelled' || task.status === 'interrupted' || slot.controller.signal.aborted) return;
      task.status = 'succeeded'; task.finishedAt = now(); task.exitCode = output?.exitCode ?? 0; task.result = output?.result ?? output ?? null;
      task.threadId = output?.result?.threadId || task.threadId;
      await this._changed(task, 'succeeded', { exitCode: task.exitCode });
    } catch (error) {
      if (task.status === 'cancelled' || task.status === 'interrupted' || (slot.controller.signal.aborted && error?.code === 'CANCELLED')) return;
      await this._failTask(task, error);
    } finally {
      if (this.active.get(task.workerId) === slot) this.active.delete(task.workerId);
      if (this.sharedLocks.get(slot.lockKey) === task.id) this.sharedLocks.delete(slot.lockKey);
      this._pump();
    }
  }

  async _failTask(task, error) {
    if (TERMINAL.has(task.status)) return;
    const failure = asError(error);
    task.threadId = failure.threadId || task.threadId;
    if (failure.result) task.result = failure.result;
    task.status = 'failed'; task.finishedAt = now(); task.error = failure.message; task.exitCode = failure.exitCode ?? null;
    await this._changed(task, 'failed', { error: task.error, exitCode: task.exitCode });
  }

  async cancelTask(id) {
    this._assertOpen();
    const task = this.tasks.get(id);
    if (!task) return null;
    if (TERMINAL.has(task.status)) return clone(task);
    const activeSlot = this.active.get(task.workerId);
    const slot = activeSlot?.task.id === task.id ? activeSlot : null;
    task.status = 'cancelled'; task.finishedAt = now(); task.error = task.error || 'Cancelled by user';
    if (slot) slot.controller.abort();
    await this._changed(task, 'cancelled', { error: task.error });
    if (!slot) this._pump();
    return clone(task);
  }

  async retryTask(id) {
    this._assertOpen();
    const task = this.tasks.get(id);
    if (!task) return null;
    if (!TERMINAL.has(task.status)) throw new Error('Only a finished task can be retried');
    if (this.active.get(task.workerId)?.task.id === task.id) throw new Error('Task is still stopping; retry after its worker is idle');
    task.status = 'queued'; task.startedAt = null; task.finishedAt = null; task.result = null; task.error = null; task.exitCode = null;
    await this._changed(task, 'queued', { retry: true });
    this._pump();
    return clone(task);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const slot of this.active.values()) {
      if (!TERMINAL.has(slot.task.status)) {
        slot.task.status = 'interrupted';
        slot.task.finishedAt = now();
        slot.task.error = 'Interrupted by engine shutdown';
        this._recordEvent(slot.task, 'interrupted', { error: slot.task.error });
      }
      slot.controller.abort();
    }
    const pending = [...this.active.values()].map(slot => slot.done);
    let timeout;
    try {
      await Promise.race([Promise.all(pending), new Promise(resolve => { timeout = setTimeout(resolve, 2000); })]);
    } finally { clearTimeout(timeout); }
    await this._eventWriteChain;
    await this._persist();
  }

  async getHealth() {
    if (this._healthCache && Date.now() - this._healthCache.checkedAt < 30_000) return { ...clone(this._healthCache.value), active: this.active.size };
    let codex = null;
    let codexAvailable = false;
    let codexVersion = null;
    let authenticated = false;
    let error = null;
    try {
      codex = await resolveCodexCommand(this.codexCommand);
      const version = await execFileAsync(codex.file, [...codex.prefix, '--version'], { windowsHide: true, timeout: 8000, maxBuffer: 64 * 1024 });
      codexVersion = String(version.stdout || '').trim().slice(0, 200) || null;
      codexAvailable = true;
      try {
        await execFileAsync(codex.file, [...codex.prefix, 'login', 'status'], { windowsHide: true, timeout: 8000, maxBuffer: 64 * 1024 });
        // `login status` confirms local credentials only, not a live API request.
        // Keep authenticated as a compatibility alias for authConfigured.
        authenticated = true;
      } catch (authError) {
        authenticated = false;
        if (authError.code === 'ETIMEDOUT') error = 'Codex login status check timed out';
      }
    } catch (probeError) {
      error = probeError.code === 'ENOENT'
        ? 'Codex CLI not found; set CODEX_CLI_PATH or pass --codex'
        : `Codex CLI probe failed (${probeError.code || 'error'})`;
    }
    let dshAvailable = false; let dshVersion = null;
    try {
      const dsh = await resolveDshCommand(this.dshCommand);
      const version = await execFileAsync(dsh.file, [...dsh.prefix, '--version'], { windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024 });
      dshVersion = String(version.stdout || '').trim().slice(0, 200) || null; dshAvailable = true;
    } catch { /* Availability only; never launch a model request from the health probe. */ }
    let claudeAvailable = false; let claudeVersion = null;
    try {
      const claude = await resolveClaudeCommand(this.claudeCommand);
      const version = await execFileAsync(claude.file, [...claude.prefix, '--version'], { windowsHide: true, timeout: 8000, maxBuffer: 64 * 1024 });
      claudeVersion = String(version.stdout || '').trim().slice(0, 200) || null; claudeAvailable = true;
    } catch { /* Availability only; never launch a model request from the health probe. */ }
    const value = { initialized: this.initialized, active: this.active.size, maxConcurrency: this.maxConcurrency, maxConversationTurns: this.maxConversationTurns, codex: codex ? `${codex.file} ${codex.prefix.join(' ')}`.trim() : null, codexAvailable, codexVersion, authConfigured: authenticated, authenticated, error, dshAvailable, dshVersion, claudeAvailable, claudeVersion };
    this._healthCache = { checkedAt: Date.now(), value };
    return clone(value);
  }
}

export default TaskEngine;
