import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { resolve } from 'node:path';
import { runDsh } from '../src/dsh-runner.mjs';

function fakeProcess(script) {
  const invocation = {};
  const spawnProcess = (file, args, options) => {
    Object.assign(invocation, { file, args, options });
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    invocation.input = ''; child.stdin.on('data', chunk => { invocation.input += chunk.toString(); });
    queueMicrotask(() => script(child)); return child;
  };
  return { invocation, spawnProcess };
}
const run = options => runDsh({ cwd: 'C:/repo', prompt: '检查项目', dshCommand: ['dsh-bin'], ...options });
const line = value => `${JSON.stringify(value)}\n`;

test('DSH runner parses session, text and final events and resumes the exact session', async () => {
  const fake = fakeProcess(child => {
    child.stdout.write(line({ type: 'session', sessionId: 'session-abc' }));
    child.stdout.write(line({ type: 'status', phase: 'turn_start', turn: 1 }));
    child.stdout.write(line({ type: 'text', text: '你好' }));
    child.stdout.write(line({ type: 'final', sessionId: 'session-abc', reason: { kind: 'completed' }, text: '你好 DSH' }));
    child.emit('close', 0, null);
  });
  const output = await run({ ...fake, threadId: 'session-abc', additionalDirectories: ['C:/agent-tools'] });
  assert.deepEqual(fake.invocation.args, ['--profile', 'headless', '--json', '--permission-mode', 'workspace-write', '--approval-policy', 'never', '--add-dir', 'C:/repo', '--add-dir', resolve('C:/agent-tools'), '--session-id', 'session-abc', '-']);
  assert.equal(fake.invocation.options.shell, false); assert.equal(fake.invocation.input, '检查项目');
  assert.equal(output.result.threadId, 'session-abc'); assert.equal(output.result.lastMessage, '你好 DSH');
});

test('DSH runner preserves partial session metadata on failure', async () => {
  const fake = fakeProcess(child => {
    child.stdout.write(line({ type: 'session', sessionId: 'session-failed' }));
    child.stdout.write(line({ type: 'error', message: 'provider failed' }));
    child.emit('close', 1, null);
  });
  await assert.rejects(run(fake), error => { assert.equal(error.threadId, 'session-failed'); assert.match(error.message, /provider failed|code 1/); return true; });

});

test('DSH runner rejects failed terminal reasons even on zero exit and preserves split UTF8', async () => {
  const fake = fakeProcess(child => {
    const bytes = Buffer.from(line({ type: 'session', sessionId: 'session-中文' }) + JSON.stringify({ type: 'final', sessionId: 'session-中文', text: '部分🌏', reason: { kind: 'error' } }));
    for (const byte of bytes) child.stdout.write(Buffer.from([byte]));
    child.emit('close', 0, null);
  });
  await assert.rejects(run(fake), error => {
    assert.match(error.message, /DSH run error/); assert.equal(error.result.lastMessage, '部分🌏');
    assert.equal(error.threadId, 'session-中文'); return true;
  });
});

test('DSH runner does not launch an already cancelled request', async () => {
  const controller = new AbortController(); controller.abort(); let spawned = false;
  await assert.rejects(run({ signal: controller.signal, spawnProcess: () => { spawned = true; } }), { code: 'CANCELLED' });
  assert.equal(spawned, false);
});
