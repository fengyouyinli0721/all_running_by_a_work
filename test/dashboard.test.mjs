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
    if (path === '/api/agents') return response({ agents: structuredClone(backend.state.agents) });
    if (path === '/api/health') return response({ codexAvailable: true, codexVersion: 'test', authConfigured: true });
    if (/\/events\?/.test(path)) return response([]);
    if (path.endsWith('/continue') && backend.continueGate) return backend.continueGate;
    if (path.endsWith('/continue')) {
      if (backend.nextTask) backend.state.tasks.push(backend.nextTask);
      return response({ task: backend.nextTask });
    }
    if (path.endsWith('/cancel') || path.endsWith('/retry')) return response({});
    if (path === '/api/tasks') {
      const payload = JSON.parse(options.body || '{}');
      if (backend.agentFailures.has(payload.agentId)) return response({ error: `Agent ${payload.agentId} failed` }, false);
      const task = { id: `submitted-${payload.agentId}`, status: 'queued', agentId: payload.agentId, prompt: payload.prompt, title: payload.title };
      return response(task);
    }
    throw new Error(`unexpected dashboard request: ${path}`);
  };
  const context = {
    document, window, location, history, sessionStorage, fetch,
    URL, URLSearchParams, Option: FakeOption, AbortSignal, AbortController,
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

test('fans one command out to selected Codex and DSH agents and reports partial failure per agent', async t => {
  const backend = makeBackend([]);
  backend.agentFailures.add('dsh-host');
  const app = bootDashboard(backend);
  t.after(() => app.dispose());
  await waitFor(() => app.nodes.get('agents').textContent.includes('Codex') && app.nodes.get('agents').textContent.includes('DSH'));
  app.nodes.get('cwd').value = 'C:\\projects\\demo';
  app.nodes.get('prompt').value = 'run the focused tests';
  await app.nodes.get('task-form').onsubmit({ preventDefault() {} });
  const taskRequests = backend.requests.filter(request => request.path === '/api/tasks');
  assert.equal(taskRequests.length, 2);
  assert.deepEqual(taskRequests.map(request => JSON.parse(request.options.body).agentId).sort(), ['codex-main', 'dsh-host']);
  assert.match(app.nodes.get('dispatch-results').textContent, /Codex/);
  assert.match(app.nodes.get('dispatch-results').textContent, /Agent dsh-host failed/);
  assert.match(app.nodes.get('form-status').textContent, /1 \/ 2/);
});
