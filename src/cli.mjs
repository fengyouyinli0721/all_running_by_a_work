#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { defaultDataDir, positiveInteger } from './config.mjs';
import { startBridge } from './server.mjs';
import { openBrowser } from './browser-open.mjs';

function usage() {
  console.log(`All running by a work

Commands:
  araw start [--port N] [--workers N] [--turn-limit N] [--codex PATH] [--dsh PATH] [--claude PATH] [--data-dir PATH]
  araw open [--windows N] [--worker ID] [--task ID] [--data-dir PATH]
  araw doctor [--data-dir PATH]
  araw submit --cwd PATH --prompt TEXT [--agent AGENT_ID] [--title TEXT] [--worker ID] [--shared]
  araw status [TASK_ID] [--data-dir PATH]
  araw cancel TASK_ID [--data-dir PATH]
  araw retry TASK_ID [--data-dir PATH]
  araw children TASK_ID [--data-dir PATH]
  araw delegate TASK_ID --agent AGENT_ID --prompt TEXT [--title TEXT] [--cwd PATH] [--shared]
  araw continue TASK_ID [--prompt TEXT] [--fresh-session] [--data-dir PATH]`);
}
function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--help') { out.help = true; continue; }
    if (!key.startsWith('--')) { out._.push(key); continue; }
    const name = key.slice(2);
    if (['shared', 'fresh-session'].includes(name)) { out[name] = true; continue; }
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) throw new Error(`${key} needs a value`);
    out[name] = next; i++;
  }
  return out;
}
async function readBridge(dataDir) {
  let info;
  try { info = JSON.parse(await readFile(resolve(dataDir, 'bridge.json'), 'utf8')); }
  catch { throw new Error(`Bridge is not running for ${dataDir}. Start it with: araw start --data-dir "${dataDir}"`); }
  let url;
  try { url = new URL(info.url); } catch { throw new Error('Invalid bridge discovery URL'); }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || !/^[a-f0-9]{64}$/.test(info.token || '')) {
    throw new Error('Invalid bridge discovery: expected a loopback HTTP URL and token');
  }
  return info;
}
async function callBridge(dataDir, path, options = {}) {
  const info = await readBridge(dataDir);
  const response = await fetch(`${info.url}${path}`, { ...options, redirect: 'error', signal: AbortSignal.timeout(30_000), headers: { Authorization: `Bearer ${info.token}`, 'Content-Type': 'application/json', ...(options.headers || {}) } });
  const text = await response.text();
  let value; try { value = JSON.parse(text); } catch { value = { raw: text }; }
  if (!response.ok) throw new Error(value.error || `Bridge returned HTTP ${response.status}`);
  return value;
}
function print(value) { console.log(JSON.stringify(value, null, 2)); }
export async function main(argv = process.argv.slice(2)) {
  const a = args(argv);
  const dataDir = resolve(a['data-dir'] || defaultDataDir());
  const command = a._[0];
  if (!command || command === 'help' || a.help) return usage();
  if (command === 'start') {
    const instance = await startBridge({ dataDir, port: a.port === undefined ? 43120 : Number(a.port), maxConcurrency: a.workers === undefined ? 3 : positiveInteger(a.workers, 'workers'), maxConversationTurns: a['turn-limit'] === undefined ? 90 : positiveInteger(a['turn-limit'], 'turn-limit', 100), codexCommand: a.codex || process.env.CODEX_CLI_PATH, dshCommand: a.dsh || process.env.DSH_CLI_PATH, claudeCommand: a.claude || process.env.CLAUDE_CODE_CLI_PATH });
    console.log(`Bridge listening at ${instance.info.url}`);
    console.log(`Dashboard: ${instance.info.url}/#token=${instance.info.token}`);
    console.log('Press Ctrl+C to stop. Open another terminal and run: node src/cli.mjs open --windows 3');
    const stop = () => instance.close().finally(() => process.exit(0));
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    await new Promise(() => {});
  }
  if (command === 'open') {
    const info = await readBridge(dataDir);
    const count = a.windows === undefined ? 1 : positiveInteger(a.windows, 'windows');
    if (a.worker && !/^worker-([1-9]|1[0-6])$/.test(a.worker)) throw new Error('Invalid worker ID');
    for (let i = 0; i < count; i++) {
      const url = new URL(info.url);
      if (a.worker || count > 1) url.searchParams.set('worker', a.worker || `worker-${i + 1}`);
      if (a.task) url.searchParams.set('task', a.task);
      url.hash = `token=${info.token}`;
      await openBrowser(url.href);
    }
    console.log(`Opened ${count} console window(s) for ${info.url}`); return;
  }
  if (command === 'doctor') { print(await callBridge(dataDir, '/api/health')); return; }
  if (command === 'status') {
    print(a._[1] ? await callBridge(dataDir, `/api/tasks/${encodeURIComponent(a._[1])}`) : await callBridge(dataDir, '/api/state')); return;
  }
  if (command === 'children') {
    if (!a._[1]) throw new Error('children requires TASK_ID');
    print(await callBridge(dataDir, `/api/tasks/${encodeURIComponent(a._[1])}/children`)); return;
  }
  if (command === 'delegate') {
    if (!a._[1] || !a.agent || !a.prompt) throw new Error('delegate requires TASK_ID, --agent and --prompt');
    print(await callBridge(dataDir, `/api/tasks/${encodeURIComponent(a._[1])}/delegate`, { method: 'POST', body: JSON.stringify({ tasks: [{ agentId: a.agent, prompt: a.prompt, title: a.title, cwd: a.cwd, isolation: a.shared ? 'shared' : 'worktree' }] }) })); return;
  }
  if (['cancel', 'retry', 'continue'].includes(command)) {
    if (!a._[1]) throw new Error(`${command} requires TASK_ID`);
    const payload = command === 'continue' ? { prompt: a.prompt, freshSession: !!a['fresh-session'] } : {};
    print(await callBridge(dataDir, `/api/tasks/${encodeURIComponent(a._[1])}/${command}`, { method: 'POST', body: JSON.stringify(payload) })); return;
  }
  if (command === 'submit') {
    if (!a.cwd || !a.prompt) throw new Error('submit requires --cwd and --prompt');
    print(await callBridge(dataDir, '/api/tasks', { method: 'POST', body: JSON.stringify({ cwd: a.cwd, prompt: a.prompt, title: a.title, workerId: a.worker, isolation: a.shared ? 'shared' : 'worktree', model: a.model, agentId: a.agent }) })); return;
  }
  throw new Error(`Unknown command: ${command}`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(`araw: ${error.message}`); process.exitCode = 1; });
}
