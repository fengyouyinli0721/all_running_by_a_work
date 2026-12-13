import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const appSource = await readFile(new URL('../web/app.mjs', import.meta.url), 'utf8');
const htmlSource = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');

class FakeNode {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.options = [];
    this.listeners = new Map();
    this.dataset = {};
    this.className = '';
    this.classList = { add: (...names) => { this.classes ??= new Set(); names.forEach(name => this.classes.add(name)); } };
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.title = '';
    this._textContent = '';
    this.innerHTMLWrites = 0;
  }
  set textContent(value) { this._textContent = String(value); this.children = []; }
  get textContent() { return this._textContent + this.children.map(child => child.textContent).join(''); }
  set innerHTML(value) { this.innerHTMLWrites++; this._innerHTML = String(value); }
  get innerHTML() { return this._innerHTML || ''; }
  addEventListener(type, handler) {
    const handlers = this.listeners.get(type) || [];
    handlers.push(handler); this.listeners.set(type, handlers);
  }
  dispatch(type, event = {}) { for (const handler of this.listeners.get(type) || []) handler(event); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; this.options = this.tagName === 'SELECT' ? nodes : this.options; }
  scrollIntoView() {}
  closest(selector) { return selector === '[data-action]' && this.dataset.action ? this : null; }
}

class FakeOption extends FakeNode {
  constructor(text, value) { super('option'); this.textContent = text; this.value = value; }
}

const tick = () => new Promise(resolve => setImmediate(resolve));
async function waitFor(predicate) {
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await tick();
  }
  throw new Error('timed out waiting for dashboard state');
}

function makeBackend(tasks = []) {
  return {
    state: { tasks, workers: [{ id: 'worker-1', status: 'idle', taskId: null }], settings: { maxConversationTurns: 90 }, agents: [
      { id: 'codex-main', name: 'Codex', kind: 'codex', description: 'Codex CLI worker', model: null, workerId: null, enabled: true },
      { id: 'dsh-host', name: 'DSH', kind: 'dsh', description: 'DSH host integration', model: null, workerId: null, enabled: true },
    ] },
    controllers: [],
    requests: [],
    nextTask: null,
    continueGate: null,
    agentFailures: new Set(),
    taskCreationError: null,
    taskCounter: 0,
    directoryChoice: null,
    directoryError: null,
    directoryGate: null,
    signalTimeouts: [],
  };
}

function response(value, ok = true) { return { ok, status: ok ? 200 : 500, json: async () => value }; }

function bootDashboard(backend, { search = '', hash = '#token=test-token', storageData = new Map(), open = () => null } = {}) {
  const nodes = new Map();
  for (const match of htmlSource.matchAll(/<([a-z]+)[^>]*\bid="([^"]+)"/g)) nodes.set(match[2], new FakeNode(match[1]));
  const documentListeners = new Map();
  const windowListeners = new Map();
  const timers = new Map();
  let timerId = 0;
  let currentUrl = new URL(`http://127.0.0.1/${search}${hash}`);
  const location = {};
  for (const key of ['href', 'origin', 'pathname', 'search', 'hash']) Object.defineProperty(location, key, { get: () => currentUrl[key] });
  const document = {
    getElementById(id) { if (!nodes.has(id)) nodes.set(id, new FakeNode(id === 'worker' || id === 'worker-filter' ? 'select' : 'div')); return nodes.get(id); },
    createElement: tag => new FakeNode(tag),
    addEventListener(type, handler) { documentListeners.set(type, handler); },
  };
  const window = {
    location,
    open,
    addEventListener(type, handler) { windowListeners.set(type, handler); },
  };
  const sessionStorage = {
    getItem(key) { return storageData.has(key) ? storageData.get(key) : null; },
    setItem(key, value) { storageData.set(key, String(value)); },
    removeItem(key) { storageData.delete(key); },
  };
  const history = { replaceState(_state, _title, url) { currentUrl = new URL(url, currentUrl); } };
  const encoder = new TextEncoder();
  const timersApi = {
    setTimeout(callback, delay) { const id = ++timerId; timers.set(id, { callback, delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  const fetch = async (path, options = {}) => {
    backend.requests.push({ path, options });
    if (path === '/api/events') {
      const stream = new ReadableStream({ start(controller) { backend.controllers.push(controller); } });
      return { ok: true, status: 200, body: stream };
    }
    if (path === '/api/state') return response(structuredClone(backend.state));
    if (path === '/api/agents' && options.method === 'POST') {
      const agent = { id: `agent-${backend.taskCounter + 1}`, ...JSON.parse(options.body) };
      backend.state.agents.push(agent);
      return response(agent);
    }
    if (path === '/api/agents') return response({ agents: structuredClone(backend.state.agents) });
    if (path === '/api/health') return response({ codexAvailable: true, codexVersion: 'test', authConfigured: true, dshAvailable: true, claudeAvailable: true, claudeVersion: 'test' });
    if (path === '/api/browse-directory') {
      if (backend.directoryGate) return backend.directoryGate;
      if (backend.directoryError) return response({ error: backend.directoryError }, false);
      return response(backend.directoryChoice ? { path: backend.directoryChoice, cancelled: false } : { path: null, cancelled: true });
    }
    if (/\/events\?/.test(path)) return response([]);
    if (path.endsWith('/continue') && backend.continueGate) return backend.continueGate;
    if (path.endsWith('/continue')) {
      if (backend.nextTask) backend.state.tasks.push(backend.nextTask);
      return response({ task: backend.nextTask });
    }
    if (path.endsWith('/cancel') || path.endsWith('/retry')) return response({});
    if (path.endsWith('/delegate')) {
      const parentId = path.split('/')[3];
      const parent = backend.state.tasks.find(task => task.id === parentId);
      const payload = JSON.parse(options.body || '{}');
      const results = payload.tasks.map(item => {
        if (backend.agentFailures.has(item.agentId)) return { ok: false, error: `Agent ${item.agentId} failed` };
        const task = { ...item, id: `submitted-${++backend.taskCounter}`, status: 'queued', parentTaskId: parentId, orchestrationId: parent.orchestrationId || parentId, orchestrationRole: 'worker', windowIndex: (parent.windowIndex || 1) + backend.taskCounter };
        backend.state.tasks.push(task); return { ok: true, task };
      });
      return response({ results });
    }
    if (path === '/api/tasks') {
      const payload = JSON.parse(options.body || '{}');
      if (backend.taskCreationError) return response({ error: backend.taskCreationError }, false);
      if (backend.agentFailures.has(payload.agentId)) return response({ error: `Agent ${payload.agentId} failed` }, false);
      const task = { ...payload, id: `submitted-${++backend.taskCounter}`, status: 'queued' };
      backend.state.tasks.push(task);
      return response(task);
    }
    throw new Error(`unexpected dashboard request: ${path}`);
  };
  const context = {
    document, window, location, history, sessionStorage, fetch,
    URL, URLSearchParams, Option: FakeOption, AbortSignal: { timeout(ms) { backend.signalTimeouts.push(ms); return AbortSignal.timeout(ms); } }, AbortController,
    TextDecoder, TextEncoder, ReadableStream, structuredClone,
    navigator: { clipboard: { writeText: async () => {} } },
    requestAnimationFrame(callback) { callback(); return 1; },
    setTimeout: timersApi.setTimeout, clearTimeout: timersApi.clearTimeout,
    console,
  };
  vm.runInNewContext(appSource, context, { filename: 'web/app.mjs' });
  return {
    nodes, storageData, timers, backend, location,
    async flush() { await tick(); await tick(); },
    async fireTimer(delay) {
      const pair = [...timers].find(([, timer]) => timer.delay === delay);
      assert.ok(pair, `expected timer with ${delay}ms delay`);
      timers.delete(pair[0]); pair[1].callback(); await tick();
    },
    sendFrame(controller, type, value) { controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify(value)}\n\n`)); },
    click(action, id = '') {
      const target = new FakeNode('button'); target.dataset = { action, id };
      documentListeners.get('click')({ target: { closest: selector => target.closest(selector) } });
      return target;
    },
    dispose() {
      windowListeners.get('pagehide')?.();
      for (const controller of backend.controllers) { try { controller.close(); } catch {} }
      timers.clear();
    },
  };
}

test('renders task/model content as text and strips the access token from the address bar', async t => {
  const task = { id: 'unsafe', status: 'succeeded', title: '<img src=x onerror=alert(1)>', prompt: '<script>prompt()</script>', result: { lastMessage: '<script>result()</script>' }, threadId: 'thread-1' };
  const backend = makeBackend([task]);
  const app = bootDashboard(backend, { search: '?task=unsafe' });
  t.after(() => app.dispose());
  await waitFor(() => app.nodes.get('detail-output')?.textContent.includes('<script>result()'));
  assert.equal(app.nodes.get('detail-output').textContent, '<script>result()</script>');
  assert.equal(app.nodes.get('detail-prompt').textContent, '<script>prompt()</script>');
  const descendants = node => [node, ...node.children.flatMap(descendants)];
  const rendered = [...app.nodes.values()].flatMap(descendants);
  assert.equal(rendered.reduce((count, node) => count + node.innerHTMLWrites, 0), 0);
  assert.ok(!rendered.some(node => node.tagName === 'SCRIPT' || node.tagName === 'IMG'));
  assert.equal(app.location.hash, '');
  assert.equal(app.storageData.get('araw.token'), 'test-token');
});

test('separate windows render shared server updates while keeping drafts in their own session storage', async t => {
  const backend = makeBackend([{ id: 'shared', status: 'running', title: 'Shared task', prompt: 'work', threadId: 'thread-1' }]);
  const first = bootDashboard(backend);
  const secondStorage = new Map([['araw.draft', JSON.stringify({ title: 'second draft', cwd: 'C:\\repo-b', prompt: 'keep separate', shared: false })]]);
  const second = bootDashboard(backend, { storageData: secondStorage });
  t.after(() => { first.dispose(); second.dispose(); });
  await waitFor(() => backend.controllers.length === 2);

  first.nodes.get('title').value = 'first draft';
  first.nodes.get('prompt').value = 'window one';
  first.nodes.get('task-form').dispatch('input');
  assert.equal(JSON.parse(first.storageData.get('araw.draft')).prompt, 'window one');
  assert.equal(second.nodes.get('prompt').value, 'keep separate');

  const updated = structuredClone(backend.state);
  updated.tasks[0].status = 'succeeded';
  first.sendFrame(backend.controllers[0], 'state', updated);
  second.sendFrame(backend.controllers[1], 'state', updated);
  await waitFor(() => first.nodes.get('tasks').textContent.includes('完成') && second.nodes.get('tasks').textContent.includes('完成'));
  assert.equal(JSON.parse(first.storageData.get('araw.draft')).prompt, 'window one');
  assert.equal(JSON.parse(second.storageData.get('araw.draft')).prompt, 'keep separate');
});

test('parses split SSE frames and reconnects after a dropped stream', async t => {
  const backend = makeBackend([{ id: 'streamed', status: 'running', title: '中文任务', prompt: 'work', threadId: 'thread-2' }]);
  const app = bootDashboard(backend);
  t.after(() => app.dispose());
  await waitFor(() => backend.controllers.length === 1);
  const controller = backend.controllers[0];
  const next = structuredClone(backend.state);
  next.tasks[0].status = 'succeeded';
  const frame = new TextEncoder().encode(`event: state\r\ndata: ${JSON.stringify(next)}\r\n\r\n`);
  const split = frame.findIndex(byte => byte >= 0xe0) + 1;
  controller.enqueue(frame.slice(0, split));
  controller.enqueue(frame.slice(split, -1));
  controller.enqueue(frame.slice(-1));
  app.sendFrame(controller, 'task-event', { id: 1, type: 'output', taskId: 'streamed', value: { item: { type: 'agent_message', text: 'streamed output' } } });
  await waitFor(() => app.nodes.get('tasks').textContent.includes('streamed output'));
  assert.ok(app.nodes.get('tasks').textContent.includes('完成'));
  assert.ok(app.nodes.get('tasks').textContent.includes('中文任务'));

  controller.close();
  await waitFor(() => [...app.timers.values()].some(timer => timer.delay === 1000));
  await app.fireTimer(1000);
  await waitFor(() => backend.controllers.length === 2);
  assert.ok(app.nodes.get('health').textContent.includes('实时已连接'));
});

test('popup blocking exposes an in-page fallback and selects the requested task', async t => {
  const backend = makeBackend([{ id: 'popup-task', status: 'succeeded', title: 'Popup task', prompt: 'done', result: { lastMessage: 'ok' } }]);
  const app = bootDashboard(backend, { open: () => null });
  t.after(() => app.dispose());
  await waitFor(() => app.nodes.get('tasks').textContent.includes('Popup task'));
  app.click('open-task', 'popup-task');
  assert.equal(app.nodes.get('popup-fallback').hidden, false);
  assert.match(app.nodes.get('notice').textContent, /拦截/);
  app.nodes.get('popup-fallback').onclick();
  await app.flush();
  assert.equal(new URL(app.location.href).searchParams.get('task'), 'popup-task');
  assert.equal(app.nodes.get('task-detail').hidden, false);
  assert.equal(app.nodes.get('popup-fallback').hidden, true);
});

test('live updates retain the selected continuation field and draft without replacing the input', async t => {
  const task = { id: 'editing', status: 'succeeded', title: 'Editing', prompt: 'work', threadId: 'thread-edit', conversationTurns: 1 };
  const backend = makeBackend([task]);
  const app = bootDashboard(backend, { search: '?task=editing' });
  t.after(() => app.dispose());
  await waitFor(() => app.nodes.get('detail-title').textContent === 'Editing');
  const prompt = app.nodes.get('followup-prompt');
  prompt.value = 'draft under edit';
  prompt.dispatch('input');
  const updated = structuredClone(backend.state);
  updated.tasks[0].result = { lastMessage: 'updated result' };
  app.sendFrame(backend.controllers[0], 'state', updated);
  await waitFor(() => app.nodes.get('detail-output').textContent === 'updated result');
  assert.equal(app.nodes.get('followup-prompt'), prompt);
  assert.equal(prompt.value, 'draft under edit');
  assert.deepEqual(JSON.parse(app.storageData.get('araw.followup:editing')), { prompt: 'draft under edit', freshSession: false });
});

test('continuation preserves edits made while the request is pending and sends the original options', async t => {
  const task = { id: 'root-task', status: 'succeeded', title: 'Root', prompt: 'original objective', threadId: 'thread-3', conversationTurns: 2, result: { lastMessage: 'partial' } };
  const backend = makeBackend([task]);
  backend.nextTask = { id: 'continued-task', status: 'queued', previousTaskId: task.id, rootTaskId: task.id, threadId: task.threadId, prompt: 'continue work' };
  let resolveContinue;
  backend.continueGate = new Promise(resolve => { resolveContinue = resolve; });
  const app = bootDashboard(backend, { search: '?task=root-task' });
  t.after(() => app.dispose());
  await waitFor(() => app.nodes.get('detail-title')?.textContent === 'Root');
  const prompt = app.nodes.get('followup-prompt');
  prompt.value = 'continue current thread';
  app.nodes.get('fresh-session').checked = true;
  prompt.dispatch('input');
  app.nodes.get('fresh-session').dispatch('change');
  const submitted = app.nodes.get('continue-form').onsubmit({ preventDefault() {} });
  await waitFor(() => backend.requests.some(request => request.path.endsWith('/continue')));

  prompt.value = 'edited while pending';
  prompt.dispatch('input');
  resolveContinue(response({ task: backend.nextTask }));
  await submitted;

  const request = backend.requests.find(item => item.path.endsWith('/continue'));
  assert.equal(request.path, '/api/tasks/root-task/continue');
  assert.deepEqual(JSON.parse(request.options.body), { prompt: 'continue current thread', freshSession: true });
  assert.deepEqual(JSON.parse(app.storageData.get('araw.followup:root-task')), { prompt: 'edited while pending', freshSession: true });
  assert.equal(new URL(app.location.href).searchParams.get('task'), 'continued-task');
});

test('submits one selected leader and gives it a distinct-task plan for selected Codex and DSH agents', async t => {
  const backend = makeBackend([]);
  const storageData = new Map([['araw.draft', JSON.stringify({ version: 2, agentIds: ['codex-main', 'dsh-host'], leadAgentId: 'codex-main', windowCount: '2', shared: true })]]);
  const app = bootDashboard(backend, { storageData });
  t.after(() => app.dispose());
  await waitFor(() => app.nodes.get('agents').textContent.includes('Codex') && app.nodes.get('agents').textContent.includes('DSH'));
  app.nodes.get('cwd').value = 'C:\\projects\\demo';
  app.nodes.get('prompt').value = 'run the focused tests';
  app.nodes.get('window-count').value = '2';
  await app.nodes.get('task-form').onsubmit({ preventDefault() {} });
  const taskRequests = backend.requests.filter(request => request.path === '/api/tasks');
  assert.equal(taskRequests.length, 1);
  const leader = JSON.parse(taskRequests[0].options.body);
  assert.equal(leader.agentId, 'codex-main');
  assert.equal(leader.orchestrationRole, 'leader');
  assert.match(leader.prompt, /2 total windows/);
  assert.match(leader.prompt, /exactly 1 distinct/);
  assert.match(leader.prompt, /codex-main, dsh-host/);
  assert.match(app.nodes.get('form-status').textContent, /Codex 主控窗口已提交/);
});

test('creates the chosen DSH leader and asks it to dispatch a four-window team with distinct subtasks', async t => {
  const backend = makeBackend([]);
  const app = bootDashboard(backend);
  t.after(() => app.dispose());
  await waitFor(() => app.nodes.get('lead-agent').options.length === 2);
  app.nodes.get('cwd').value = 'C:\\projects\\multi';
  app.nodes.get('prompt').value = 'work together on the project';
  app.nodes.get('window-count').value = '4';
  app.nodes.get('lead-agent').value = 'dsh-host';
  app.nodes.get('lead-agent').onchange();
  await app.nodes.get('task-form').onsubmit({ preventDefault() {} });
  const bodies = backend.requests.filter(request => request.path === '/api/tasks').map(request => JSON.parse(request.options.body));
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].agentId, 'dsh-host');
  assert.equal(bodies[0].orchestrationRole, 'leader');
  assert.equal(bodies[0].parentTaskId, undefined);
  assert.equal(bodies[0].windowIndex, 1);
  assert.match(bodies[0].prompt, /4 total windows/);
  assert.match(bodies[0].prompt, /exactly 3 distinct/);
  assert.match(bodies[0].prompt, /codex-main, dsh-host/);
  assert.equal(new URL(app.location.href).searchParams.get('task'), 'submitted-1');
  assert.match(app.nodes.get('form-status').textContent, /DSH 主控窗口已提交/);
  assert.equal(app.nodes.get('delegation-count').textContent, '0 个子窗口');
});

test('shows actionable worktree errors and keeps the task draft', async t => {
  const backend = makeBackend([]);
  backend.taskCreationError = '默认独立 worktree 需要选择 Git 仓库内的目录；请选择实际仓库目录，或勾选“共享原目录”。';
  const app = bootDashboard(backend);
  t.after(() => app.dispose());
  await waitFor(() => app.nodes.get('agents').textContent.includes('Codex'));
  app.nodes.get('cwd').value = 'C:\\Users\\me\\parent-folder';
  app.nodes.get('prompt').value = 'inspect the project';
  app.nodes.get('shared').checked = false;
  await app.nodes.get('task-form').onsubmit({ preventDefault() {} });
  assert.match(app.nodes.get('form-status').textContent, /需要选择 Git 仓库内的目录/);
  assert.equal(app.nodes.get('prompt').value, 'inspect the project');
  assert.equal(app.nodes.get('cwd').value, 'C:\\Users\\me\\parent-folder');
  assert.equal(backend.state.tasks.length, 0);
});

test('a controller delegates multiple child windows, inherits its project and exposes child details', async t => {
  const parent = { id: 'commander', status: 'running', title: 'Commander', cwd: 'C:\\projects\\parent', prompt: 'coordinate work', agentId: 'codex-main', orchestrationId: 'group-test', orchestrationRole: 'leader', windowIndex: 1 };
  const backend = makeBackend([parent]);
  const app = bootDashboard(backend, { search: '?task=commander' });
  t.after(() => app.dispose());
  await waitFor(() => app.nodes.get('detail-title').textContent === 'Commander');
  app.nodes.get('delegate-prompt').value = 'check the integration edge cases';
  app.nodes.get('delegate-window-count').value = '2';
  app.nodes.get('delegate-agent-picker').dispatch('change', { target: { value: 'dsh-host', checked: true } });
  await app.nodes.get('delegate-form').onsubmit({ preventDefault() {} });
  const request = backend.requests.find(request => request.path === '/api/tasks/commander/delegate');
  assert.ok(request);
  const body = JSON.parse(request.options.body);
  assert.deepEqual(body.tasks.map(task => task.agentId), ['codex-main', 'dsh-host']);
  assert.ok(body.tasks.every(task => task.cwd === parent.cwd && task.prompt === 'check the integration edge cases' && task.isolation === 'worktree'));
  assert.match(app.nodes.get('delegate-status').textContent, /2 \/ 2/);
  assert.equal(app.nodes.get('delegation-count').textContent, '2 个子窗口');
  const child = backend.state.tasks.find(task => task.parentTaskId === parent.id);
  app.click('select-task', child.id);
  await app.flush();
  assert.equal(new URL(app.location.href).searchParams.get('task'), child.id);
  assert.match(app.nodes.get('detail-prompt').textContent, /integration edge cases/);
});

test('collapses continuation history to one current child per orchestration window', async t => {
  const parent = { id: 'commander', status: 'running', title: 'Commander', cwd: 'C:\\projects\\parent', orchestrationId: 'group-test', orchestrationRole: 'leader', windowIndex: 1 };
  const child = { id: 'child-1', status: 'succeeded', title: 'Check edge cases', cwd: parent.cwd, parentTaskId: parent.id, orchestrationId: 'group-test', orchestrationRole: 'worker', windowIndex: 2, createdAt: '2026-12-12T00:00:00.000Z' };
  const continuation = { ...child, id: 'child-2', previousTaskId: child.id, status: 'running', createdAt: '2026-12-12T00:01:00.000Z' };
  const app = bootDashboard(makeBackend([parent, child, continuation]), { search: '?task=commander' });
  t.after(() => app.dispose());
  await waitFor(() => app.nodes.get('detail-title').textContent === 'Commander');
  assert.equal(app.nodes.get('delegation-count').textContent, '1 个子窗口');
  assert.match(app.nodes.get('child-tasks').textContent, /child-2|Check edge cases/);
});

test('shows Claude Code as a selectable leader and routes tasks to its backend', async t => {
  const backend = makeBackend([]);
  backend.state.agents.push({ id: 'claude-code', name: 'Claude Code', kind: 'claude', description: 'Claude CLI worker', model: null, workerId: null, enabled: true });
  const storageData = new Map([['araw.draft', JSON.stringify({ agentIds: ['claude-code'], leadAgentId: 'claude-code' })]]);
  const app = bootDashboard(backend, { storageData });
  t.after(() => app.dispose());
  await waitFor(() => app.nodes.get('lead-agent').options.length === 3 && app.nodes.get('claude-health').textContent.includes('Claude Code test'));
  assert.equal(app.nodes.get('lead-agent').value, 'claude-code');
  assert.match(app.nodes.get('agents').textContent, /Claude Code/);
  app.nodes.get('cwd').value = 'C:\\projects\\claude';
  app.nodes.get('prompt').value = 'review the API change';
  app.nodes.get('window-count').value = '1';
  await app.nodes.get('task-form').onsubmit({ preventDefault() {} });
  const request = backend.requests.find(item => item.path === '/api/tasks');
  assert.ok(request);
  const payload = JSON.parse(request.options.body);
  assert.equal(payload.agentId, 'claude-code');
  assert.equal(payload.orchestrationRole, 'leader');
  assert.equal(payload.cwd, 'C:\\projects\\claude');
});

test('defaults to one Claude Code window working directly in an ordinary folder', async t => {
  const backend = makeBackend([]);
  backend.state.agents.push({ id: 'claude-code', name: 'Claude Code', kind: 'claude', description: 'Claude CLI worker', enabled: true });
  const app = bootDashboard(backend);
  t.after(() => app.dispose());
  await waitFor(() => app.nodes.get('lead-agent').options.length === 3);
  assert.equal(app.nodes.get('lead-agent').value, 'claude-code');
  assert.equal(app.nodes.get('window-count').value, '1');
  assert.equal(app.nodes.get('shared').checked, true);
  assert.deepEqual(app.nodes.get('agent-picker').children.filter(label => label.children[0]?.checked).map(label => label.children[0].value), ['claude-code']);
  app.nodes.get('cwd').value = 'C:\\Users\\me\\ordinary-folder';
  app.nodes.get('prompt').value = '检查项目并修复启动时报错';
  await app.nodes.get('task-form').onsubmit({ preventDefault() {} });
  const request = backend.requests.find(item => item.path === '/api/tasks');
  assert.ok(request);
  const payload = JSON.parse(request.options.body);
  assert.equal(payload.agentId, 'claude-code');
  assert.equal(payload.isolation, 'shared');
  assert.equal(payload.cwd, 'C:\\Users\\me\\ordinary-folder');
});

test('migrates an older saved draft to the direct single-agent quick start', async t => {
  const backend = makeBackend([]);
  backend.state.agents.push({ id: 'claude-code', name: 'Claude Code', kind: 'claude', description: 'Claude CLI worker', enabled: true });
  const storageData = new Map([['araw.draft', JSON.stringify({ title: 'Old title', cwd: 'C:\\projects\\old', prompt: 'Old request', agentIds: ['codex-main', 'dsh-host'], leadAgentId: 'codex-main', windowCount: '2', shared: false })]]);
  const app = bootDashboard(backend, { storageData });
  t.after(() => app.dispose());
  await waitFor(() => app.nodes.get('lead-agent').options.length === 3);
  const draft = JSON.parse(storageData.get('araw.draft'));
  assert.equal(draft.version, 2);
  assert.deepEqual(draft.agentIds, []);
  assert.equal(draft.windowCount, '1');
  assert.equal(draft.shared, true);
  assert.equal(app.nodes.get('lead-agent').value, 'claude-code');
  assert.equal(app.nodes.get('cwd').value, 'C:\\projects\\old');
  assert.equal(app.nodes.get('prompt').value, 'Old request');
});

test('adds a Claude Code agent through the channel picker and allows its model setting', async t => {
  const backend = makeBackend([]);
  const app = bootDashboard(backend);
  t.after(() => app.dispose());
  await waitFor(() => app.nodes.get('agents').textContent.includes('Codex'));
  app.nodes.get('add-agent').onclick();
  app.nodes.get('agent-name').value = 'Claude Reviewer';
  app.nodes.get('agent-channel').value = 'claude';
  app.nodes.get('agent-channel').onchange();
  assert.equal(app.nodes.get('agent-model').disabled, false);
  app.nodes.get('agent-model').value = 'claude-sonnet-configured';
  await app.nodes.get('agent-form').onsubmit({ preventDefault() {} });
  assert.ok(backend.state.agents.some(agent => agent.kind === 'claude' && agent.name === 'Claude Reviewer' && agent.model === 'claude-sonnet-configured'));
  assert.match(app.nodes.get('agents').textContent, /Claude Reviewer/);
});

test('directory picker accepts a selected folder and saves it in this window draft', async t => {
  const backend = makeBackend([]);
  backend.directoryChoice = 'C:\\Users\\me\\selected project';
  const app = bootDashboard(backend);
  t.after(() => app.dispose());
  await waitFor(() => app.nodes.get('health').textContent.includes('实时已连接'));
  app.nodes.get('cwd').value = 'C:\\Users\\me\\old project';
  app.nodes.get('shared').checked = false;
  await app.nodes.get('browse-directory').onclick();
  const request = backend.requests.find(item => item.path === '/api/browse-directory');
  assert.ok(request);
  assert.deepEqual(JSON.parse(request.options.body), { initialDirectory: 'C:\\Users\\me\\old project' });
  assert.ok(request.options.signal instanceof AbortSignal);
  assert.ok(backend.signalTimeouts.includes(10 * 60 * 1000));
  assert.equal(app.nodes.get('browse-directory').disabled, false);
  assert.equal(app.nodes.get('cwd').value, backend.directoryChoice);
  assert.match(app.nodes.get('directory-status').textContent, /已选择/);
  assert.equal(app.nodes.get('shared').checked, true);
  assert.equal(JSON.parse(app.storageData.get('araw.draft')).cwd, backend.directoryChoice);
});

test('directory picker cancellation and errors keep the prior working directory', async t => {
  const backend = makeBackend([]);
  const app = bootDashboard(backend);
  t.after(() => app.dispose());
  await waitFor(() => app.nodes.get('health').textContent.includes('实时已连接'));
  app.nodes.get('cwd').value = 'C:\\Users\\me\\keep this';
  await app.nodes.get('browse-directory').onclick();
  assert.equal(app.nodes.get('cwd').value, 'C:\\Users\\me\\keep this');
  assert.match(app.nodes.get('directory-status').textContent, /已取消/);
  backend.directoryError = 'PowerShell is unavailable';
  await app.nodes.get('browse-directory').onclick();
  assert.equal(app.nodes.get('cwd').value, 'C:\\Users\\me\\keep this');
  assert.match(app.nodes.get('directory-status').textContent, /PowerShell is unavailable/);
  assert.match(app.nodes.get('directory-status').textContent, /原工作目录已保留/);
});

test('directory picker cannot open a second native dialog while a selection is pending', async t => {
  const backend = makeBackend([]);
  let resolvePicker;
  backend.directoryGate = new Promise(resolve => { resolvePicker = resolve; });
  const app = bootDashboard(backend);
  t.after(() => app.dispose());
  await waitFor(() => app.nodes.get('health').textContent.includes('实时已连接'));
  const firstSelection = app.nodes.get('browse-directory').onclick();
  assert.equal(app.nodes.get('browse-directory').disabled, true);
  await app.nodes.get('browse-directory').onclick();
  assert.equal(backend.requests.filter(item => item.path === '/api/browse-directory').length, 1);
  resolvePicker(response({ path: 'C:\\selected once', cancelled: false }));
  await firstSelection;
  assert.equal(app.nodes.get('browse-directory').disabled, false);
  assert.equal(app.nodes.get('cwd').value, 'C:\\selected once');
});
