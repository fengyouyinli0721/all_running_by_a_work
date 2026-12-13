import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBridge } from '../src/server.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const run = (dataDir, ...args) => exec(process.execPath, [cli, ...args, '--data-dir', dataDir], { windowsHide: true, timeout: 15000 });
const json = async (dataDir, ...args) => JSON.parse((await run(dataDir, ...args)).stdout);
async function finish(engine, id) {
  for (let i = 0; i < 200; i++) {
    const task = engine.getTask(id);
    if (task?.status === 'succeeded') return task;
    if (task?.status === 'failed') throw new Error(task.error);
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error('CLI task did not finish');
}

test('CLI submits literal arguments and resumes or hands off the exact saved task', async t => {
  const root = await mkdtemp(join(tmpdir(), 'araw-cli-'));
  const dataDir = join(root, 'service'); const cwd = join(root, '项目 with spaces');
  await mkdir(cwd);
  const calls = [];
  const bridge = await startBridge({ dataDir, port: 0, runner: async input => {
    calls.push(input);
    return { result: { threadId: input.threadId || `cli-thread-${calls.length}`, lastMessage: `CLI_OK_${calls.length}` } };
  } });
  t.after(async () => { await bridge.close(); await rm(root, { recursive: true, force: true }); });
  const prompt = '检查中文路径\nLiteral $(never-execute) `echo` & | <script>';
  const task = await json(dataDir, 'submit', '--cwd', cwd, '--prompt', prompt, '--title', 'CLI 验收', '--worker', 'worker-2', '--model', 'fixture-model', '--shared');
  const first = await finish(bridge.engine, task.id);
  assert.equal(first.workerId, 'worker-2'); assert.equal(first.isolation, 'shared');
  assert.equal(first.title, 'CLI 验收'); assert.equal(calls[0].prompt, prompt); assert.equal(calls[0].model, 'fixture-model');
  assert.equal((await json(dataDir, 'status', task.id)).result.lastMessage, 'CLI_OK_1');
  const next = (await json(dataDir, 'continue', task.id, '--prompt', '继续验证')).task;
  await finish(bridge.engine, next.id);
  assert.equal(calls[1].threadId, first.threadId); assert.equal(next.executionCwd, first.executionCwd);
  const handed = (await json(dataDir, 'continue', next.id, '--fresh-session', '--prompt', '完成交付')).task;
  const last = await finish(bridge.engine, handed.id);
  assert.notEqual(last.threadId, first.threadId); assert.equal(handed.rootTaskId, task.id);
  assert.ok(calls[2].prompt.includes(prompt)); assert.match(calls[2].prompt, /CLI_OK_2/);
  const snapshot = await json(dataDir, 'status');
  assert.equal(snapshot.tasks.length, 3);
  assert.ok(!(await run(dataDir, 'status')).stdout.includes(bridge.info.token));
});

test('CLI returns a nonzero exit and an actionable error for invalid input or missing tasks', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'araw-cli-errors-'));
  const bridge = await startBridge({ dataDir, port: 0, runner: async () => ({ result: 'done' }) });
  t.after(async () => { await bridge.close(); await rm(dataDir, { recursive: true, force: true }); });
  for (const [args, expected] of [
    [['submit'], /submit requires --cwd and --prompt/],
    [['continue'], /continue requires TASK_ID/],
    [['submit', '--prompt'], /--prompt needs a value/],
    [['status', 'missing'], /Task not found/],
    [['unknown'], /Unknown command/],
  ]) {
    await assert.rejects(run(dataDir, ...args), error => {
      assert.equal(error.code, 1); assert.match(error.stderr, expected);
      assert.ok(!error.stderr.includes(bridge.info.token)); return true;
    });
  }
});

test('CLI rejects malformed or non-loopback discovery before making a request', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'araw-cli-discovery-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await assert.rejects(run(dataDir, 'status'), error => { assert.match(error.stderr, /Bridge is not running/); return true; });
  for (const url of ['https://example.invalid/', 'http://127.0.0.1:1/path', 'http://127.0.0.1:1/?token=x', 'http://user:pass@127.0.0.1:1/']) {
    await writeFile(join(dataDir, 'bridge.json'), JSON.stringify({ url, token: 'a'.repeat(64) }));
    await assert.rejects(run(dataDir, 'status'), error => { assert.match(error.stderr, /Invalid bridge discovery/); return true; });
  }
});

test('CLI commander creates a child window and can inspect and continue it', async t => {
  const root = await mkdtemp(join(tmpdir(), 'araw-cli-command-'));
  const dataDir = join(root, 'data'); const cwd = join(root, 'project'); await mkdir(cwd);
  const bridge = await startBridge({ dataDir, port: 0, runner: async ({ task, threadId }) => ({ result: { threadId: threadId || task.id, lastMessage: 'CHILD_OK' } }) });
  t.after(async () => { await bridge.close(); await rm(root, { recursive: true, force: true }); });
  const leader = await bridge.engine.createTask({ cwd, prompt: 'coordinate', isolation: 'shared' });
  const delegated = await json(dataDir, 'delegate', leader.id, '--agent', 'dsh-host', '--prompt', 'inspect tests', '--shared');
  assert.equal(delegated.results.length, 1); assert.equal(delegated.results[0].ok, true);
  const child = delegated.results[0].task;
  assert.equal(child.parentTaskId, leader.id); assert.equal(child.runnerKind, 'dsh');
  await finish(bridge.engine, child.id);
  const claudeDispatch = await json(dataDir, 'submit', '--cwd', cwd, '--prompt', 'review the implementation', '--agent', 'claude-code', '--shared');
  assert.equal(claudeDispatch.agentId, 'claude-code');
  assert.equal(claudeDispatch.runnerKind, 'claude');
  assert.equal(claudeDispatch.agentName, 'Claude Code');
  await finish(bridge.engine, claudeDispatch.id);
  const listed = await json(dataDir, 'children', leader.id);
  assert.equal(listed.children[0].result.lastMessage, 'CHILD_OK');
  const next = (await json(dataDir, 'continue', child.id, '--prompt', 'review again')).task;
  const continued = await finish(bridge.engine, next.id);
  assert.equal(continued.parentTaskId, leader.id); assert.equal(continued.threadId, child.id);
});
