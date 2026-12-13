import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { startBridge } from '../../src/server.mjs';
import { apply, buildTaskTools, inject } from '../index.js';

const temp = () => mkdtemp(join(tmpdir(), 'araw-plugin-'));
const waitFor = async fn => {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) { const value = await fn(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 20)); }
  throw new Error('timed out');
};
const toolNames = ['araw_status', 'araw_submit', 'araw_task', 'araw_delegate', 'araw_continue', 'araw_cancel', 'araw_retry'];
const toolsFor = dataDir => Object.fromEntries(buildTaskTools({ dataDir }).map(tool => [tool.name, tool]));
const assertJson = value => assert.deepEqual(value, JSON.parse(JSON.stringify(value)));

async function mockBridge(handler) {
  const dataDir = await temp();
  const token = 'a'.repeat(64);
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const request = { path: req.url, method: req.method, body: raw ? JSON.parse(raw) : undefined };
    requests.push(request);
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    await handler(request, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  await writeFile(join(dataDir, 'bridge.json'), JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, token }));
  return { dataDir, token, requests, tools: toolsFor(dataDir), async close() {
    const closed = new Promise(resolve => server.close(resolve)); server.closeAllConnections(); await closed;
    await rm(dataDir, { recursive: true, force: true });
  } };
}
const reply = (res, payload, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); };

test('bundle installation metadata exports both locales, detail document, icon, and patch', async () => {
  const resource = path => new URL(`../${path}`, import.meta.url);
  const pkg = JSON.parse(await readFile(resource('package.json'), 'utf8'));
  assert.equal(pkg.engines.dsh, '>=0.2.2-rc.5');
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json');
  assert.equal(pkg.exports['./icon'], './icon.svg');
  assert.ok(!pkg.dependencies);
  assert.ok(!pkg.scripts.install && !pkg.scripts.postinstall);
  for (const locale of ['en', 'zh']) {
    const { meta } = JSON.parse(await readFile(resource(`locale/${locale}.json`), 'utf8'));
    assert.ok(meta.title && meta.description);
    assert.ok((await stat(resource(meta.detail))).size < 1024 * 1024);
  }
  for (const file of ['index.js', 'cordis.patch.yml', 'icon.svg']) assert.ok((await stat(resource(file))).isFile());
  assert.ok((await stat(resource('icon.svg'))).size < 256 * 1024);
});

test('registers all seven tools through the declared service and disposes them', () => {
  assert.deepEqual(inject, ['tools']);
  const registered = new Map(); let cleanup;
  const ctx = { tools: { register(def) {
    assert.equal(typeof def.output.render, 'function');
    registered.set(def.name, def); return () => registered.delete(def.name);
  } }, effect(fn) { cleanup = fn(); return cleanup; } };
  apply(ctx, { dataDir: '/unused' });
  assert.deepEqual([...registered.keys()], toolNames);
  cleanup(); cleanup(); assert.equal(registered.size, 0);
});

test('registration failure is visible and rolls back previously registered tools', () => {
  const registered = new Set();
  const ctx = { tools: { register(def) {
    if (def.name === 'araw_task') throw new Error('registry rejected definition');
    registered.add(def.name); return () => registered.delete(def.name);
  } }, effect(fn) { return fn(); } };
  assert.throws(() => apply(ctx), /registry rejected/);
  assert.equal(registered.size, 0);
});

test('continuation unwraps {task}, defaults freshSession false, and supports a fresh handoff', async () => {
  const task = { id: 'next-1', threadId: 'thread-1', previousTaskId: 'old-1', rootTaskId: 'old-1', conversationTurns: 2 };
  const bridge = await mockBridge((_req, res) => reply(res, { task }));
  try {
    const resumed = await bridge.tools.araw_continue.execute({ taskId: 'old-1', prompt: 'review your result' });
    assert.deepEqual(resumed, { ok: true, task });
    assert.deepEqual(bridge.requests[0], { path: '/api/tasks/old-1/continue', method: 'POST', body: { prompt: 'review your result', freshSession: false } });
    const handoff = await bridge.tools.araw_continue.execute({ taskId: 'old-1', prompt: 'implement the next step', freshSession: true });
    assert.deepEqual(handoff.task, task);
    assert.equal(bridge.requests[1].body.freshSession, true);
    assertJson(resumed);
    assert.ok(!JSON.stringify(resumed).includes(bridge.token));
  } finally { await bridge.close(); }
});

test('continue reports conflicts and incompatible service responses without wrapping twice', async () => {
  let mode = 'conflict';
  const bridge = await mockBridge((_req, res) => mode === 'conflict'
    ? reply(res, { error: 'Task is still running' }, 409) : reply(res, { id: 'legacy' }));
  try {
    assert.deepEqual(await bridge.tools.araw_continue.execute({ taskId: 'busy', prompt: 'next' }), { ok: false, error: 'Task is still running' });
    mode = 'legacy';
    assert.match((await bridge.tools.araw_continue.execute({ taskId: 'old', prompt: 'next' })).error, /must contain \{task\}/);
  } finally { await bridge.close(); }
});

test('raw tool arguments are validated before issuing requests', async () => {
  const tools = toolsFor('/must-not-be-read');
  const cases = [
    ['araw_submit', { prompt: 'do it' }, /cwd is required/],
    ['araw_submit', { prompt: 'do it', cwd: 'relative' }, /absolute project directory/],
    ['araw_submit', { prompt: '  ', cwd: tmpdir() }, /prompt must not be empty/],
    ['araw_submit', { prompt: 'do it', cwd: tmpdir(), isolation: 'other' }, /isolation must be one of/],
    ['araw_submit', { prompt: 'do it', cwd: tmpdir(), agentId: 42 }, /agentId must be string/],
    ['araw_submit', { prompt: 'do it', cwd: tmpdir(), agentId: ' ' }, /agentId must not be empty/],
    ['araw_continue', { taskId: 'id', prompt: '' }, /prompt must not be empty/],
    ['araw_continue', { taskId: 'id', prompt: 'x'.repeat(20001) }, /at most 20000/],
    ['araw_continue', { taskId: 'id', prompt: 'next', freshSession: 'true' }, /freshSession must be boolean/],
    ['araw_continue', { taskId: 'id', prompt: 'next', cwd: tmpdir() }, /Unknown argument/],
    ['araw_task', { taskId: '', after: 0 }, /taskId must not be empty/],
    ['araw_task', { taskId: 'id', after: -1 }, /nonnegative integer/],
    ['araw_task', { taskId: 'id', after: 1.5 }, /after must be integer/],
    ['araw_cancel', { taskId: 2 }, /taskId must be string/],
    ['araw_retry', {}, /taskId is required/],
    ['araw_delegate', { taskId: 'lead', tasks: [] }, /tasks must contain 1-12/],
    ['araw_delegate', { taskId: 'lead', tasks: [{ prompt: 'x', agentId: '' }] }, /agentId is required/],
  ];
  for (const [name, args, expected] of cases) {
    const value = await tools[name].execute(args);
    assert.equal(value.ok, false); assert.match(value.error, expected); assertJson(value);
  }
});

test('araw_delegate creates linked child windows and araw_task can inspect child receipts', async () => {
  const children = [{ id: 'child-1', parentTaskId: 'lead-1', orchestrationRole: 'worker', status: 'queued' }];
  const bridge = await mockBridge((req, res) => {
    if (req.path.endsWith('/delegate')) return reply(res, { parentTaskId: 'lead-1', orchestrationId: 'team-1', results: [{ ok: true, task: children[0] }] }, 201);
    if (req.path.endsWith('/children')) return reply(res, { children });
    if (req.path.endsWith('/events?after=0')) return reply(res, []);
    return reply(res, { id: 'lead-1', orchestrationId: 'team-1', orchestrationRole: 'leader' });
  });
  try {
    const delegated = await bridge.tools.araw_delegate.execute({ taskId: 'lead-1', tasks: [{ prompt: 'inspect tests', agentId: 'codex-main' }] });
    assert.equal(delegated.ok, true); assert.equal(delegated.results[0].task.parentTaskId, 'lead-1');
    assert.deepEqual(bridge.requests[0].body, { tasks: [{ prompt: 'inspect tests', agentId: 'codex-main' }] });
    const inspected = await bridge.tools.araw_task.execute({ taskId: 'lead-1' });
    assert.deepEqual(inspected.children, children);
  } finally { await bridge.close(); }
});

test('status output is lossless JSON and renders for Native and PTC calls', async () => {
  const bridge = await mockBridge((req, res) => reply(res, req.path === '/api/status'
    ? { tasks: [], settings: { maxConversationTurns: 90 } }
    : { service: 'all-running-by-a-work', version: '0.1.0', authenticated: true, token: 'must-be-excluded' }));
  try {
    const status = await bridge.tools.araw_status.execute();
    assert.equal(status.ok, true); assert.equal(status.settings.maxConversationTurns, 90);
    assertJson(status);
    assert.ok(!JSON.stringify(status).includes('must-be-excluded'));
    assert.deepEqual(bridge.tools.araw_status.output.render({}, status), [{ type: 'text', text: JSON.stringify(status) }]);
    for (const tool of Object.values(bridge.tools)) assert.equal(typeof tool.output.render, 'function');
  } finally { await bridge.close(); }
});

test('task IDs are encoded and cancel/retry retain their task response shape', async () => {
  const bridge = await mockBridge((_req, res) => reply(res, { id: 'new', status: 'queued' }));
  try {
    for (const action of ['cancel', 'retry']) {
      assert.deepEqual(await bridge.tools[`araw_${action}`].execute({ taskId: 'a/b?c' }), { ok: true, task: { id: 'new', status: 'queued' } });
      assert.equal(bridge.requests.at(-1).path, `/api/tasks/a%2Fb%3Fc/${action}`);
      assert.deepEqual(bridge.requests.at(-1).body, {});
    }
  } finally { await bridge.close(); }
});

test('araw_submit routes a task to the selected Claude Code Agent', async () => {
  const task = { id: 'claude-task', agentId: 'claude-code', runnerKind: 'claude', status: 'queued' };
  const bridge = await mockBridge((request, res) => reply(res, task, 201));
  try {
    const submitted = await bridge.tools.araw_submit.execute({ prompt: 'Review this project', cwd: tmpdir(), agentId: 'claude-code' });
    assert.deepEqual(bridge.requests[0].body, {
      prompt: 'Review this project', cwd: tmpdir(), isolation: 'worktree', agentId: 'claude-code',
    });
    assert.deepEqual(submitted, { ok: true, task });
  } finally { await bridge.close(); }
});

test('caller cancellation aborts an in-flight bridge fetch and preserves the signal reason', async () => {
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const bridge = await mockBridge(() => started());
  const controller = new AbortController();
  const reason = new Error('caller cancelled');
  try {
    const pending = bridge.tools.araw_continue.execute({ taskId: 'old', prompt: 'next' }, { signal: controller.signal });
    await ready;
    controller.abort(reason);
    await assert.rejects(pending, error => error === reason);
  } finally { await bridge.close(); }
});

test('missing connection and malformed JSON produce actionable errors', async () => {
  assert.match((await toolsFor('/must-not-exist').araw_status.execute()).error, /start the All running by a work service first/);
  const bridge = await mockBridge((_req, res) => { res.writeHead(200); res.end('not json'); });
  try { assert.match((await bridge.tools.araw_retry.execute({ taskId: 'id' })).error, /invalid JSON/); }
  finally { await bridge.close(); }
});

test('task responses above 512 KiB remain readable while responses above 16 MiB fail closed', async () => {
  let large = false;
  const bridge = await mockBridge((_req, res) => reply(res, { id: 'large', result: 'x'.repeat(large ? 17 * 1024 * 1024 : 600 * 1024) }));
  try {
    const accepted = await bridge.tools.araw_retry.execute({ taskId: 'large' });
    assert.equal(accepted.ok, true);
    assert.equal(accepted.task.result.length, 600 * 1024);
    large = true;
    const rejected = await bridge.tools.araw_retry.execute({ taskId: 'large' });
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /exceeded 16 MiB/);
  } finally { await bridge.close(); }
});

test('real bridge resumes threads, rolls over at its turn limit, and performs explicit handoffs', async () => {
  const dataDir = await temp(); const cwd = await temp(); const calls = [];
  const bridge = await startBridge({ dataDir, port: 0, maxConcurrency: 1, maxConversationTurns: 2, runner: async ({ task, threadId, prompt }) => {
    const nextThread = threadId || `thread-${calls.length + 1}`;
    calls.push({ task, threadId, prompt });
    return { result: { lastMessage: `result-${calls.length}`, threadId: nextThread } };
  } });
  try {
    const tools = toolsFor(dataDir);
    const finished = async taskId => waitFor(async () => {
      const response = await tools.araw_task.execute({ taskId });
      return response.task?.status === 'succeeded' ? response.task : null;
    });
    const original = await tools.araw_submit.execute({ prompt: 'original goal', cwd, isolation: 'shared' });
    const first = await finished(original.task.id);
    const secondResponse = await tools.araw_continue.execute({ taskId: first.id, prompt: 'second turn' });
    assert.equal(secondResponse.ok, true);
    const second = await finished(secondResponse.task.id);
    assert.equal(calls[1].threadId, first.threadId);
    assert.equal(calls[1].prompt, 'second turn');
    assert.equal(second.conversationTurns, 2);
    assert.equal(second.executionCwd, first.executionCwd);
    assert.equal(second.previousTaskId, first.id);
    assert.equal(second.rootTaskId, first.id);
    const thirdResponse = await tools.araw_continue.execute({ taskId: second.id, prompt: 'third turn' });
    const third = await finished(thirdResponse.task.id);
    assert.equal(calls[2].threadId, null);
    assert.match(calls[2].prompt, /Original goal:\noriginal goal/);
    assert.match(calls[2].prompt, /result-2/);
    assert.match(calls[2].prompt, /third turn/);
    assert.equal(third.conversationTurns, 1);
    assert.equal(third.rootTaskId, first.id);
    const fourthResponse = await tools.araw_continue.execute({ taskId: third.id, prompt: 'explicit handoff', freshSession: true });
    const fourth = await finished(fourthResponse.task.id);
    assert.equal(calls[3].threadId, null);
    assert.match(calls[3].prompt, /explicit handoff/);
    assert.equal(fourth.conversationTurns, 1);
    assert.equal(fourth.previousTaskId, third.id);
    assert.equal(fourth.rootTaskId, first.id);
    assertJson(fourthResponse);
    assert.ok(!JSON.stringify(fourthResponse).includes(bridge.info.token));
  } finally { await bridge.close(); await rm(dataDir, { recursive: true, force: true }); await rm(cwd, { recursive: true, force: true }); }
});

test('DSH tools submit to a selected Claude Code Agent and inspect its task without exposing the token', async () => {
  const dataDir = await temp(); const cwd = await temp();
  let runnerKind;
  const bridge = await startBridge({ dataDir, port: 0, maxConcurrency: 1, runner: async ({ onEvent, task }) => {
    runnerKind = task.runnerKind;
    onEvent({ type: 'output', stream: 'stdout', value: { type: 'assistant', message: { content: [{ type: 'text', text: 'done from Claude Code' }] } } });
    return { result: { lastMessage: 'done from Claude Code' } };
  }});
  try {
    const tools = toolsFor(dataDir);
    const submitted = await tools.araw_submit.execute({ prompt: 'do it', cwd, isolation: 'shared', agentId: 'claude-code' });
    assert.equal(submitted.ok, true);
    assert.ok(!JSON.stringify(submitted).includes(bridge.info.token));
    assert.equal(submitted.task.agentId, 'claude-code');
    assert.equal(submitted.task.runnerKind, 'claude');
    const id = submitted.task.id;
    const finished = await waitFor(async () => {
      const value = await tools.araw_task.execute({ taskId: id });
      return value.task?.status === 'succeeded' ? value : null;
    });
    assert.equal(finished.task.result.lastMessage, 'done from Claude Code');
    assert.equal(runnerKind, 'claude');
    assert.ok(finished.events.some(event => event.type === 'output'));
    assertJson(finished);
    const error = await tools.araw_task.execute({ taskId: 'missing' });
    assert.equal(error.ok, false);
  } finally { await bridge.close(); await rm(dataDir, { recursive: true, force: true }); await rm(cwd, { recursive: true, force: true }); }
});
