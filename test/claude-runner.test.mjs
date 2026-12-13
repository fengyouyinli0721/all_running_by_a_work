import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveClaudeCommand, runClaude } from '../src/claude-runner.mjs';

function fakeChild(schedule) {
  const child = new EventEmitter();
  child.pid = 34567;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => { child.killed = true; return true; };
  queueMicrotask(() => schedule(child));
  return child;
}

function jsonLine(value) { return `${JSON.stringify(value)}\n`; }

test('Claude Code npm shim resolves its packaged native Windows executable', async t => {
  const root = await mkdtemp(join(tmpdir(), 'araw-claude-shim-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const shim = join(root, 'claude.ps1');
  const executable = join(root, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  await mkdir(join(root, 'node_modules', '@anthropic-ai', 'claude-code', 'bin'), { recursive: true });
  await writeFile(executable, 'fake executable');
  const resolved = await resolveClaudeCommand(shim);
  assert.deepEqual(resolved, { file: executable, prefix: [] });
});

test('Claude runner uses print stream-json, exact coordination permission and cleans only nested marker env', async t => {
  const root = await mkdtemp(join(tmpdir(), 'araw-claude-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tools = join(root, 'agent-tools');
  await mkdir(tools);
  const coordination = join(tools, 'coordination.mjs');
  await writeFile(coordination, '');
  const environment = { CLAUDECODE: '1', ANTHROPIC_API_KEY: 'keep-me', CLAUDE_CODE_ENTRYPOINT: 'keep-entrypoint', PATH: 'path' };
  let invocation;
  const outputEvents = [];
  const result = await runClaude({
    cwd: root, prompt: 'inspect the project', model: 'sonnet', additionalDirectories: [tools], environment,
    claudeCommand: ['claude-test', '--shim'], onEvent: event => outputEvents.push(event),
    spawnProcess(file, args, options) {
      invocation = { file, args, options };
      return fakeChild(child => {
        child.stdout.write(jsonLine({ type: 'system', session_id: 'session-claude-1' }));
        const assistantLine = Buffer.from(jsonLine({ type: 'assistant', message: { content: [{ type: 'text', text: '你好Claude' }] } }));
        const splitAt = assistantLine.indexOf(Buffer.from('你')) + 1;
        child.stdout.write(assistantLine.subarray(0, splitAt));
        child.stdout.write(assistantLine.subarray(splitAt));
        child.stdout.end(jsonLine({ type: 'result', subtype: 'success', result: '完成' }));
        child.stderr.end();
        child.emit('close', 0, null);
      });
    },
  });

  assert.equal(invocation.file, 'claude-test');
  assert.deepEqual(invocation.args.slice(0, 7), ['--shim', '--print', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits']);
  assert.ok(invocation.args.includes('--permission-prompts') && invocation.args.includes('none'));
  assert.ok(invocation.args.includes('--add-dir') && invocation.args.includes(resolve(tools)));
  assert.ok(invocation.args.includes('--allowedTools'));
  const rule = invocation.args[invocation.args.indexOf('--allowedTools') + 1];
  assert.equal(rule, `Bash(node "${coordination}" *)`);
  assert.ok(invocation.args.indexOf('--add-dir') > invocation.args.indexOf('--allowedTools'), 'a following option terminates the variadic allowedTools list before the prompt');
  assert.ok(invocation.args.includes('--model') && invocation.args.includes('sonnet'));
  assert.deepEqual(invocation.args.slice(-2), ['--', 'inspect the project']);
  assert.equal(invocation.options.cwd, root);
  assert.equal(invocation.options.shell, false);
  assert.equal(invocation.options.stdio[0], 'ignore');
  assert.equal(invocation.options.env.CLAUDECODE, undefined);
  assert.equal(invocation.options.env.ANTHROPIC_API_KEY, 'keep-me');
  assert.equal(invocation.options.env.CLAUDE_CODE_ENTRYPOINT, 'keep-entrypoint');
  assert.equal(environment.CLAUDECODE, '1', 'parent environment is not mutated');
  assert.equal(result.result.threadId, 'session-claude-1');
  assert.equal(result.result.lastMessage, '完成');
  assert.equal(result.result.resultSubtype, 'success');
  assert.ok(outputEvents.some(event => event.value?.type === 'result'));
});

test('Claude runner resumes the saved session and does not grant coordinator tools when unavailable', async () => {
  let argsSeen;
  const result = await runClaude({
    cwd: 'C:/project', prompt: 'continue', threadId: 'saved-session', claudeCommand: ['claude-test'],
    spawnProcess(_file, args) {
      argsSeen = args;
      return fakeChild(child => {
        child.stdout.end(`${jsonLine({ type: 'system', session_id: 'saved-session' })}${jsonLine({ type: 'result', subtype: 'success', result: 'continued' })}`);
        child.stderr.end(); child.emit('close', 0, null);
      });
    },
  });
  assert.equal(argsSeen.at(-4), '--resume');
  assert.equal(argsSeen.at(-3), 'saved-session');
  assert.deepEqual(argsSeen.slice(-2), ['--', 'continue']);
  assert.ok(!argsSeen.includes('--allowedTools'));
  assert.equal(result.result.threadId, 'saved-session');
});

test('Claude runner rejects failed result events and retains session and partial output', async () => {
  await assert.rejects(runClaude({ cwd: '.', prompt: 'fail', spawnProcess() {
    return fakeChild(child => {
      child.stdout.end(`${jsonLine({ type: 'system', session_id: 'partial-session' })}${jsonLine({ type: 'assistant', message: { content: [{ type: 'text', text: 'partial answer' }] } })}${jsonLine({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['tool denied'] })}`);
      child.stderr.end('diagnostic'); child.emit('close', 0, null);
    });
  } }), error => {
    assert.match(error.message, /tool denied/);
    assert.equal(error.threadId, 'partial-session');
    assert.equal(error.result.lastMessage, 'partial answer');
    return true;
  });
});

test('Claude runner preserves thread metadata when cancelled before launch', async () => {
  const controller = new AbortController(); controller.abort();
  let launched = false;
  await assert.rejects(runClaude({ cwd: '.', prompt: 'cancel', threadId: 'known-session', signal: controller.signal,
    spawnProcess() { launched = true; throw new Error('must not launch'); },
  }), error => error.code === 'CANCELLED' && error.threadId === 'known-session');
  assert.equal(launched, false);
});

test('Claude runner returns cancellation when the active task is aborted', async () => {
  const controller = new AbortController();
  let child;
  const pending = runClaude({ cwd: '.', prompt: 'cancel active', signal: controller.signal, claudeCommand: ['claude-test'], spawnProcess() {
    child = fakeChild(process => {
      controller.abort();
      process.emit('close', 1, 'SIGTERM');
    });
    return child;
  } });
  await assert.rejects(pending, error => error.code === 'CANCELLED');
  assert.ok(child);
  assert.equal(controller.signal.aborted, true);
});
