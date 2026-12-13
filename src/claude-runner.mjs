import { execFile, spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const LINE_LIMIT = 1024 * 1024;
const DIAGNOSTIC_LIMIT = 64 * 1024;

async function exists(path) { try { await access(path); return true; } catch { return false; } }

async function fromShim(path) {
  const packageRoot = join(dirname(path), 'node_modules', '@anthropic-ai', 'claude-code');
  const native = join(packageRoot, 'bin', 'claude.exe');
  if (await exists(native)) return { file: native, prefix: [] };
  const cli = join(packageRoot, 'cli.js');
  return await exists(cli) ? { file: process.execPath, prefix: [cli] } : null;
}

function claudeChildEnvironment(environment = process.env) {
  const childEnv = { ...environment };
  for (const key of Object.keys(childEnv)) {
    if (key.toUpperCase() === 'CLAUDECODE') delete childEnv[key];
  }
  return childEnv;
}

async function coordinationToolRule(additionalDirectories) {
  for (const directory of additionalDirectories) {
    const script = join(resolve(directory), 'coordination.mjs');
    if (await exists(script)) return `Bash(node "${script}" *)`;
  }
  return null;
}

/** Resolve npm shims to Claude Code's Node entry point without invoking a shell. */
export async function resolveClaudeCommand(explicit = process.env.CLAUDE_CODE_CLI_PATH) {
  if (Array.isArray(explicit) && explicit.length) return { file: String(explicit[0]), prefix: explicit.slice(1).map(String) };
  const raw = explicit ? String(explicit) : '';
  if (raw && raw.toLowerCase().endsWith('.js')) return { file: process.execPath, prefix: [resolve(raw)] };
  if (raw && /\.(?:cmd|ps1)$/i.test(raw)) {
    const result = await fromShim(resolve(raw));
    if (result) return result;
    throw new Error('Claude Code shim found but its adjacent @anthropic-ai/claude-code/cli.js is missing');
  }
  if (raw && /[\\/]/.test(raw)) return { file: resolve(raw), prefix: [] };

  const candidates = [];
  if (process.platform === 'win32' && process.env.APPDATA) {
    const packageRoot = join(process.env.APPDATA, 'npm', 'node_modules', '@anthropic-ai', 'claude-code');
    candidates.push(join(packageRoot, 'bin', 'claude.exe'), join(packageRoot, 'cli.js'));
  }
  for (const candidate of candidates) {
    if (!await exists(candidate)) continue;
    return candidate.toLowerCase().endsWith('.js') ? { file: process.execPath, prefix: [candidate] } : { file: candidate, prefix: [] };
  }
  try {
    const result = await execFileAsync(process.platform === 'win32' ? 'where.exe' : 'which', [raw || 'claude'], { windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024 });
    for (const entry of String(result.stdout || '').split(/\r?\n/).map(value => value.trim()).filter(Boolean)) {
      if (/\.(?:cmd|ps1)$/i.test(entry)) {
        const shim = await fromShim(entry);
        if (shim) return shim;
      } else return { file: entry.toLowerCase().endsWith('.js') ? process.execPath : entry, prefix: entry.toLowerCase().endsWith('.js') ? [resolve(entry)] : [] };
    }
  } catch { /* use the regular PATH executable fallback below */ }
  return { file: raw || (process.platform === 'win32' ? 'claude.exe' : 'claude'), prefix: [] };
}

function killProcessTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, shell: false, stdio: 'ignore' });
    killer.on('error', () => { try { child.kill(); } catch {} });
    return;
  }
  try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
}

/** Run Claude Code in print/JSONL mode and translate its events to bridge output. */
export async function runClaude({ cwd, prompt, model, signal, onEvent, threadId = null, claudeCommand, spawnProcess = spawn, environment = process.env, additionalDirectories = [] }) {
  const command = await resolveClaudeCommand(claudeCommand);
  if (signal?.aborted) throw Object.assign(new Error('Process cancelled'), { code: 'CANCELLED', threadId });
  const args = [...command.prefix, '--print', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--permission-prompts', 'none'];
  const coordinationRule = await coordinationToolRule(additionalDirectories);
  if (coordinationRule) args.push('--allowedTools', coordinationRule);
  for (const directory of additionalDirectories) args.push('--add-dir', resolve(directory));
  if (model) args.push('--model', String(model));
  if (threadId) args.push('--resume', String(threadId));
  args.push('--', String(prompt ?? ''));

  let child;
  try {
    child = spawnProcess(command.file, args, { cwd, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], env: claudeChildEnvironment(environment) });
  } catch (error) { throw Object.assign(error instanceof Error ? error : new Error(String(error)), { threadId }); }

  let settled = false; let sessionId = threadId; let lastMessage = null; let eventCount = 0; let finalSeen = false; let resultSubtype = null;
  let protocolError = null; let stderrTail = ''; let ioError = null; let parseError = null;
  const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
  const buffers = { stdout: '', stderr: '' };
  const emitLine = (stream, line) => {
    if (!line) return;
    let value;
    try { value = JSON.parse(line); } catch { value = line; }
    eventCount++;
    if (stream === 'stdout' && value && typeof value === 'object') {
      if (typeof value.session_id === 'string') sessionId = value.session_id;
      if (value.type === 'assistant') {
        const blocks = value.message?.content;
        if (Array.isArray(blocks)) {
          const text = blocks.filter(block => block?.type === 'text').map(block => block.text || '').join('');
          if (text) lastMessage = text;
        }
      }
      if (value.type === 'stream_event' && value.event?.type === 'content_block_delta' && typeof value.event.delta?.text === 'string') {
        lastMessage = (lastMessage || '') + value.event.delta.text;
      }
      if (value.type === 'result') {
        finalSeen = true; resultSubtype = value.subtype || null;
        if (typeof value.result === 'string') lastMessage = value.result;
        if (value.is_error || (resultSubtype && resultSubtype !== 'success')) {
          protocolError = value.errors?.join('; ') || value.result || `Claude Code ${resultSubtype}`;
        }
      }
    }
    onEvent?.({ type: 'output', stream, value });
  };
  const consume = (stream, text, flush = false) => {
    if (stream === 'stderr') stderrTail = (stderrTail + text).slice(-DIAGNOSTIC_LIMIT);
    buffers[stream] += text;
    let newline;
    while ((newline = buffers[stream].indexOf('\n')) !== -1) {
      if (newline > LINE_LIMIT) throw new Error(`Claude ${stream} line exceeds ${LINE_LIMIT} characters`);
      const line = buffers[stream].slice(0, newline).replace(/\r$/, ''); buffers[stream] = buffers[stream].slice(newline + 1); emitLine(stream, line);
    }
    if (buffers[stream].length > LINE_LIMIT) throw new Error(`Claude ${stream} line exceeds ${LINE_LIMIT} characters`);
    if (flush && buffers[stream]) { emitLine(stream, buffers[stream].replace(/\r$/, '')); buffers[stream] = ''; }
  };
  const abort = () => { if (!settled) killProcessTree(child); };
  const failIO = error => { ioError ||= error instanceof Error ? error : new Error(String(error)); abort(); };
  const onData = stream => chunk => { if (parseError) return; try { consume(stream, decoders[stream].write(chunk)); } catch (error) { parseError = error; failIO(error); } };
  const stdoutData = onData('stdout'); const stderrData = onData('stderr');
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const completion = new Promise((resolveExit, rejectExit) => {
      child.once('error', rejectExit); child.once('close', (code, signalName) => resolveExit({ code, signalName }));
    });
    child.stdout.on('data', stdoutData); child.stderr.on('data', stderrData);
    child.stdout.on('error', failIO); child.stderr.on('error', failIO);
    const exit = await completion;
    consume('stdout', decoders.stdout.end(), true); consume('stderr', decoders.stderr.end(), true);
    if (signal?.aborted) throw Object.assign(new Error('Process cancelled'), { code: 'CANCELLED', exitCode: exit.code });
    if (parseError || ioError || protocolError || exit.code !== 0 || !finalSeen) {
      const error = new Error(parseError?.message || protocolError || stderrTail.trim() || ioError?.message || (!finalSeen ? 'Claude Code exited without a result event' : `Claude Code exited with code ${exit.code ?? 'unknown'}`));
      error.exitCode = exit.code; error.threadId = sessionId; error.result = { threadId: sessionId, lastMessage, eventCount, resultSubtype };
      throw error;
    }
    return { exitCode: exit.code, result: { threadId: sessionId, lastMessage: lastMessage || '', eventCount, resultSubtype } };
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    failure.threadId ||= sessionId; failure.result ||= { threadId: sessionId, lastMessage, eventCount, resultSubtype };
    throw failure;
  } finally {
    settled = true; signal?.removeEventListener('abort', abort);
    child.stdout.off('data', stdoutData); child.stderr.off('data', stderrData);
  }
}
