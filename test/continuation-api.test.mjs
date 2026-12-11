import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startBridge } from '../src/server.mjs';

const waitFor = async fn => {
  for (let i = 0; i < 150; i++) { const value = fn(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 20)); }
  throw new Error('timed out');
};
test('API continues a conversation and hands off at the turn limit', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'araw-continue-'));
  const cwd = await mkdtemp(join(tmpdir(), 'araw-cwd-'));
  const calls = [];
  const instance = await startBridge({ dataDir, port: 0, maxConversationTurns: 2, runner: async options => {
    calls.push(options);
    return { exitCode: 0, result: { threadId: options.threadId || `thread-${calls.length}`, lastMessage: `completed ${calls.length}` } };
  } });
  const request = (path, payload) => fetch(instance.info.url + path, { method: 'POST', headers: { Authorization: `Bearer ${instance.info.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const finish = id => waitFor(() => { const task = instance.engine.getTask(id); return task.status === 'succeeded' && task; });
  try {
    const first = await request('/api/tasks', { cwd, prompt: 'Build original feature', isolation: 'shared' }).then(r => r.json());
    await finish(first.id);
    const secondResponse = await request(`/api/tasks/${first.id}/continue`, { prompt: 'Add tests' });
    assert.equal(secondResponse.status, 201);
    const { task: second } = await secondResponse.json();
    const result = await finish(second.id);
    assert.equal(result.previousTaskId, first.id);
    assert.equal(result.threadId, 'thread-1');
    assert.equal(result.conversationTurns, 2);
    const { task: third } = await request(`/api/tasks/${second.id}/continue`, { prompt: 'Document usage' }).then(r => r.json());
    const fresh = await finish(third.id);
    assert.notEqual(fresh.threadId, result.threadId);
    assert.equal(fresh.rootTaskId, first.id);
    assert.match(calls[2].prompt, /Build original feature/);
    assert.match(calls[2].prompt, /completed 2/);
    for (const invalid of [{ freshSession: 'true' }, { ignored: true }, { prompt: '' }]) {
      assert.equal((await request(`/api/tasks/${third.id}/continue`, invalid)).status, 400);
    }
    assert.equal((await request('/api/tasks', { cwd, prompt: 42, isolation: 'shared' })).status, 400);
    assert.equal((await request('/api/tasks', { cwd, prompt: 'x'.repeat(20001), isolation: 'shared' })).status, 400);
    assert.equal((await request('/api/tasks', { cwd, prompt: 'ok', title: 42, isolation: 'shared' })).status, 400);
    assert.equal((await request('/api/tasks/missing/continue', {})).status, 404);
  } finally {
    await instance.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

test('two live windows receive a new queued task over authenticated streams', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'araw-stream-'));
  const cwd = await mkdtemp(join(tmpdir(), 'araw-stream-cwd-'));
  const instance = await startBridge({ dataDir, port: 0, runner: async () => ({ result: { lastMessage: 'done' } }) });
  const controllers = [new AbortController(), new AbortController()];
  const readers = [];
  try {
    for (const controller of controllers) {
      const response = await fetch(`${instance.info.url}/api/events`, { headers: { Authorization: `Bearer ${instance.info.token}` }, signal: controller.signal });
      const reader = response.body.getReader(); readers.push(reader);
      assert.match(new TextDecoder().decode((await reader.read()).value), /event: state/);
    }
    const task = await instance.engine.createTask({ cwd, prompt: 'Two windows', isolation: 'shared' });
    for (const reader of readers) {
      const text = new TextDecoder().decode((await reader.read()).value);
      assert.match(text, new RegExp(task.id));
    }
  } finally {
    controllers.forEach(c => c.abort());
    await Promise.all(readers.map(r => r.cancel().catch(() => {})));
    await instance.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});
