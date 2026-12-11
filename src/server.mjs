import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile, open, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TaskEngine } from './engine.mjs';
import { defaultDataDir } from './config.mjs';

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
  const engine = options.engine || new TaskEngine({ dataDir, maxConcurrency: options.maxConcurrency ?? 3, maxConversationTurns: options.maxConversationTurns ?? 90, codexCommand: options.codexCommand, runner: options.runner });
  const unlock = await lockDirectory(dataDir);
  const peers = new Set();
  let server, heartbeat, info;
  let closed = false;
  const token = randomBytes(32).toString('hex');
  function send(peer, event, value) {
    if (peer.destroyed || peer.writableEnded) { peers.delete(peer); return; }
    // Drop slow clients rather than buffer unbounded snapshots. Reconnect receives current state.
    if (peer.writableLength > 1024 * 1024) { peer.destroy(); peers.delete(peer); return; }
    peer.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
  }
  const onChange = () => { for (const peer of peers) send(peer, 'state', engine.snapshot()); };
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
    await stopped;
    if (info) {
      const discovery = resolve(dataDir, 'bridge.json');
      try { if (JSON.parse(await readFile(discovery, 'utf8')).token === token) await unlink(discovery); } catch {}
    }
    await unlock();
  }
  try {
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
        if (req.method === 'GET' && url.pathname === '/api/state') return json(res, 200, engine.snapshot());
        if (req.method === 'GET' && url.pathname === '/api/status') {
          const snapshot = engine.snapshot();
          const fields = ['id', 'cwd', 'executionCwd', 'workerId', 'status', 'isolation', 'threadId', 'conversationTurns', 'rootTaskId', 'previousTaskId', 'createdAt', 'finishedAt'];
          const tasks = snapshot.tasks.slice(-100).reverse().map(task => ({ ...Object.fromEntries(fields.filter(key => task[key] !== undefined).map(key => [key, task[key]])), title: String(task.title || '').slice(0, 120) }));
          const counts = {};
          for (const task of snapshot.tasks) counts[task.status] = (counts[task.status] || 0) + 1;
          return json(res, 200, { tasks, totalTasks: snapshot.tasks.length, counts, hasMore: snapshot.tasks.length > tasks.length, workers: snapshot.workers, settings: snapshot.settings });
        }
        if (req.method === 'GET' && url.pathname === '/api/health') {
          const health = engine.getHealth ? await engine.getHealth() : {};
          return json(res, 200, { ...health, service: 'all-running-by-a-work', version: '0.2.0', pid: process.pid, dataDir, url: info.url, maxConcurrency: engine.maxConcurrency, maxConversationTurns: engine.maxConversationTurns });
        }
        if (req.method === 'GET' && url.pathname === '/api/events') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
          peers.add(res); send(res, 'state', engine.snapshot());
          req.on('close', () => peers.delete(res));
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/tasks') {
          const input = await body(req);
          const keys = ['prompt', 'title', 'cwd', 'workerId', 'isolation', 'model'];
          if (Object.keys(input).some(key => !keys.includes(key))) throw fail(400, 'Unknown task field');
          for (const key of ['prompt', 'title', 'cwd', 'workerId', 'isolation', 'model']) {
            if (input[key] !== undefined && input[key] !== null && typeof input[key] !== 'string') throw fail(400, `${key} must be a string`);
          }
          for (const [key, max] of [['prompt', 20000], ['title', 100], ['model', 100]]) {
            if (typeof input[key] === 'string' && input[key].length > max) throw fail(400, `${key} must be at most ${max} characters`);
          }
          try { return json(res, 201, await engine.createTask(input)); } catch (error) { throw fail(400, error.message); }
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
