import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { runCodex } from '../src/engine.mjs';

function fakeProcess(script) {
  const invocation = {};
  const spawnProcess = (file, args, options) => {
    Object.assign(invocation, { file, args, options });
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    invocation.input = '';
    child.stdin.on('data', chunk => { invocation.input += chunk.toString(); });
    queueMicrotask(() => script(child));
    return child;
  };
  return { invocation, spawnProcess };
}
const run = options => runCodex({ cwd: process.cwd(), prompt: '继续目标', codexCommand: ['fake-codex', '--prefix'], ...options });
const line = value => `${JSON.stringify(value)}\n`;

test('runner consumes stderr exactly once across partial lines and preserves full diagnostics', async () => {
  const events = [];
  const fake = fakeProcess(child => {
    child.stderr.write('first\npar'); child.stderr.write('tial\nfinal'); child.emit('close', 7, null);
  });
  await assert.rejects(run({ ...fake, onEvent: event => events.push(event) }), error => {
    assert.equal(error.message, 'first\npartial\nfinal'); assert.equal(error.exitCode, 7); return true;
  });
  assert.deepEqual(events.map(event => event.value), ['first', 'partial', 'final']);
});

test('runner decodes split UTF8 bytes and flushes final JSON without newline', async () => {
  const events = [];
  const fake = fakeProcess(child => {
    const bytes = Buffer.from(line({ type: 'thread.started', thread_id: '线程' }) + line({ type: 'item.completed', item: { type: 'agent_message', text: '你好🌏' } }) + JSON.stringify({ type: 'turn.completed' }));
    for (const byte of bytes) child.stdout.write(Buffer.from([byte]));
    const warning = Buffer.from('警告🌏');
    for (const byte of warning) child.stderr.write(Buffer.from([byte]));
    child.emit('close', 0, null);
  });
  const output = await run({ ...fake, onEvent: event => events.push(event) });
  assert.equal(output.result.threadId, '线程'); assert.equal(output.result.lastMessage, '你好🌏');
  assert.equal(events.at(-1).value, '警告🌏'); assert.equal(fake.invocation.input, '继续目标');
});

test('runner retains thread and final message after more than the event retention limit', async () => {
  const fake = fakeProcess(child => {
    child.stdout.write(line({ type: 'thread.started', thread_id: 'retained-thread' }));
    child.stdout.write(line({ type: 'item.completed', item: { type: 'agent_message', text: 'retained result' } }));
    for (let i = 0; i < 1200; i++) child.stdout.write(line({ type: 'turn.progress', i }));
    child.stdout.write(line({ type: 'turn.completed' }));
    child.emit('close', 0, null);
  });
  const output = await run(fake);
  assert.equal(output.result.threadId, 'retained-thread'); assert.equal(output.result.lastMessage, 'retained result');
  assert.equal(output.result.eventCount, 1203);
});

test('runner resumes the specified thread with literal argv and stdin prompt', async () => {
  const fake = fakeProcess(child => {
    child.stdout.write(line({ type: 'item.completed', item: { type: 'agent_message', text: 'resumed' } }));
    child.stdout.write(line({ type: 'turn.completed' }));
    child.emit('close', 0, null);
  });
  const output = await run({ ...fake, cwd: 'some workspace', threadId: 'known-id', model: 'gpt-test' });
  assert.deepEqual(fake.invocation.args, ['--prefix', 'exec', '--json', '--color', 'never', '--sandbox', 'workspace-write', '-C', 'some workspace', '--model', 'gpt-test', 'resume', 'known-id', '-']);
  assert.equal(fake.invocation.options.shell, false); assert.equal(output.result.threadId, 'known-id');
});

test('runner preserves thread metadata when Codex reports failure with exit zero', async () => {
  const fake = fakeProcess(child => {
    child.stdout.write(line({ type: 'thread.started', thread_id: 'failed-thread' }));
    child.stdout.write(line({ type: 'turn.failed', error: { message: 'authentication failed' } }));
    child.emit('close', 0, null);
  });
  await assert.rejects(run(fake), error => {
    assert.equal(error.message, 'authentication failed'); assert.equal(error.threadId, 'failed-thread'); return true;
  });
});

test('runner allows a transient protocol error followed by a completed turn', async () => {
  const fake = fakeProcess(child => {
    child.stdout.write(line({ type: 'error', message: 'Reconnecting 1/5' }));
    child.stdout.write(line({ type: 'item.completed', item: { type: 'agent_message', text: 'recovered' } }));
    child.stdout.write(line({ type: 'turn.completed', usage: {} }));
    child.emit('close', 0, null);
  });
  const output = await run(fake); assert.equal(output.result.lastMessage, 'recovered');
});

test('runner rejects zero exit without a completed turn or completed agent message', async () => {
  const incomplete = fakeProcess(child => {
    child.stdout.write(line({ type: 'thread.started', thread_id: 'partial-thread' }));
    child.stdout.write(line({ type: 'item.completed', item: { type: 'agent_message', text: 'partial result' } }));
    child.emit('close', 0, null);
  });
  await assert.rejects(run(incomplete), error => {
    assert.match(error.message, /without a completed turn/);
    assert.equal(error.threadId, 'partial-thread');
    assert.equal(error.result.lastMessage, 'partial result');
    return true;
  });

  const noMessage = fakeProcess(child => {
    child.stdout.write(line({ type: 'turn.completed' }));
    child.emit('close', 0, null);
  });
  await assert.rejects(run(noMessage), /without an agent message/);
});

test('runner handles process launch failure and stdin EPIPE without uncaught events', async () => {
  const launch = fakeProcess(child => child.emit('error', Object.assign(new Error('not found'), { code: 'ENOENT' })));
  await assert.rejects(run(launch), { code: 'ENOENT', message: 'not found' });
  const pipe = fakeProcess(child => {
    child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    child.stderr.write('invalid CLI option\n'); child.emit('close', 2, null);
  });
  await assert.rejects(run(pipe), { code: 'EPIPE', message: 'invalid CLI option', exitCode: 2 });
});

test('runner bounds stderr diagnostics and rejects oversized unterminated lines', async () => {
  const fake = fakeProcess(child => {
    for (let i = 0; i < 100; i++) child.stderr.write(`${'x'.repeat(1000)}\n`);
    child.emit('close', 3, null);
  });
  await assert.rejects(run(fake), error => { assert.ok(error.message.length <= 65536); return true; });
  const large = fakeProcess(child => { child.stdout.write('x'.repeat(1024 * 1024 + 1)); child.emit('close', 0, null); });
  await assert.rejects(run(large), /line exceeds/);
  const largeLine = fakeProcess(child => { child.stdout.write(`${'x'.repeat(1024 * 1024 + 1)}\n`); child.emit('close', 0, null); });
  await assert.rejects(run(largeLine), /line exceeds/);
});

test('runner does not start a process for an already cancelled request', async () => {
  const controller = new AbortController(); controller.abort(); let spawned = false;
  await assert.rejects(run({ signal: controller.signal, spawnProcess: () => { spawned = true; } }), { code: 'CANCELLED' });
  assert.equal(spawned, false);
});
