import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
