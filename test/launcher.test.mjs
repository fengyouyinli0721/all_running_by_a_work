import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch } from '../scripts/launch.mjs';
import { openBrowser } from '../src/browser-open.mjs';
import { startBridge } from '../src/server.mjs';

const temp = () => mkdtemp(join(tmpdir(), 'araw-launch-'));
const unusedSpawn = () => { throw new Error('Must reuse the existing service'); };

test('launcher reuses the current authenticated service and opens through its data directory', async t => {
  const dataDir = await temp();
  const bridge = await startBridge({ dataDir, port: 0, runner: async () => ({ result: 'fixture' }) });
  t.after(async () => { await bridge.close(); await rm(dataDir, { recursive: true, force: true }); });
  let opened;
  const result = await launch({ dataDir }, { spawnProcess: unusedSpawn, openDashboard: async value => { opened = value; } });
  assert.equal(result.started, false);
  assert.equal(result.url, bridge.info.url);
  assert.equal(opened, dataDir);
  assert.ok(!JSON.stringify(result).includes(bridge.info.token));
});

test('launcher bootstraps a hidden detached service, writes logs and waits for readiness', async t => {
  const dataDir = await temp();
  let bridge;
  t.after(async () => { await bridge?.close(); await rm(dataDir, { recursive: true, force: true }); });
  let invocation, opened = false, unreferenced = false;
  const result = await launch({ dataDir, port: 0, workers: 2, noOpen: true }, {
    spawnProcess(file, args, options) {
      invocation = { file, args, options };
      const child = Object.assign(new EventEmitter(), { pid: 1234, unref() { unreferenced = true; } });
      queueMicrotask(async () => {
        child.emit('spawn');
        bridge = await startBridge({ dataDir, port: 0, maxConcurrency: 2, runner: async () => ({ result: 'fixture' }) });
      });
      return child;
    },
    openDashboard: async () => { opened = true; },
  });
  assert.equal(result.started, true);
  assert.equal(result.url, bridge.info.url);
  assert.equal(opened, false);
  assert.equal(unreferenced, true);
  assert.equal(invocation.file, process.execPath);
  assert.deepEqual(invocation.args.slice(1), ['start', '--data-dir', dataDir, '--port', '0', '--workers', '2']);
  assert.equal(invocation.options.detached, true);
  assert.equal(invocation.options.windowsHide, true);
  assert.equal(invocation.options.shell, false);
  assert.equal(invocation.options.stdio[0], 'ignore');
  assert.equal(typeof invocation.options.stdio[1], 'number');
  assert.equal(typeof invocation.options.stdio[2], 'number');
  assert.equal(await readFile(result.logs.stdout, 'utf8'), '');
  assert.equal(await readFile(result.logs.stderr, 'utf8'), '');
});

test('launcher rejects a live older service and invalid discovery without starting another', async t => {
  const dataDir = await temp();
  const token = 'a'.repeat(64);
  const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":"Not found"}');
  });
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  t.after(async () => { await new Promise(resolveClose => { server.close(resolveClose); server.closeAllConnections(); }); await rm(dataDir, { recursive: true, force: true }); });
  await writeFile(join(dataDir, 'bridge.json'), JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, token }));
  await assert.rejects(launch({ dataDir, noOpen: true }, { spawnProcess: unusedSpawn }), /已有旧版服务.*Ctrl\+C/);
  await writeFile(join(dataDir, 'bridge.json'), JSON.stringify({ url: 'https://example.invalid/', token }));
  await assert.rejects(launch({ dataDir, noOpen: true }, { spawnProcess: unusedSpawn, fetch: () => { throw new Error('Must reject before network'); } }), /bridge.json 无效/);
});

test('launcher refuses to reuse a service that predates Claude and directory selection', async t => {
  const dataDir = await temp();
  const bridge = await startBridge({ dataDir, port: 0, runner: async () => ({ result: 'fixture' }) });
  t.after(async () => { await bridge.close(); await rm(dataDir, { recursive: true, force: true }); });
  let spawned = false;
  const fetchOldService = async (url, options) => {
    const response = await fetch(url, options);
    if (!String(url).endsWith('/api/agents')) return response;
    await response.body?.cancel();
    return new Response(JSON.stringify({ agents: [
      { id: 'codex-main', kind: 'codex' }, { id: 'dsh-host', kind: 'dsh' },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  await assert.rejects(
    launch({ dataDir, noOpen: true }, { fetch: fetchOldService, spawnProcess: () => { spawned = true; throw new Error('Should not start a second service'); } }),
    /已有服务版本过旧，不支持当前的 Agent 或工作目录检查/,
  );
  assert.equal(spawned, false);
  assert.equal((await bridge.engine.getHealth()).initialized, true);
});

test('launcher bounds readiness wait and reports the local log path without leaking tokens', async t => {
  const dataDir = await temp();
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  let clock = 0;
  const spawnProcess = () => {
    const child = Object.assign(new EventEmitter(), { unref() {} });
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
  await assert.rejects(launch({ dataDir, noOpen: true }, { spawnProcess, now: () => clock, sleep: async delay => { clock += delay; } }), error => {
    assert.match(error.message, /20 秒内未检测到服务就绪/);
    assert.match(error.message, /bridge.stderr.log/);
    return true;
  });
  assert.equal(clock, 20000);
});

test('browser opener launches an explicit new browser window and reports spawn failures', async () => {
  let invocation; let released = false;
  const result = await openBrowser('http://127.0.0.1:43120/#token=fixture', {
    browserPath: process.execPath,
    spawnProcess(file, args, options) {
      invocation = { file, args, options };
      return Object.assign(new EventEmitter(), { unref() {}, once(event, listener) { if (event === 'spawn') { queueMicrotask(listener); released = true; return this; } return EventEmitter.prototype.once.call(this, event, listener); } });
    },
  });
  assert.equal(released, true); assert.equal(result.browser, invocation.file);
  assert.deepEqual(invocation.args, ['--new-window', 'http://127.0.0.1:43120/#token=fixture']);
  assert.equal(invocation.options.detached, true); assert.equal(invocation.options.windowsHide, true); assert.equal(invocation.options.shell, false);
  await assert.rejects(openBrowser('http://127.0.0.1:1', { browserPath: 'C:\\not-found.exe', spawnProcess: () => { const child = new EventEmitter(); queueMicrotask(() => child.emit('error', new Error('spawn failed'))); return child; } }), /spawn failed/);
});
