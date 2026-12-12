#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function parse(argv) {
  const output = { _: [] };
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (!value.startsWith('--')) { output._.push(value); continue; }
    const key = value.slice(2);
    if (['shared', 'fresh-session'].includes(key)) { output[key] = true; continue; }
    const next = argv[++index];
    if (!next || next.startsWith('--')) throw new Error(`${value} needs a value`);
    output[key] = next;
  }
  return output;
}

async function connection(dataDir) {
  const info = JSON.parse(await readFile(resolve(dataDir, 'bridge.json'), 'utf8'));
  const url = new URL(info.url);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || !/^[a-f0-9]{64}$/i.test(info.token || '')) {
    throw new Error('Invalid local bridge discovery data');
  }
  return info;
}

export async function main(argv = process.argv.slice(2), dependencies = {}) {
  const args = parse(argv);
  const rawDataDir = args['data-dir'] || dependencies.defaultDataDir || process.env.ARAW_DATA_DIR;
  if (!rawDataDir) throw new Error('--data-dir is required');
  const dataDir = resolve(rawDataDir);
  const command = args._[0];
  const taskId = args._[1];
  if (!['status', 'children', 'delegate', 'continue', 'cancel', 'retry'].includes(command)) {
    throw new Error('Use: coordination.mjs status [TASK_ID] | children TASK_ID | delegate TASK_ID --agent AGENT_ID --prompt TEXT | continue TASK_ID --prompt TEXT | cancel TASK_ID | retry TASK_ID');
  }
  if (command !== 'status' && !taskId) throw new Error(`${command} requires TASK_ID`);
  const info = await (dependencies.connection || connection)(dataDir);
  const fetchApi = dependencies.fetch || fetch;
  let path; let method = 'GET'; let body;
  if (command === 'status') path = taskId ? `/api/tasks/${encodeURIComponent(taskId)}` : '/api/state';
  else if (command === 'children') path = `/api/tasks/${encodeURIComponent(taskId)}/children`;
  else if (command === 'delegate') {
    if (!args.agent || !args.prompt?.trim()) throw new Error('delegate requires --agent and --prompt');
    path = `/api/tasks/${encodeURIComponent(taskId)}/delegate`; method = 'POST';
    body = { tasks: [{ agentId: args.agent, prompt: args.prompt, title: args.title, cwd: args.cwd, isolation: args.shared ? 'shared' : 'worktree' }] };
  } else if (command === 'continue') {
    if (!args.prompt?.trim()) throw new Error('continue requires --prompt');
    path = `/api/tasks/${encodeURIComponent(taskId)}/continue`; method = 'POST';
    body = { prompt: args.prompt, freshSession: Boolean(args['fresh-session']) };
  } else {
    path = `/api/tasks/${encodeURIComponent(taskId)}/${command}`; method = 'POST'; body = {};
  }
  const response = await fetchApi(new URL(path, info.url).href, {
    method, redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: { Authorization: `Bearer ${info.token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let result;
  try { result = JSON.parse(text); } catch { result = { raw: text }; }
  if (!response.ok) throw new Error(result.error || `Bridge returned HTTP ${response.status}`);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(value => console.log(JSON.stringify(value, null, 2))).catch(error => {
    console.error(`coordination: ${error.message}`); process.exitCode = 1;
  });
}
