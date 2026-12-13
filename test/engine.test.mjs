import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { TaskEngine } from '../src/engine.mjs';

const exec = promisify(execFile);
const temp = async () => mkdtemp(join(tmpdir(), 'araw-engine-'));
const waitFor = async (fn, timeout = 4000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = fn();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error('timed out waiting for task');
};
const fakeRunner = ({ signal, onEvent }) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => { onEvent?.({ type: 'message', text: 'done' }); resolve({ exitCode: 0, result: 'ok' }); }, 40);
  signal.addEventListener('abort', () => { clearTimeout(timer); const error = new Error('cancelled'); error.code = 'CANCELLED'; reject(error); }, { once: true });
});

async function gitRepo() {
  const root = await temp();
  await exec('git', ['init', '-q', '-b', 'main'], { cwd: root });
  await writeFile(join(root, 'README.md'), 'base\n');
  await exec('git', ['add', '.'], { cwd: root });
  await exec('git', ['-c', 'user.name=A', '-c', 'user.email=a@a', 'commit', '-qm', 'base'], { cwd: root });
  return root;
}

test('runs tasks with worker affinity and concurrency limit', async () => {
  const data = await temp(); const cwd = await temp();
  const cwd2 = await temp(); const cwd3 = await temp();
  let running = 0; let peak = 0;
  const engine = new TaskEngine({ dataDir: data, maxConcurrency: 2, runner: async () => {
    running++; peak = Math.max(peak, running); await new Promise(resolve => setTimeout(resolve, 120)); running--; return { result: 'x' };
  }});
  await engine.init();
  const tasks = await Promise.all([
    engine.createTask({ prompt: 'p1', cwd, isolation: 'shared', workerId: 'worker-1' }),
    engine.createTask({ prompt: 'p2', cwd: cwd2, isolation: 'shared', workerId: 'worker-2' }),
    engine.createTask({ prompt: 'p3', cwd: cwd3, isolation: 'shared', workerId: 'worker-1' }),
  ]);
  await waitFor(() => tasks.every(t => engine.getTask(t.id).status === 'succeeded'));
  assert.equal(peak, 2);
  assert.equal(engine.getTask(tasks[0].id).workerId, 'worker-1');
  await engine.close(); await rm(data, { recursive: true, force: true }); await rm(cwd, { recursive: true, force: true });
});

test('cancellation wins over a runner that resolves normally', async () => {
  const data = await temp(); const cwd = await temp(); let resolveRunner;
  const engine = new TaskEngine({ dataDir: data, runner: () => new Promise(resolve => { resolveRunner = resolve; }) });
  await engine.init(); const task = await engine.createTask({ prompt: 'cancel', cwd, isolation: 'shared' });
  await waitFor(() => typeof resolveRunner === 'function');
  await engine.cancelTask(task.id); resolveRunner({ result: 'late' });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(engine.getTask(task.id).status, 'cancelled');
  assert.equal(engine.getTask(task.id).result, null);
  await engine.close(); await rm(data, { recursive: true, force: true }); await rm(cwd, { recursive: true, force: true });
});

test('retry resets terminal task and restart marks running interrupted', async () => {
  const data = await temp(); const cwd = await temp();
  let release;
  const engine = new TaskEngine({ dataDir: data, runner: () => new Promise(resolve => { release = resolve; }) });
  await engine.init(); const task = await engine.createTask({ prompt: 'restart', cwd, isolation: 'shared' });
  await waitFor(() => engine.getTask(task.id).status === 'running'); await engine.close();
  const restarted = new TaskEngine({ dataDir: data, runner: fakeRunner }); await restarted.init();
  assert.equal(restarted.getTask(task.id).status, 'interrupted');
  await restarted.retryTask(task.id); await waitFor(() => restarted.getTask(task.id).status === 'succeeded');
  const events = restarted.getEvents(task.id); assert.ok(events.some(event => event.type === 'interrupted'));
  await restarted.close(); release?.({ result: 'ignored' }); await rm(data, { recursive: true, force: true }); await rm(cwd, { recursive: true, force: true });
});

test('shared workspace tasks do not overlap', async () => {
  const data = await temp(); const cwd = await temp(); let concurrent = 0; let peak = 0;
  const engine = new TaskEngine({ dataDir: data, maxConcurrency: 2, runner: async () => { concurrent++; peak = Math.max(peak, concurrent); await new Promise(r => setTimeout(r, 45)); concurrent--; return {}; } });
  await engine.init(); const a = await engine.createTask({ prompt: 'a', cwd, isolation: 'shared', workerId: 'worker-1' }); const b = await engine.createTask({ prompt: 'b', cwd, isolation: 'shared', workerId: 'worker-2' });
  await waitFor(() => engine.getTask(a.id).status === 'succeeded' && engine.getTask(b.id).status === 'succeeded'); assert.equal(peak, 1);
  await engine.close(); await rm(data, { recursive: true, force: true }); await rm(cwd, { recursive: true, force: true });
});

test('creates an isolated git worktree and records base commit', async () => {
  const data = await temp(); const repo = await gitRepo();
  const engine = new TaskEngine({ dataDir: data, runner: async ({ cwd }) => { await writeFile(join(cwd, 'generated.txt'), 'task\n'); return { result: 'done' }; } });
  await engine.init(); const task = await engine.createTask({ prompt: 'isolate', cwd: repo }); await waitFor(() => engine.getTask(task.id).status === 'succeeded');
  const done = engine.getTask(task.id); assert.equal(done.status, 'succeeded'); assert.ok(done.executionCwd.includes(join('worktrees', task.id))); assert.ok(done.baseCommit); assert.ok(done.branch.startsWith('araw/'));
  assert.equal((await exec('git', ['status', '--porcelain'], { cwd: repo })).stdout, '');
  await engine.close(); await rm(data, { recursive: true, force: true }); await rm(repo, { recursive: true, force: true });
});

test('rejects a non-repository worktree directory before queuing a task', async () => {
  const data = await temp(); const cwd = await temp(); let launched = false;
  const engine = new TaskEngine({ dataDir: data, runner: async () => { launched = true; return { result: 'unexpected' }; } });
  await engine.init();
  try {
    await assert.rejects(
      engine.createTask({ prompt: 'select a project', cwd }),
      error => {
        assert.match(error.message, /需要选择 Git 仓库内的目录/);
        assert.match(error.message, /勾选“共享原目录”/);
        return true;
      },
    );
    assert.equal(engine.snapshot().tasks.length, 0);
    assert.equal(launched, false);
  } finally {
    await engine.close(); await rm(data, { recursive: true, force: true }); await rm(cwd, { recursive: true, force: true });
  }
});

test('old failed worktree tasks retain the actionable path error when retried', async () => {
  const data = await temp(); const cwd = await temp();
  const engine = new TaskEngine({ dataDir: data, runner: async () => ({ result: 'done' }) });
  await engine.init();
  try {
    const task = await engine.createTask({ prompt: 'legacy task', cwd, isolation: 'shared' });
    await waitFor(() => engine.getTask(task.id).status === 'succeeded');
    await waitFor(() => engine.snapshot().workers.every(worker => worker.status === 'idle'));
    const saved = engine.tasks.get(task.id);
    saved.isolation = 'worktree'; saved.executionCwd = null; saved.status = 'failed'; saved.finishedAt = new Date().toISOString();
    await engine.retryTask(task.id);
    await waitFor(() => engine.getTask(task.id).status === 'failed');
    assert.match(engine.getTask(task.id).error, /需要选择 Git 仓库内的目录/);
  } finally {
    await engine.close(); await rm(data, { recursive: true, force: true }); await rm(cwd, { recursive: true, force: true });
  }
});

test('dirty source fails isolated worktree instead of falling back to shared', async () => {
  const data = await temp(); const repo = await gitRepo(); await writeFile(join(repo, 'dirty.txt'), 'dirty');
  const engine = new TaskEngine({ dataDir: data, runner: async () => ({ result: 'bad' }) }); await engine.init();
  const task = await engine.createTask({ prompt: 'dirty', cwd: repo }); await waitFor(() => engine.getTask(task.id).status === 'failed');
  assert.match(engine.getTask(task.id).error, /dirty source/); assert.equal(engine.getTask(task.id).executionCwd, null);
  await engine.close(); await rm(data, { recursive: true, force: true }); await rm(repo, { recursive: true, force: true });
});

async function continuationFixture(t, options = {}) {
  const data = await temp(); const cwd = await temp();
  const calls = [];
  const engine = new TaskEngine({ dataDir: data, runner: async input => {
    calls.push(input);
    return { result: { threadId: input.threadId || `thread-${calls.length}`, lastMessage: `result-${calls.length}` } };
  }, ...options });
  await engine.init();
  t.after(async () => { await engine.close(); await rm(data, { recursive: true, force: true }); await rm(cwd, { recursive: true, force: true }); });
  return { data, cwd, engine, calls };
}

test('explicit continuation resumes until the configured threshold then hands off to a fresh thread', async t => {
  const { engine, cwd, calls, data } = await continuationFixture(t, { maxConversationTurns: 2 });
  const root = await engine.createTask({ prompt: 'original objective', cwd, isolation: 'shared' });
  await waitFor(() => engine.getTask(root.id).status === 'succeeded');
  const next = await engine.continueTask(root.id, { prompt: 'next step' });
  assert.notEqual(next.id, root.id); assert.equal(next.previousTaskId, root.id); assert.equal(next.rootTaskId, root.id);
  await waitFor(() => engine.getTask(next.id).status === 'succeeded');
  assert.equal(calls[1].threadId, 'thread-1'); assert.equal(calls[1].prompt, 'next step');
  assert.equal(engine.getTask(next.id).conversationTurns, 2);
  const handed = await engine.continueTask(next.id, { prompt: 'finish remaining work' });
  await waitFor(() => engine.getTask(handed.id).status === 'succeeded');
  assert.equal(calls[2].threadId, null); assert.match(calls[2].prompt, /original objective/);
  assert.match(calls[2].prompt, /result-2/); assert.match(calls[2].prompt, /finish remaining work/);
  assert.equal(engine.getTask(handed.id).conversationTurns, 1); assert.equal(handed.rootTaskId, root.id);
  assert.equal(handed.cwd, root.cwd); assert.equal(handed.executionCwd, calls[0].cwd);
  await engine._persist();
  const saved = JSON.parse(await readFile(join(data, 'state.json'), 'utf8'));
  const persisted = saved.tasks.find(task => task.id === handed.id);
  assert.equal(persisted.threadId, 'thread-3'); assert.equal(persisted.previousTaskId, next.id);
  await new Promise(resolve => setTimeout(resolve, 50)); assert.equal(calls.length, 3);
});

test('manual fresh continuation includes the original objective and latest result after restart', async t => {
  const { engine, cwd, data } = await continuationFixture(t);
  const root = await engine.createTask({ prompt: 'persistent objective', cwd, isolation: 'shared' });
  await waitFor(() => engine.getTask(root.id).status === 'succeeded'); await engine.close();
  const calls = [];
  const restarted = new TaskEngine({ dataDir: data, runner: async input => { calls.push(input); return { result: { threadId: 'new-thread', lastMessage: 'new result' } }; } });
  await restarted.init(); t.after(() => restarted.close());
  assert.equal(restarted.getTask(root.id).threadId, 'thread-1');
  const fresh = await restarted.continueTask(root.id, { freshSession: true });
  await waitFor(() => restarted.getTask(fresh.id).status === 'succeeded');
  assert.equal(calls[0].threadId, null); assert.match(calls[0].prompt, /persistent objective/); assert.match(calls[0].prompt, /result-1/);
  assert.equal(restarted.getTask(fresh.id).conversationTurns, 1);
  await restarted.close();
});

test('continuation rejects unfinished tasks and invalid options', async t => {
  let release;
  const { engine, cwd } = await continuationFixture(t, { runner: () => new Promise(resolve => { release = resolve; }) });
  const root = await engine.createTask({ prompt: 'waiting', cwd, isolation: 'shared' });
  await waitFor(() => release);
  await assert.rejects(engine.continueTask(root.id), /finished/); assert.equal(await engine.continueTask('missing'), null);
  release({ result: 'done' }); await waitFor(() => engine.getTask(root.id).status === 'succeeded');
  await assert.rejects(engine.continueTask(root.id, { prompt: '' }), /nonempty/);
  await assert.rejects(engine.continueTask(root.id, { freshSession: 'yes' }), /boolean/);
  assert.throws(() => new TaskEngine({ dataDir: cwd, maxConversationTurns: 101 }), /1 to 100/);
  assert.equal(engine.snapshot().settings.maxConversationTurns, 90);
});

test('task input limits match the DSH tool contract', async t => {
  const { engine, cwd } = await continuationFixture(t);
  await assert.rejects(engine.createTask({ prompt: 'x'.repeat(20001), cwd, isolation: 'shared' }), /prompt must be at most 20000/);
  await assert.rejects(engine.createTask({ prompt: 'ok', cwd, isolation: 'shared', title: 42 }), /title must be a string/);
  await assert.rejects(engine.createTask({ prompt: 'ok', cwd, isolation: 'shared', title: 'x'.repeat(101) }), /title must be at most 100/);
  await assert.rejects(engine.createTask({ prompt: 'ok', cwd, isolation: 'shared', model: 42 }), /model must be a string/);
  await assert.rejects(engine.createTask({ prompt: 'ok', cwd, isolation: 'shared', model: 'x'.repeat(101) }), /model must be at most 100/);
  const task = await engine.createTask({ prompt: 'ok', cwd, isolation: 'shared' });
  await waitFor(() => engine.getTask(task.id).status === 'succeeded');
  await assert.rejects(engine.continueTask(task.id, { prompt: 'x'.repeat(20001) }), /prompt must be at most 20000/);
});

test('stores the selected Agent runner metadata and passes it to the runner', async t => {
  const data = await temp(); const cwd = await temp(); const calls = [];
  const engine = new TaskEngine({ dataDir: data, runner: async input => { calls.push(input); return { result: { threadId: 'agent-session', lastMessage: 'done' } }; } });
  await engine.init(); t.after(async () => { await engine.close(); await rm(data, { recursive: true, force: true }); await rm(cwd, { recursive: true, force: true }); });
  const task = await engine.createTask({ prompt: 'run DSH', cwd, isolation: 'shared', agentId: 'dsh-host', agentName: 'DSH', runnerKind: 'dsh' });
  await waitFor(() => engine.getTask(task.id).status === 'succeeded');
  assert.equal(calls[0].task.runnerKind, 'dsh'); assert.equal(calls[0].task.agentId, 'dsh-host');
  assert.equal(engine.getTask(task.id).agentName, 'DSH'); assert.equal(engine.getTask(task.id).runnerKind, 'dsh');
});

test('orchestration roots own a group and child windows inherit the group with explicit lineage', async t => {
  const data = await temp(); const cwd = await temp();
  const engine = new TaskEngine({ dataDir: data, runner: async ({ task }) => ({ result: { threadId: `${task.runnerKind}-${task.windowIndex}`, lastMessage: 'done' } }) });
  await engine.init();
  t.after(async () => { await engine.close(); await rm(data, { recursive: true, force: true }); await rm(cwd, { recursive: true, force: true }); });
  const lead = await engine.createTask({ prompt: 'coordinate work', cwd, isolation: 'shared', windowIndex: 1 });
  assert.equal(lead.orchestrationRole, 'leader'); assert.ok(lead.orchestrationId);
  const child = await engine.createTask({ prompt: 'inspect tests', cwd, isolation: 'shared', parentTaskId: lead.id, orchestrationId: lead.orchestrationId, orchestrationRole: 'worker', windowIndex: 2 });
  const other = await engine.createTask({ prompt: 'inspect docs', cwd, isolation: 'shared', parentTaskId: lead.id, windowIndex: 3 });
  assert.equal(child.orchestrationId, lead.orchestrationId); assert.equal(other.orchestrationId, lead.orchestrationId);
  assert.equal(child.parentTaskId, lead.id); assert.equal(other.parentTaskId, lead.id);
  await waitFor(() => [lead, child, other].every(task => engine.getTask(task.id).status === 'succeeded'));
  const saved = JSON.parse(await readFile(join(data, 'state.json'), 'utf8')).tasks;
  assert.equal(saved.find(task => task.id === child.id).orchestrationRole, 'worker');
  assert.equal(saved.find(task => task.id === other.id).windowIndex, 3);
});

test('cancelling a queued task does not abort an active task on its worker', async t => {
  let release; let signal;
  const { engine, cwd } = await continuationFixture(t, { runner: input => { signal = input.signal; return new Promise(resolve => { release = resolve; }); } });
  const active = await engine.createTask({ prompt: 'active', cwd, isolation: 'shared', workerId: 'worker-1' });
  await waitFor(() => release);
  const queued = await engine.createTask({ prompt: 'queued', cwd, isolation: 'shared', workerId: 'worker-1' });
  await engine.cancelTask(queued.id); assert.equal(signal.aborted, false);
  release({ result: 'completed' }); await waitFor(() => engine.getTask(active.id).status === 'succeeded');
  assert.equal(engine.getTask(queued.id).status, 'cancelled');
});

test('failed runner retains its thread and partial result for explicit continuation', async t => {
  let count = 0;
  const { engine, cwd } = await continuationFixture(t, { runner: async ({ threadId, onEvent }) => {
    count++;
    if (count === 1) {
      onEvent({ type: 'output', stream: 'stdout', value: { type: 'thread.started', thread_id: 'failed-thread' } });
      throw Object.assign(new Error('temporary failure'), { result: { threadId: 'failed-thread', lastMessage: 'partial work' } });
    }
    assert.equal(threadId, 'failed-thread'); return { result: { threadId, lastMessage: 'recovered' } };
  } });
  const root = await engine.createTask({ prompt: 'recover', cwd, isolation: 'shared' });
  await waitFor(() => engine.getTask(root.id).status === 'failed');
  assert.equal(engine.getTask(root.id).threadId, 'failed-thread'); assert.equal(engine.getTask(root.id).result.lastMessage, 'partial work');
  const next = await engine.continueTask(root.id); await waitFor(() => engine.getTask(next.id).status === 'succeeded');
  assert.equal(engine.getTask(next.id).conversationTurns, 2);
});

test('Claude session IDs are persisted during execution and reused after cancellation', async t => {
  const calls = [];
  const { engine, cwd } = await continuationFixture(t, { runner: ({ threadId, onEvent, signal }) => {
    calls.push(threadId);
    if (calls.length > 1) return Promise.resolve({ result: { threadId, lastMessage: 'continued' } });
    onEvent({ type: 'output', stream: 'stdout', value: { type: 'system', session_id: 'claude-session-live' } });
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => {
      const error = Object.assign(new Error('cancelled'), { code: 'CANCELLED', threadId: 'claude-session-live' });
      reject(error);
    }, { once: true }));
  } });
  const task = await engine.createTask({ prompt: 'inspect', cwd, isolation: 'shared', agentId: 'claude-code', agentName: 'Claude Code', runnerKind: 'claude' });
  await waitFor(() => engine.getTask(task.id).threadId === 'claude-session-live');
  await engine.cancelTask(task.id);
  await waitFor(() => engine.snapshot().workers.every(worker => worker.status === 'idle'));
  const saved = JSON.parse(await readFile(join(engine.dataDir, 'state.json'), 'utf8')).tasks.find(item => item.id === task.id);
  assert.equal(saved.status, 'cancelled');
  assert.equal(saved.threadId, 'claude-session-live');

  const next = await engine.continueTask(task.id, { prompt: 'continue' });
  await waitFor(() => engine.getTask(next.id).status === 'succeeded');
  assert.equal(calls[1], 'claude-session-live');
  assert.equal(engine.getTask(next.id).runnerKind, 'claude');
});

test('continuations sharing a reused worktree are serialized across workers', async t => {
  const data = await temp(); const repo = await gitRepo();
  let running = 0; let peak = 0; const paths = [];
  const engine = new TaskEngine({ dataDir: data, maxConcurrency: 2, runner: async ({ cwd }) => {
    paths.push(cwd); running++; peak = Math.max(peak, running);
    await new Promise(resolve => setTimeout(resolve, 40)); running--;
    await writeFile(join(cwd, 'retained.txt'), 'uncommitted task changes');
    return { result: { threadId: 'worktree-thread', lastMessage: 'changed worktree' } };
  } });
  await engine.init();
  t.after(async () => { await engine.close(); await rm(data, { recursive: true, force: true }); await rm(repo, { recursive: true, force: true }); });
  const root = await engine.createTask({ prompt: 'worktree objective', cwd: repo, workerId: 'worker-1' });
  await waitFor(() => engine.getTask(root.id).status === 'succeeded');
  // Hold the queue to assign distinct worker affinities to two branches of the
  // same terminal task; both still need the same execution-directory lock.
  engine._pumping = true;
  const a = await engine.continueTask(root.id); const b = await engine.continueTask(root.id);
  engine.tasks.get(b.id).workerId = 'worker-2'; engine._pumping = false; engine._pump();
  await waitFor(() => [a, b].every(task => engine.getTask(task.id).status === 'succeeded'));
  assert.equal(peak, 1); assert.equal(new Set(paths).size, 1);
  assert.equal(engine.getTask(a.id).branch, engine.getTask(root.id).branch);
  assert.equal(await readFile(join(paths[0], 'retained.txt'), 'utf8'), 'uncommitted task changes');
});

test('shutdown persists interrupted state and late runner results cannot replace it', async t => {
  let release;
  const { engine, cwd, data } = await continuationFixture(t, { runner: ({ signal }) => new Promise(resolve => {
    release = resolve; signal.addEventListener('abort', () => resolve({ result: 'late success' }), { once: true });
  }) });
  const root = await engine.createTask({ prompt: 'shutdown', cwd, isolation: 'shared' });
  await waitFor(() => release); await engine.close();
  assert.equal(engine.getTask(root.id).status, 'interrupted'); assert.equal(engine.getTask(root.id).result, null);
  const saved = JSON.parse(await readFile(join(data, 'state.json'), 'utf8'));
  assert.equal(saved.tasks.find(task => task.id === root.id).status, 'interrupted');
});

test('old ancestors and queued sibling continuations cannot bypass a thread turn limit', async t => {
  const { engine, cwd, calls } = await continuationFixture(t, { maxConversationTurns: 2 });
  const root = await engine.createTask({ prompt: 'bounded objective', cwd, isolation: 'shared' });
  await waitFor(() => engine.getTask(root.id).status === 'succeeded');
  engine._pumping = true;
  const first = await engine.continueTask(root.id, { prompt: 'first sibling' });
  const second = await engine.continueTask(root.id, { prompt: 'second sibling' });
  assert.equal(first.threadId, 'thread-1'); assert.equal(second.threadId, 'thread-1');
  engine._pumping = false; engine._pump();
  await waitFor(() => [first, second].every(task => engine.getTask(task.id).status === 'succeeded'));
  assert.equal(calls[1].threadId, 'thread-1'); assert.equal(calls[2].threadId, null);
  assert.match(calls[2].prompt, /result-2/); assert.match(calls[2].prompt, /second sibling/);
  assert.equal(engine.getTask(second.id).conversationTurns, 1);
  const fromOldRoot = await engine.continueTask(root.id, { prompt: 'old ancestor' });
  await waitFor(() => engine.getTask(fromOldRoot.id).status === 'succeeded');
  assert.equal(calls[3].threadId, null); assert.match(calls[3].prompt, /result-2/);
  assert.equal(calls.filter(call => call.threadId === 'thread-1').length, 1);
});

test('close flushes ordered event writes and ignores late runner events', async t => {
  let lateEvent;
  const { engine, cwd, data } = await continuationFixture(t, { runner: async ({ onEvent }) => {
    lateEvent = onEvent;
    for (let i = 0; i < 80; i++) onEvent({ type: 'output', value: `line-${i}` });
    return { result: 'done' };
  } });
  const root = await engine.createTask({ prompt: 'event flush', cwd, isolation: 'shared' });
  await waitFor(() => engine.getTask(root.id).status === 'succeeded'); await engine.close();
  const path = join(data, 'events', `${root.id}.jsonl`);
  const text = await readFile(path, 'utf8');
  const events = text.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.filter(event => event.type === 'output').length, 80);
  assert.deepEqual(events.map(event => event.id), Array.from({ length: events.length }, (_, i) => i + 1));
  assert.equal(events.at(-1).type, 'succeeded');
  lateEvent({ type: 'output', value: 'must be ignored' });
  assert.equal(await readFile(path, 'utf8'), text);
});

test('persistence can recover after an earlier failed write', async t => {
  const { engine, data } = await continuationFixture(t);
  const target = join(data, 'state.json'); await rm(target); await mkdir(target);
  await assert.rejects(engine._persist()); await rm(target, { recursive: true });
  await engine._persist(); assert.ok(Array.isArray(JSON.parse(await readFile(target, 'utf8')).tasks));
});

test('closed engine rejects task lifecycle mutations without persisting queued work', async t => {
  const { engine, cwd, data } = await continuationFixture(t);
  const task = await engine.createTask({ prompt: 'finish before close', cwd, isolation: 'shared' });
  await waitFor(() => engine.getTask(task.id).status === 'succeeded');
  await engine.close();

  await assert.rejects(engine.createTask({ prompt: 'new after close', cwd, isolation: 'shared' }), /closing or closed/);
  await assert.rejects(engine.continueTask(task.id, { prompt: 'continue after close' }), /closing or closed/);
  await assert.rejects(engine.retryTask(task.id), /closing or closed/);
  await assert.rejects(engine.cancelTask(task.id), /closing or closed/);
  const saved = JSON.parse(await readFile(join(data, 'state.json'), 'utf8'));
  assert.equal(saved.tasks.length, 1);
  assert.equal(saved.tasks[0].status, 'succeeded');
});
