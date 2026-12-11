import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startBridge } from '../src/server.mjs';

test('status remains bounded and event cursors page forward without gaps', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'araw-history-'));
  const tasks = Array.from({ length: 120 }, (_, i) => ({ id: `task-${i}`, title: 'A'.repeat(1000), status: 'succeeded', prompt: 'x'.repeat(10000), result: { lastMessage: 'y'.repeat(10000) }, threadId: `thread-${i}`, conversationTurns: i + 1, rootTaskId: 'task-0' }));
  const events = Array.from({ length: 500 }, (_, i) => ({ id: i + 1, taskId: 'task-0', type: 'output', value: `line ${i}` }));
  const engine = Object.assign(new EventEmitter(), {
    maxConcurrency: 3, maxConversationTurns: 90,
    init: async () => {}, close: async () => {},
    snapshot: () => ({ tasks, workers: [{ id: 'worker-1', status: 'idle' }], settings: { maxConversationTurns: 90 } }),
    getTask: id => tasks.find(t => t.id === id),
    getEvents: (_id, after) => events.filter(e => e.id > after),
  });
  const instance = await startBridge({ dataDir, port: 0, engine });
  const get = path => fetch(instance.info.url + path, { headers: { Authorization: `Bearer ${instance.info.token}` } });
  try {
    const statusText = await get('/api/status').then(r => r.text());
    const status = JSON.parse(statusText);
    assert.equal(status.totalTasks, 120);
    assert.equal(status.tasks.length, 100);
    assert.equal(status.hasMore, true);
    assert.equal(status.counts.succeeded, 120);
    assert.equal(status.tasks[0].id, 'task-119');
    assert.equal(status.tasks[0].title.length, 120);
    assert.equal(Object.hasOwn(status.tasks[0], 'prompt'), false);
    assert.equal(Object.hasOwn(status.tasks[0], 'result'), false);
    assert.ok(Buffer.byteLength(statusText) < 100_000);
    const first = await get('/api/tasks/task-0/events?after=0&limit=200').then(r => r.json());
    assert.equal(first[0].id, 1);
    assert.equal(first.at(-1).id, 200);
    const second = await get(`/api/tasks/task-0/events?after=${first.at(-1).id}&limit=200`).then(r => r.json());
    assert.equal(second[0].id, 201);
    assert.equal(second.at(-1).id, 400);
    const tail = await get('/api/tasks/task-0/events?limit=40&tail=1').then(r => r.json());
    assert.equal(tail[0].id, 461);
    assert.equal(tail.at(-1).id, 500);
    assert.equal((await get('/api/tasks/task-0/events?tail=invalid')).status, 400);
    const foreign = await fetch(instance.info.url + '/api/status', { headers: { Authorization: `Bearer ${instance.info.token}`, Origin: 'https://example.com' } });
    assert.equal(foreign.status, 403);
  } finally {
    await instance.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('simultaneous stale-lock recovery permits only one bridge owner', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'araw-lock-race-'));
  await writeFile(join(dataDir, 'server.lock'), JSON.stringify({ pid: 99999999 }));
  const results = await Promise.allSettled([
    startBridge({ dataDir, port: 0, runner: async () => ({}) }),
    startBridge({ dataDir, port: 0, runner: async () => ({}) }),
  ]);
  const owners = results.filter(result => result.status === 'fulfilled').map(result => result.value);
  try {
    assert.equal(owners.length, 1);
    const lock = JSON.parse(await readFile(join(dataDir, 'server.lock'), 'utf8'));
    assert.equal(lock.pid, process.pid);
    assert.match(lock.owner, /^[a-f0-9]{32}$/);
    assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  } finally {
    await Promise.all(owners.map(owner => owner.close()));
    await rm(dataDir, { recursive: true, force: true });
  }
});
