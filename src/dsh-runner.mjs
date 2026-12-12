import { execFile, spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const LINE_LIMIT = 1024 * 1024;
const DIAGNOSTIC_LIMIT = 64 * 1024;

async function exists(path) {
  try { await access(path); return true; } catch { return false; }
}

export async function resolveDshCommand(explicit = process.env.DSH_CLI_PATH) {
  if (Array.isArray(explicit) && explicit.length) return { file: String(explicit[0]), prefix: explicit.slice(1).map(String) };
  if (explicit) {
    const raw = String(explicit);
    if (!/[\\/]/.test(raw) && !raw.toLowerCase().endsWith('.cmd') && !raw.toLowerCase().endsWith('.js')) return { file: raw, prefix: [] };
    const value = resolve(raw);
    if (value.toLowerCase().endsWith('.cmd')) {
      const candidate = join(dirname(value), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
      if (await exists(candidate)) return { file: process.execPath, prefix: [candidate] };
      throw new Error('DSH_CLI_PATH .cmd shim has no adjacent DSH bin.js');
    }
    if (value.toLowerCase().endsWith('.js')) return { file: process.execPath, prefix: [value] };
    return { file: value, prefix: [] };
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || '';
    const candidate = appData && join(appData, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
    if (candidate && await exists(candidate)) return { file: process.execPath, prefix: [candidate] };
  }
  try {
    const result = await execFileAsync(process.platform === 'win32' ? 'where.exe' : 'which', ['dsh'], { windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024 });
    const found = String(result.stdout || '').split(/\r?\n/).map(value => value.trim()).find(Boolean);
    if (found) return resolveDshCommand(found);
  } catch { /* fall through to PATH */ }
  return { file: process.platform === 'win32' ? 'dsh.exe' : 'dsh', prefix: [] };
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

/** Run the installed DSH headless profile and project its JSON stream into bridge events. */
export async function runDsh({ cwd, prompt, signal, onEvent, threadId = null, dshCommand, spawnProcess = spawn, additionalDirectories = [] }) {
  const command = await resolveDshCommand(dshCommand);
  if (signal?.aborted) throw Object.assign(new Error('Process cancelled'), { code: 'CANCELLED', threadId });
  const args = [...command.prefix, '--profile', 'headless', '--json', '--permission-mode', 'workspace-write', '--approval-policy', 'never', '--add-dir', cwd];
  for (const directory of additionalDirectories) args.push('--add-dir', resolve(directory));
  if (threadId) args.push('--session-id', String(threadId));
  args.push('-');
  let child;
  try {
    child = spawnProcess(command.file, args, { cwd, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (error) { throw Object.assign(error instanceof Error ? error : new Error(String(error)), { threadId }); }
  let settled = false;
  let sessionId = threadId;
  let lastText = null;
  let finalSeen = false;
  let finalReason = null;
  let protocolError = null;
  let eventCount = 0;
  let stderrTail = '';
  let ioError = null;
  let parseError = null;
  const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
  const buffers = { stdout: '', stderr: '' };
  const emitLine = (stream, line) => {
    if (!line) return;
    let value;
    try { value = JSON.parse(line); } catch { value = line; }
    eventCount++;
    if (stream === 'stdout' && value && typeof value === 'object') {
      if (value.type === 'session' && typeof value.sessionId === 'string') sessionId = value.sessionId;
      if (value.type === 'text' && typeof value.text === 'string') lastText = (lastText || '') + value.text;
      if (value.type === 'final') {
        finalSeen = true;
        if (typeof value.sessionId === 'string') sessionId = value.sessionId;
        if (typeof value.text === 'string') lastText = value.text;
        finalReason = value.reason || null;
      }
      if (value.type === 'error' || value.type === 'turn.failed') protocolError = value.message || value.error?.message || 'DSH run failed';
    }
    onEvent?.({ type: 'output', stream, value });
  };
  const consume = (stream, text, flush = false) => {
    if (stream === 'stderr') stderrTail = (stderrTail + text).slice(-DIAGNOSTIC_LIMIT);
    buffers[stream] += text;
    let newline;
    while ((newline = buffers[stream].indexOf('\n')) !== -1) {
      if (newline > LINE_LIMIT) throw new Error(`DSH ${stream} line exceeds ${LINE_LIMIT} characters`);
      const line = buffers[stream].slice(0, newline).replace(/\r$/, '');
      buffers[stream] = buffers[stream].slice(newline + 1);
      emitLine(stream, line);
    }
    if (buffers[stream].length > LINE_LIMIT) throw new Error(`DSH ${stream} line exceeds ${LINE_LIMIT} characters`);
    if (flush && buffers[stream]) { emitLine(stream, buffers[stream].replace(/\r$/, '')); buffers[stream] = ''; }
  };
  const abort = () => { if (!settled) killProcessTree(child); };
  const failIO = error => { ioError ||= error instanceof Error ? error : new Error(String(error)); abort(); };
  const onData = stream => chunk => { if (parseError) return; try { consume(stream, decoders[stream].write(chunk)); } catch (error) { parseError = error; failIO(error); } };
  const stdoutData = onData('stdout'); const stderrData = onData('stderr');
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const completion = new Promise((resolveExit, rejectExit) => {
      child.once('error', rejectExit);
      child.once('close', (code, signalName) => resolveExit({ code, signalName }));
    });
    child.stdout.on('data', stdoutData); child.stderr.on('data', stderrData);
    child.stdout.on('error', failIO); child.stderr.on('error', failIO);
    child.stdin.on('error', error => { ioError ||= error instanceof Error ? error : new Error(String(error)); });
    child.stdin.end(String(prompt ?? ''));
    if (signal?.aborted) abort();
    const exit = await completion;
    consume('stdout', decoders.stdout.end(), true); consume('stderr', decoders.stderr.end(), true);
    if (signal?.aborted) throw Object.assign(new Error('Process cancelled'), { code: 'CANCELLED', exitCode: exit.code });
    if (parseError || ioError || protocolError || exit.code !== 0 || !finalSeen || finalReason?.kind !== 'completed') {
      const reason = finalReason?.kind && finalReason.kind !== 'completed' ? `DSH run ${finalReason.kind}` : null;
      const error = new Error(parseError?.message || protocolError || stderrTail.trim() || ioError?.message || reason || (!finalSeen ? 'DSH exited without a final event' : `DSH exited with code ${exit.code ?? 'unknown'}`));
      error.exitCode = exit.code; error.threadId = sessionId; error.result = { threadId: sessionId, lastMessage: lastText, eventCount };
      throw error;
    }
    return { exitCode: exit.code, result: { threadId: sessionId, lastMessage: lastText || '', eventCount, finalReason } };
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    failure.threadId ||= sessionId; failure.result ||= { threadId: sessionId, lastMessage: lastText, eventCount };
    throw failure;
  } finally {
    settled = true; signal?.removeEventListener('abort', abort);
    child.stdout.off('data', stdoutData); child.stderr.off('data', stderrData);
  }
}
