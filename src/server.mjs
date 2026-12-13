import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile, open, unlink, rename, stat, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TaskEngine } from './engine.mjs';
import { defaultDataDir } from './config.mjs';
import { chooseDirectory } from './directory-picker.mjs';

const webRoot = fileURLToPath(new URL('../web/', import.meta.url));
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);
function json(res, status, value) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}
function fail(statusCode, message) { return Object.assign(new Error(message), { statusCode }); }
const AGENT_KINDS = new Set(['codex', 'dsh', 'claude']);
const BRIDGE_FEATURES = Object.freeze(['claude-code', 'directory-picker', 'worktree-preflight', 'retry-worktree-preflight']);
const AGENT_FIELDS = new Set(['id', 'name', 'kind', 'description', 'model', 'workerId', 'enabled']);
const DEFAULT_AGENTS = Object.freeze([
  { id: 'codex-main', name: 'Codex', kind: 'codex', description: 'Codex CLI worker', model: null, workerId: null, enabled: true },
  { id: 'dsh-host', name: 'DSH', kind: 'dsh', description: 'DSH headless Agent', model: null, workerId: null, enabled: true },
  { id: 'claude-code', name: 'Claude Code', kind: 'claude', description: 'Claude Code CLI worker', model: null, workerId: null, enabled: true },
]);
function cloneJson(value) { return JSON.parse(JSON.stringify(value)); }
function validateAgent(input, { partial = false, workerIds = [] } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail(400, 'Agent must be a JSON object');
  for (const key of Object.keys(input)) if (!AGENT_FIELDS.has(key)) throw fail(400, `Unknown agent field: ${key}`);
  if (partial && Object.keys(input).length === 0) throw fail(400, 'Agent patch must include at least one field');
  const required = partial ? [] : ['name', 'kind'];
  for (const key of required) if (input[key] === undefined) throw fail(400, `${key} is required`);
  if (input.id !== undefined && (typeof input.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(input.id))) throw fail(400, 'id must contain 1-64 letters, numbers, _ or -');
  if (input.name !== undefined && (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 100)) throw fail(400, 'name must be a nonempty string of at most 100 characters');
  if (input.kind !== undefined && (typeof input.kind !== 'string' || !AGENT_KINDS.has(input.kind))) throw fail(400, 'kind must be codex, dsh or claude');
  if (input.description !== undefined && (typeof input.description !== 'string' || input.description.length > 500)) throw fail(400, 'description must be a string of at most 500 characters');
  if (input.model !== undefined && input.model !== null && (typeof input.model !== 'string' || input.model.length > 100)) throw fail(400, 'model must be null or a string of at most 100 characters');
  if (input.workerId !== undefined && input.workerId !== null && (typeof input.workerId !== 'string' || !workerIds.includes(input.workerId))) throw fail(400, `workerId must be null or one of ${workerIds.join(', ')}`);
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw fail(400, 'enabled must be boolean');
  return cloneJson(input);
}
async function loadAgents(dataDir, workerIds = []) {
  try {
    const parsed = JSON.parse(await readFile(resolve(dataDir, 'agents.json'), 'utf8'));
    if (!Array.isArray(parsed)) throw new Error('agents.json must contain an array');
    const seen = new Set();
    const loaded = parsed.map(agent => {
      const value = validateAgent(agent, { workerIds });
      if (!value.id || seen.has(value.id)) throw new Error('agents.json contains a missing or duplicate agent id');
      seen.add(value.id);
      return { id: value.id, name: value.name.trim(), kind: value.kind, description: value.description || '', model: value.model ?? null, workerId: value.workerId ?? null, enabled: value.enabled ?? true };
    });
    if (!seen.has('claude-code')) loaded.push(cloneJson(DEFAULT_AGENTS.find(agent => agent.id === 'claude-code')));
    return loaded;
  } catch (error) {
    if (error.code === 'ENOENT') return cloneJson(DEFAULT_AGENTS);
    if (error.statusCode) throw error;
    throw new Error(`Invalid agents.json: ${error.message}`);
  }
}
async function body(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw fail(415, 'Use application/json');
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 128 * 1024) throw fail(413, 'Request exceeds 128 KiB');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error();
    return value;
  } catch { throw fail(400, 'Expected a JSON object'); }
}
function sameToken(actual, expected) {
  const a = Buffer.from(actual || ''), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
async function lockDirectory(dataDir) {
  const path = resolve(dataDir, 'server.lock');
  const guardPath = resolve(dataDir, 'server-start.lock');
  // All contenders must hold this exclusive guard while replacing server.lock.
  // A crashed startup guard fails closed and requires explicit inspection.
  async function guard() {
    let handle;
    try { handle = await open(guardPath, 'wx', 0o600); }
    catch (error) {
      if (error.code === 'EEXIST') throw new Error(`Another bridge startup owns server-start.lock in ${dataDir}; if stale, inspect its PID before removal`);
      throw error;
    }
    await handle.writeFile(JSON.stringify({ pid: process.pid }));
    return async () => { await handle.close(); await unlink(guardPath); };
  }
  const releaseGuard = await guard();
  const owner = randomBytes(16).toString('hex');
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const handle = await open(path, 'wx', 0o600);
        await handle.writeFile(JSON.stringify({ pid: process.pid, owner }));
        return async () => {
          await handle.close();
          let release;
          try {
            release = await guard();
            const current = JSON.parse(await readFile(path, 'utf8'));
            if (current.owner === owner && current.pid === process.pid) await unlink(path);
          } catch { /* Leave an unverifiable lock intact; do not delete another owner's lock. */ }
          finally { await release?.(); }
        };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        let pid;
        try { pid = JSON.parse(await readFile(path, 'utf8')).pid; } catch { throw new Error(`Cannot verify server.lock in ${dataDir}; inspect it before removal`); }
        if (!Number.isInteger(pid) || pid < 1) throw new Error('Invalid server.lock');
        let active = true;
        try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') active = false; }
        if (active) throw new Error(`A bridge already owns this data directory (PID ${pid})`);
        await unlink(path);
      }
    }
    throw new Error('Could not lock data directory');
  } finally { await releaseGuard(); }
}

export async function startBridge(options = {}) {
  const dataDir = resolve(options.dataDir || defaultDataDir());
  const port = options.port ?? 43120;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const engine = options.engine || new TaskEngine({ dataDir, maxConcurrency: options.maxConcurrency ?? 3, maxConversationTurns: options.maxConversationTurns ?? 90, codexCommand: options.codexCommand, dshCommand: options.dshCommand, claudeCommand: options.claudeCommand, runner: options.runner });
  const unlock = await lockDirectory(dataDir);
  const peers = new Set();
  let server, heartbeat, info;
  let closed = false;
  let agents = [];
  let agentsMutationChain = Promise.resolve();
  const token = randomBytes(32).toString('hex');
  const workerIds = Array.from({ length: engine.maxConcurrency || options.maxConcurrency || 3 }, (_, index) => `worker-${index + 1}`);
  const snapshot = () => ({ ...engine.snapshot(), agents: cloneJson(agents) });
  const mutateAgents = change => {
    const operation = agentsMutationChain.catch(() => {}).then(async () => {
      const next = cloneJson(agents);
      const result = change(next);
      const target = resolve(dataDir, 'agents.json');
      const temp = `${target}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
      try {
        await writeFile(temp, JSON.stringify(next, null, 2), { mode: 0o600 });
        await rename(temp, target);
      } catch (error) {
        await unlink(temp).catch(() => {});
        throw error;
      }
      agents = next;
      for (const peer of peers) send(peer, 'state', snapshot());
      return result;
    });
    agentsMutationChain = operation.catch(() => {});
    return operation;
  };
  const findAgent = id => agents.find(agent => agent.id === id) || null;
  function send(peer, event, value) {
    if (peer.destroyed || peer.writableEnded) { peers.delete(peer); return; }
    // Drop slow clients rather than buffer unbounded snapshots. Reconnect receives current state.
    if (peer.writableLength > 1024 * 1024) { peer.destroy(); peers.delete(peer); return; }
    peer.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
  }
  const onChange = () => { for (const peer of peers) send(peer, 'state', snapshot()); };
  const onEvent = event => { for (const peer of peers) send(peer, 'task-event', event); };
  async function close() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    engine.off('change', onChange); engine.off('event', onEvent);
    for (const peer of peers) peer.end();
    peers.clear();
    const stopped = server ? new Promise(resolveClose => { server.close(resolveClose); server.closeIdleConnections(); }) : Promise.resolve();
    await engine.close();
    await agentsMutationChain;
    await stopped;
    if (info) {
      const discovery = resolve(dataDir, 'bridge.json');
      try { if (JSON.parse(await readFile(discovery, 'utf8')).token === token) await unlink(discovery); } catch {}
    }
    await unlock();
  }
  try {
    agents = await loadAgents(dataDir, workerIds);
    await engine.init();
    server = createServer(async (req, res) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
      try {
        const address = server.address();
        const allowedHost = `127.0.0.1:${address.port}`;
        if (req.headers.host !== allowedHost) throw fail(403, 'Invalid Host; use the 127.0.0.1 URL');
        const origin = req.headers.origin;
        if (origin && origin !== `http://${allowedHost}`) throw fail(403, 'Cross-origin requests are not allowed');
        const url = new URL(req.url, `http://${allowedHost}`);
        if (!url.pathname.startsWith('/api/')) {
          if (req.method !== 'GET' || !assets.has(url.pathname)) throw fail(404, 'Not found');
          const [file, type] = assets.get(url.pathname);
          res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
          return res.end(await readFile(resolve(webRoot, file)));
        }
        const bearerAuthorized = sameToken(req.headers.authorization, `Bearer ${token}`);
        const eventSourceAuthorized = req.method === 'GET' && url.pathname === '/api/events'
          && sameToken(url.searchParams.get('token'), token);
        if (!bearerAuthorized && !eventSourceAuthorized) throw fail(401, 'Open the dashboard through araw open, or supply a bearer token');
        if (req.method === 'GET' && url.pathname === '/api/state') return json(res, 200, snapshot());
        if (req.method === 'GET' && url.pathname === '/api/agents') return json(res, 200, { agents: cloneJson(agents), features: [...BRIDGE_FEATURES] });
        if (req.method === 'GET' && url.pathname === '/api/status') {
          const state = snapshot();
          const fields = ['id', 'cwd', 'executionCwd', 'workerId', 'agentId', 'agentName', 'runnerKind', 'orchestrationId', 'parentTaskId', 'orchestrationRole', 'windowIndex', 'status', 'isolation', 'threadId', 'conversationTurns', 'rootTaskId', 'previousTaskId', 'createdAt', 'finishedAt'];
          const tasks = state.tasks.slice(-100).reverse().map(task => ({ ...Object.fromEntries(fields.filter(key => task[key] !== undefined).map(key => [key, task[key]])), title: String(task.title || '').slice(0, 120) }));
          const counts = {};
          for (const task of state.tasks) counts[task.status] = (counts[task.status] || 0) + 1;
          return json(res, 200, { tasks, totalTasks: state.tasks.length, counts, hasMore: state.tasks.length > tasks.length, workers: state.workers, settings: state.settings, agents: state.agents });
        }
        if (req.method === 'GET' && url.pathname === '/api/health') {
          const health = engine.getHealth ? await engine.getHealth() : {};
          return json(res, 200, { ...health, service: 'all-running-by-a-work', version: '0.4.2', pid: process.pid, dataDir, url: info.url, maxConcurrency: engine.maxConcurrency, maxConversationTurns: engine.maxConversationTurns });
        }
        if (req.method === 'POST' && url.pathname === '/api/browse-directory') {
          const input = await body(req);
          if (Object.keys(input).some(key => key !== 'initialDirectory')) throw fail(400, 'Unknown directory-picker field');
          if (input.initialDirectory !== undefined && input.initialDirectory !== null && (typeof input.initialDirectory !== 'string' || input.initialDirectory.length > 4096)) throw fail(400, 'initialDirectory must be a path string of at most 4096 characters');
          const selected = await (options.chooseDirectory || chooseDirectory)({ initialDirectory: input.initialDirectory || '' });
          if (!selected) return json(res, 200, { path: null, cancelled: true });
          const selectedPath = resolve(selected);
          const directoryInfo = await stat(selectedPath).catch(() => null);
          if (!directoryInfo?.isDirectory()) throw fail(400, 'Selected path is not a directory');
          return json(res, 200, { path: resolve(await realpath(selectedPath)), cancelled: false });
        }
        if (req.method === 'GET' && url.pathname === '/api/events') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
          peers.add(res); send(res, 'state', snapshot());
          req.on('close', () => peers.delete(res));
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/tasks') {
          const input = await body(req);
          const keys = ['prompt', 'title', 'cwd', 'workerId', 'isolation', 'model', 'agentId', 'orchestrationId', 'parentTaskId', 'orchestrationRole', 'windowIndex'];
          if (Object.keys(input).some(key => !keys.includes(key))) throw fail(400, 'Unknown task field');
          for (const key of ['prompt', 'title', 'cwd', 'workerId', 'isolation', 'model', 'agentId', 'orchestrationId', 'parentTaskId', 'orchestrationRole']) {
            if (input[key] !== undefined && input[key] !== null && typeof input[key] !== 'string') throw fail(400, `${key} must be a string`);
          }
          if (input.windowIndex !== undefined && !Number.isSafeInteger(input.windowIndex)) throw fail(400, 'windowIndex must be an integer');
          for (const [key, max] of [['prompt', 20000], ['title', 100], ['model', 100]]) {
            if (typeof input[key] === 'string' && input[key].length > max) throw fail(400, `${key} must be at most ${max} characters`);
          }
          if (input.agentId !== undefined) {
            const agent = findAgent(input.agentId);
            if (!agent) throw fail(400, `Unknown agentId: ${input.agentId}`);
            if (!agent.enabled) throw fail(409, `Agent is disabled: ${input.agentId}`);
            input.runnerKind = agent.kind;
            input.agentName = agent.name;
            if (input.model === undefined && agent.model !== null) input.model = agent.model;
            if (input.workerId === undefined && agent.workerId !== null) input.workerId = agent.workerId;
            if (agent.kind === 'dsh') input.model = null;
            if (input.workerId !== undefined && !workerIds.includes(input.workerId)) throw fail(400, `Agent worker is not configured: ${input.workerId}`);
          }
          if (input.parentTaskId) {
            const parent = engine.getTask(input.parentTaskId);
            if (!parent) throw fail(404, 'Parent task not found');
            input.orchestrationId ??= parent.orchestrationId || parent.id;
            input.orchestrationRole ??= 'worker';
          }
          if (input.orchestrationId) {
            const group = engine.snapshot().tasks.filter(task => (task.orchestrationId || task.id) === input.orchestrationId && !task.previousTaskId);
            if (group.length >= 12) throw fail(409, 'An orchestration may contain at most 12 windows');
            if (input.windowIndex != null && group.some(task => task.windowIndex === input.windowIndex)) throw fail(409, 'windowIndex is already used in this orchestration');
          }
          try { return json(res, 201, await engine.createTask(input)); } catch (error) { throw fail(400, error.message); }
        }
        const childrenMatch = /^\/api\/tasks\/([a-zA-Z0-9_-]+)\/children$/.exec(url.pathname);
        if (req.method === 'GET' && childrenMatch) {
          const parent = engine.getTask(childrenMatch[1]);
          if (!parent) throw fail(404, 'Task not found');
          const allTasks = engine.snapshot().tasks;
          const orchestrationId = parent.orchestrationId || parent.id;
          const parentWindowIds = new Set(allTasks
            .filter(task => (task.orchestrationId || task.id) === orchestrationId && task.windowIndex === parent.windowIndex)
            .map(task => task.id));
          const candidates = parent.orchestrationId
            ? allTasks.filter(task => (task.orchestrationId || task.id) === orchestrationId && parentWindowIds.has(task.parentTaskId))
            : allTasks.filter(task => task.parentTaskId === parent.id);
          const latestByWindow = new Map();
          for (const task of candidates) {
            const key = task.windowIndex || task.id;
            const current = latestByWindow.get(key);
            if (!current || String(task.createdAt || '') >= String(current.createdAt || '')) latestByWindow.set(key, task);
          }
          const children = [...latestByWindow.values()].sort((a, b) => (a.windowIndex || 999) - (b.windowIndex || 999)).map(task => ({
            id: task.id, title: task.title, agentId: task.agentId, agentName: task.agentName, runnerKind: task.runnerKind,
            orchestrationId: task.orchestrationId, parentTaskId: task.parentTaskId, orchestrationRole: task.orchestrationRole,
            windowIndex: task.windowIndex, workerId: task.workerId, status: task.status, threadId: task.threadId,
            conversationTurns: task.conversationTurns, createdAt: task.createdAt, finishedAt: task.finishedAt,
            error: task.error, result: task.result,
          }));
          return json(res, 200, { parentTaskId: parent.id, orchestrationId, children });
        }
        const delegateMatch = /^\/api\/tasks\/([a-zA-Z0-9_-]+)\/delegate$/.exec(url.pathname);
        if (delegateMatch && req.method === 'POST') {
          const parent = engine.getTask(delegateMatch[1]);
          if (!parent) throw fail(404, 'Parent task not found');
          const input = await body(req);
          if (Object.keys(input).some(key => key !== 'tasks') || !Array.isArray(input.tasks) || input.tasks.length < 1 || input.tasks.length > 12) throw fail(400, 'tasks must contain 1-12 child tasks');
          const orchestrationId = parent.orchestrationId || parent.id;
          const existing = engine.snapshot().tasks.filter(task => (task.orchestrationId || task.id) === orchestrationId && !task.previousTaskId);
          if (existing.length + input.tasks.length > 12) throw fail(409, 'An orchestration may contain at most 12 windows');
          let nextIndex = Math.max(0, ...existing.map(task => task.windowIndex || 1)) + 1;
          const prepared = input.tasks.map((item, offset) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) throw fail(400, `tasks[${offset}] must be an object`);
            const allowed = ['prompt', 'title', 'cwd', 'workerId', 'isolation', 'model', 'agentId'];
            if (Object.keys(item).some(key => !allowed.includes(key))) throw fail(400, `Unknown field in tasks[${offset}]`);
            for (const key of allowed) if (item[key] !== undefined && item[key] !== null && typeof item[key] !== 'string') throw fail(400, `tasks[${offset}].${key} must be a string`);
            for (const [key, max] of [['prompt', 20000], ['title', 100], ['model', 100]]) if (typeof item[key] === 'string' && item[key].length > max) throw fail(400, `tasks[${offset}].${key} must be at most ${max} characters`);
            if (typeof item.prompt !== 'string' || !item.prompt.trim()) throw fail(400, `tasks[${offset}].prompt is required`);
            const child = {
              prompt: item.prompt, title: item.title, cwd: item.cwd || parent.cwd,
              workerId: item.workerId, isolation: item.isolation || 'worktree', model: item.model,
              agentId: item.agentId, parentTaskId: parent.id, orchestrationId,
              orchestrationRole: 'worker', windowIndex: nextIndex++,
            };
            if (child.agentId) {
              const agent = findAgent(child.agentId);
              if (!agent) throw fail(400, `Unknown agentId: ${child.agentId}`);
              if (!agent.enabled) throw fail(409, `Agent is disabled: ${child.agentId}`);
              child.runnerKind = agent.kind; child.agentName = agent.name;
              if (child.model === undefined && agent.model !== null) child.model = agent.model;
              if (child.workerId === undefined && agent.workerId !== null) child.workerId = agent.workerId;
              if (agent.kind === 'dsh') child.model = null;
              if (child.workerId && !workerIds.includes(child.workerId)) throw fail(400, `Agent worker is not configured: ${child.workerId}`);
            }
            return child;
          });
          const results = await Promise.all(prepared.map(async child => {
            try { return { ok: true, task: await engine.createTask(child) }; }
            catch (error) { return { ok: false, error: error.message }; }
          }));
          return json(res, results.some(result => result.ok) ? 201 : 400, { parentTaskId: parent.id, orchestrationId, results });
        }
        const agentMatch = /^\/api\/agents\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
        if (agentMatch && req.method === 'PATCH') {
          const input = validateAgent(await body(req), { partial: true, workerIds });
          const updated = await mutateAgents(next => {
            const current = next.find(agent => agent.id === agentMatch[1]);
            if (!current) throw fail(404, 'Agent not found');
            if (Object.hasOwn(input, 'id') && input.id !== current.id) throw fail(400, 'Agent id cannot be changed');
            Object.assign(current, input);
            return cloneJson(current);
          });
          return json(res, 200, updated);
        }
        if (agentMatch && req.method === 'DELETE') {
          const result = await mutateAgents(next => {
            const index = next.findIndex(agent => agent.id === agentMatch[1]);
            if (index < 0) throw fail(404, 'Agent not found');
            return { deleted: true, id: next.splice(index, 1)[0].id };
          });
          return json(res, 200, result);
        }
        if (req.method === 'POST' && url.pathname === '/api/agents') {
          const input = validateAgent(await body(req), { workerIds });
          const id = input.id || `agent-${randomBytes(8).toString('hex')}`;
          const agent = { id, name: input.name.trim(), kind: input.kind, description: input.description || '', model: input.model ?? null, workerId: input.workerId ?? null, enabled: input.enabled ?? true };
          await mutateAgents(next => {
            if (next.some(item => item.id === id)) throw fail(409, `Agent already exists: ${id}`);
            next.push(agent);
          });
          return json(res, 201, cloneJson(agent));
        }
        const match = /^\/api\/tasks\/([a-zA-Z0-9_-]+)(?:\/(events|cancel|retry|continue))?$/.exec(url.pathname);
        if (!match) throw fail(404, 'Not found');
        const [, id, action] = match;
        if (!engine.getTask(id)) throw fail(404, 'Task not found');
        if (req.method === 'GET' && !action) return json(res, 200, engine.getTask(id));
        if (req.method === 'GET' && action === 'events') {
          const after = Number(url.searchParams.get('after') || 0);
          if (!Number.isSafeInteger(after) || after < 0) throw fail(400, 'after must be a nonnegative integer');
          const events = engine.getEvents(id, after);
          const requestedLimit = Number(url.searchParams.get('limit') || 1000);
          if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) throw fail(400, 'limit must be a positive integer');
          const limit = Math.min(200, requestedLimit);
          if (url.searchParams.has('tail') && !['0', '1'].includes(url.searchParams.get('tail'))) throw fail(400, 'tail must be 0 or 1');
          return json(res, 200, url.searchParams.get('tail') === '1' ? events.slice(-limit) : events.slice(0, limit));
        }
        if (req.method === 'POST' && action === 'continue') {
          const input = await body(req);
          if (Object.keys(input).some(key => !['prompt', 'freshSession'].includes(key))) throw fail(400, 'Unknown continuation field');
          if (input.prompt !== undefined && (typeof input.prompt !== 'string' || !input.prompt.trim())) throw fail(400, 'prompt must be a nonempty string');
          if (input.freshSession !== undefined && typeof input.freshSession !== 'boolean') throw fail(400, 'freshSession must be a boolean');
          try { return json(res, 201, { task: await engine.continueTask(id, input) }); }
          catch (error) { throw fail(409, error.message); }
        }
        if (req.method === 'POST' && ['cancel', 'retry'].includes(action)) {
          await body(req);
          try { return json(res, 200, await engine[action === 'cancel' ? 'cancelTask' : 'retryTask'](id)); }
          catch (error) { throw fail(409, error.message); }
        }
        throw fail(405, 'Method not allowed');
      } catch (error) {
        json(res, error.statusCode || 500, { error: error.statusCode ? error.message : 'Bridge operation failed; inspect the local service log' });
        if (!error.statusCode) options.onError?.(error);
      }
    });
    server.requestTimeout = 15_000;
    server.headersTimeout = 10_000;
    await new Promise((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolveListen(); });
    });
    info = { url: `http://127.0.0.1:${server.address().port}`, token, pid: process.pid, dataDir };
    await writeFile(resolve(dataDir, 'bridge.json'), JSON.stringify(info, null, 2), { mode: 0o600 });
    engine.on('change', onChange); engine.on('event', onEvent);
    heartbeat = setInterval(() => { for (const peer of peers) peer.write(': keepalive\n\n'); }, 15_000);
    heartbeat.unref();
    return { engine, server, info, close };
  } catch (error) { await close(); throw error; }
}
