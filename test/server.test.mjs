import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startBridge } from '../src/server.mjs';

const temp = () => mkdtemp(join(tmpdir(), 'araw-server-'));
const waitFor = async fn => {
  const stop = Date.now() + 3000;
  while (Date.now() < stop) { const value = await fn(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 20)); }
  throw new Error('timed out');
};

test('serves protected task API, static dashboard, and token-authenticated SSE', async () => {
  const dataDir = await temp(); const cwd = await temp();
  const instance = await startBridge({ dataDir, port: 0, maxConcurrency: 2, runner: async ({ onEvent }) => {
    onEvent({ type: 'output', stream: 'stdout', value: { type: 'item.completed', item: { type: 'agent_message', text: 'hello' } } });
    return { exitCode: 0, result: { lastMessage: 'hello' } };
  }});
  try {
    const base = instance.info.url;
    const html = await fetch(base).then(r => r.text());
    assert.match(html, /All running by a work/);
    assert.equal((await fetch(`${base}/api/state`)).status, 401);
    const auth = { Authorization: `Bearer ${instance.info.token}` };
    const state = await fetch(`${base}/api/state`, { headers: auth }).then(r => r.json());
    assert.equal(state.workers.length, 2);

    const stream = await fetch(`${base}/api/events?token=${instance.info.token}`);
    assert.equal(stream.status, 200);
    const reader = stream.body.getReader();
    const first = await reader.read();
    assert.match(new TextDecoder().decode(first.value), /event: state/);
    await reader.cancel();

    const submitted = await fetch(`${base}/api/tasks`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ cwd, prompt: 'test', isolation: 'shared' }) }).then(r => r.json());
    const finished = await waitFor(async () => {
      const res = await fetch(`${base}/api/tasks/${submitted.id}`, { headers: auth });
      const task = await res.json(); return task.status === 'succeeded' ? task : null;
    });
    assert.equal(finished.result.lastMessage, 'hello');
    const events = await fetch(`${base}/api/tasks/${submitted.id}/events?limit=10`, { headers: auth }).then(r => r.json());
    assert.ok(events.some(event => event.type === 'output'));
    assert.equal((await fetch(`${base}/api/tasks`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ cwd, prompt: 'test', ignored: true }) })).status, 400);
  } finally {
    await instance.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

test('rejects a second process locking the same data directory', async () => {
  const dataDir = await temp();
  const instance = await startBridge({ dataDir, port: 0, runner: async () => ({}) });
  try { await assert.rejects(startBridge({ dataDir, port: 0 }), /already owns/); }
  finally { await instance.close(); await rm(dataDir, { recursive: true, force: true }); }
});

test('stores a high-entropy access token in the connection file', async () => {
  const dataDir = await temp();
  const instance = await startBridge({ dataDir, port: 0, runner: async () => ({}) });
  try {
    const saved = JSON.parse(await readFile(join(dataDir, 'bridge.json'), 'utf8'));
    assert.equal(saved.token, instance.info.token);
    assert.match(saved.token, /^[a-f0-9]{64}$/);
    assert.equal(saved.url, instance.info.url);
  } finally { await instance.close(); await rm(dataDir, { recursive: true, force: true }); }
});

test('directory picker API is authenticated, validates its payload, canonicalizes paths, and handles cancellation', async t => {
  const dataDir = await temp(); const cwd = await temp();
  const root = await temp(); const alias = join(root, 'project-link');
  await symlink(cwd, alias, 'junction');
  const file = join(root, 'not-a-directory'); await writeFile(file, 'file');
  let selected = alias;
  let receivedInitialDirectory;
  let chooserCalls = 0;
  const instance = await startBridge({
    dataDir, port: 0, runner: async () => ({}),
    chooseDirectory: async ({ initialDirectory }) => {
      chooserCalls++;
      receivedInitialDirectory = initialDirectory;
      return selected;
    },
  });
  const auth = { Authorization: `Bearer ${instance.info.token}` };
  const request = (body, headers = auth) => fetch(`${instance.info.url}/api/browse-directory`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  t.after(async () => {
    await instance.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  });

  assert.equal((await request({ initialDirectory: cwd }, {})).status, 401);
  assert.equal(chooserCalls, 0);

  const valid = await request({ initialDirectory: cwd }).then(response => response.json());
  assert.deepEqual(valid, { path: cwd, cancelled: false });
  assert.equal(receivedInitialDirectory, cwd);
  assert.equal(chooserCalls, 1);

  selected = null;
  assert.deepEqual(await request({}).then(response => response.json()), { path: null, cancelled: true });

  selected = join(root, 'missing-directory');
  const missing = await request({}).then(async response => ({ status: response.status, body: await response.json() }));
  assert.equal(missing.status, 400);
  assert.match(missing.body.error, /Selected path is not a directory/);

  selected = file;
  const notDirectory = await request({}).then(async response => ({ status: response.status, body: await response.json() }));
  assert.equal(notDirectory.status, 400);
  assert.match(notDirectory.body.error, /Selected path is not a directory/);

  const callsBeforeInvalid = chooserCalls;
  assert.equal((await request({ initialDirectory: cwd, unexpected: true })).status, 400);
  assert.equal((await request({ initialDirectory: 'x'.repeat(4097) })).status, 400);
  assert.equal((await request({ initialDirectory: 42 })).status, 400);
  assert.equal(chooserCalls, callsBeforeInvalid);
});

test('persists a strict Codex/DSH/Claude agent registry and exposes it in state', async () => {
  const dataDir = await temp();
  const instance = await startBridge({ dataDir, port: 0, runner: async () => ({}) });
  const auth = { Authorization: `Bearer ${instance.info.token}` };
  const request = (path, options = {}) => fetch(`${instance.info.url}${path}`, { ...options, headers: { ...auth, ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(options.headers || {}) } });
  try {
    const defaults = await request('/api/agents').then(response => response.json());
    assert.deepEqual(defaults.agents.map(agent => agent.kind), ['codex', 'dsh', 'claude']);
    assert.deepEqual(defaults.features, ['claude-code', 'directory-picker', 'worktree-preflight', 'retry-worktree-preflight']);
    assert.equal((await request('/api/state').then(response => response.json())).agents.length, 3);

    const created = await request('/api/agents', { method: 'POST', body: JSON.stringify({ id: 'codex-review', name: 'Review Codex', kind: 'codex', description: 'review metadata', enabled: true }) }).then(response => response.json());
    assert.equal(created.id, 'codex-review');
    assert.equal((await request('/api/agents/codex-review', { method: 'PATCH', body: JSON.stringify({ enabled: false }) })).status, 200);
    const disabledTask = await request('/api/tasks', { method: 'POST', body: JSON.stringify({ cwd: dataDir, prompt: 'do not dispatch', isolation: 'shared', agentId: 'codex-review' }) });
    assert.equal(disabledTask.status, 409);
    assert.equal((await request('/api/agents', { method: 'POST', body: JSON.stringify({ id: 'bad', name: 'bad', kind: 'other' }) })).status, 400);
    assert.equal((await request('/api/agents', { method: 'POST', body: JSON.stringify({ id: 'codex-review', name: 'duplicate', kind: 'codex' }) })).status, 409);
    assert.equal((await request('/api/agents/codex-review', { method: 'DELETE' })).status, 200);
    const add = () => request('/api/agents', { method: 'POST', body: JSON.stringify({ id: 'custom', name: 'Custom', kind: 'dsh' }) });
    const duplicates = await Promise.all([add(), add()]);
    assert.deepEqual(duplicates.map(response => response.status).sort(), [201, 409]);
    assert.equal((await request('/api/agents/custom', { method: 'PATCH', body: JSON.stringify({ id: 'renamed' }) })).status, 400);
    assert.equal((await request('/api/agents/custom', { method: 'PATCH', body: JSON.stringify({ unexpected: true }) })).status, 400);
  } finally {
    await instance.close();
  }

  const restarted = await startBridge({ dataDir, port: 0, runner: async () => ({}) });
  try {
    const agents = await fetch(`${restarted.info.url}/api/agents`, { headers: { Authorization: `Bearer ${restarted.info.token}` } }).then(response => response.json());
    assert.deepEqual(agents.agents.map(agent => agent.id), ['codex-main', 'dsh-host', 'claude-code', 'custom']);
  } finally {
    await restarted.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('adds Claude Code to an older persisted registry without replacing existing agents', async t => {
  const dataDir = await temp();
  const legacy = [
    { id: 'codex-main', name: 'Codex', kind: 'codex', description: '', model: null, workerId: null, enabled: true },
    { id: 'dsh-host', name: 'DSH', kind: 'dsh', description: '', model: null, workerId: null, enabled: true },
  ];
  await writeFile(join(dataDir, 'agents.json'), JSON.stringify(legacy));
  const instance = await startBridge({ dataDir, port: 0, runner: async () => ({}) });
  t.after(async () => { await instance.close(); await rm(dataDir, { recursive: true, force: true }); });
  const response = await fetch(`${instance.info.url}/api/agents`, { headers: { Authorization: `Bearer ${instance.info.token}` } }).then(value => value.json());
  assert.deepEqual(response.agents.map(agent => agent.id), ['codex-main', 'dsh-host', 'claude-code']);
  assert.deepEqual(response.agents.map(agent => agent.kind), ['codex', 'dsh', 'claude']);
});

test('task creation resolves enabled agent metadata and rejects unavailable worker defaults', async () => {
  const dataDir = await temp();
  const cwd = await temp();
  const engine = Object.assign(new EventEmitter(), {
    maxConcurrency: 1,
    maxConversationTurns: 90,
    init: async () => {},
    close: async () => {},
    snapshot: () => ({ tasks: [], workers: [{ id: 'worker-1', status: 'idle' }], settings: {} }),
    getTask: () => null,
    createTask: async input => ({ id: 'captured', ...input }),
  });
  const instance = await startBridge({ dataDir, port: 0, engine });
  const request = (body) => fetch(`${instance.info.url}/api/tasks`, { method: 'POST', headers: { Authorization: `Bearer ${instance.info.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const selected = await request({ cwd, prompt: 'route through codex', agentId: 'codex-main' }).then(response => response.json());
    assert.equal(selected.runnerKind, 'codex');
    assert.equal(selected.agentId, 'codex-main');
    assert.equal(selected.agentName, 'Codex');
    const invalid = await request({ cwd, prompt: 'route nowhere', agentId: 'missing' });
    assert.equal(invalid.status, 400);
    assert.match((await invalid.json()).error, /Unknown agentId/);
  } finally {
    await instance.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

test('task API records leader and child-window relationships', async () => {
  const dataDir = await temp(); const cwd = await temp();
  const instance = await startBridge({ dataDir, port: 0, runner: async () => ({ result: { lastMessage: 'done' } }) });
  const request = (body) => fetch(`${instance.info.url}/api/tasks`, { method: 'POST', headers: { Authorization: `Bearer ${instance.info.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const lead = await request({ cwd, prompt: 'lead', isolation: 'shared', agentId: 'codex-main', orchestrationId: 'team-1', windowIndex: 1 }).then(r => r.json());
    assert.equal(lead.orchestrationRole, 'leader');
    const child = await request({ cwd, prompt: 'child', isolation: 'shared', agentId: 'dsh-host', parentTaskId: lead.id, windowIndex: 2 }).then(r => r.json());
    assert.equal(child.parentTaskId, lead.id); assert.equal(child.orchestrationId, 'team-1'); assert.equal(child.orchestrationRole, 'worker');
    const invalid = await request({ cwd, prompt: 'bad', isolation: 'shared', parentTaskId: 'missing' });
    assert.equal(invalid.status, 404);
    assert.equal((await request({ cwd, prompt: 'bad', isolation: 'shared', windowIndex: 13 })).status, 400);
    const delegated = await fetch(`${instance.info.url}/api/tasks/${lead.id}/delegate`, { method: 'POST', headers: { Authorization: `Bearer ${instance.info.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tasks: [
      { prompt: 'child A', agentId: 'codex-main', isolation: 'shared' },
      { prompt: 'child B', agentId: 'dsh-host', isolation: 'shared' },
    ] }) });
    assert.equal(delegated.status, 201);
    const delegation = await delegated.json();
    assert.equal(delegation.results.length, 2);
    assert.ok(delegation.results.every(result => result.ok && result.task.parentTaskId === lead.id));
    const children = await fetch(`${instance.info.url}/api/tasks/${lead.id}/children`, { headers: { Authorization: `Bearer ${instance.info.token}` } }).then(r => r.json());
    assert.equal(children.children.length, 3);
    assert.ok(children.children.every(child => child.orchestrationRole === 'worker'));
    await waitFor(() => instance.engine.getTask(lead.id).status === 'succeeded' && instance.engine.getTask(child.id).status === 'succeeded');
    const grandchild = await fetch(`${instance.info.url}/api/tasks/${child.id}/delegate`, { method: 'POST', headers: { Authorization: `Bearer ${instance.info.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tasks: [{ prompt: 'grandchild task', agentId: 'codex-main', isolation: 'shared' }] }) });
    assert.equal(grandchild.status, 201);
    const grandchildId = (await grandchild.json()).results[0].task.id;
    const nextChild = await instance.engine.continueTask(child.id, { prompt: 'child next turn' });
    const nextLead = await instance.engine.continueTask(lead.id, { prompt: 'review child windows' });
    const resumedChildren = await fetch(`${instance.info.url}/api/tasks/${nextLead.id}/children`, { headers: { Authorization: `Bearer ${instance.info.token}` } }).then(r => r.json());
    assert.equal(resumedChildren.children.length, 3);
    assert.ok(resumedChildren.children.some(item => item.id === nextChild.id));
    assert.ok(!resumedChildren.children.some(item => item.id === child.id));
    assert.ok(!resumedChildren.children.some(item => item.id === grandchildId));
    const childChildren = await fetch(`${instance.info.url}/api/tasks/${nextChild.id}/children`, { headers: { Authorization: `Bearer ${instance.info.token}` } }).then(r => r.json());
    assert.deepEqual(childChildren.children.map(item => item.id), [grandchildId]);
  } finally {
    await instance.close(); await rm(dataDir, { recursive: true, force: true }); await rm(cwd, { recursive: true, force: true });
  }
});
