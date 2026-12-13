#!/usr/bin/env node
import { spawn, execFile } from 'node:child_process';
import { mkdir, open, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { defaultDataDir, positiveInteger } from '../src/config.mjs';
import { openBrowser } from '../src/browser-open.mjs';

const execFileAsync = promisify(execFile);
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const root = fileURLToPath(new URL('../', import.meta.url));
const sleep = ms => new Promise(resolveWait => setTimeout(resolveWait, ms));
const discoveryError = () => Object.assign(new Error('本地 bridge.json 无效，请检查数据目录，或用命令行重新启动服务。'), { code: 'INVALID_DISCOVERY' });

async function readDiscovery(dataDir) {
  let raw;
  try { raw = await readFile(resolve(dataDir, 'bridge.json'), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw new Error('无法读取 bridge.json，请检查数据目录权限。'); }
  let info, url;
  try { info = JSON.parse(raw); url = new URL(info.url); } catch { throw discoveryError(); }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash || !/^[a-f0-9]{64}$/i.test(info.token || '')) throw discoveryError();
  return { url: url.origin, token: info.token, pid: info.pid };
}

async function probe(dataDir, timeout = 1500, fetchApi = fetch) {
  const info = await readDiscovery(dataDir);
  if (!info) return null;
  let response;
  try {
    response = await fetchApi(`${info.url}/api/agents`, { redirect: 'error', signal: AbortSignal.timeout(timeout), headers: { Authorization: `Bearer ${info.token}` } });
  } catch (error) {
    if (error?.cause?.code === 'ECONNREFUSED' || error?.cause?.code === 'ECONNRESET' || error?.code === 'ECONNREFUSED') return null;
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new Error('本地服务未响应。请检查已有服务及日志后重试；启动器不会自动终止它。');
    throw new Error('无法连接本地服务，请检查 bridge.json 和本机网络。');
  }
  if (response.status === 404 || response.status === 405) {
    await response.body?.cancel();
    throw new Error('已有旧版服务正在运行，缺少 Agent 管理接口。请在原启动终端按 Ctrl+C 停止服务，再双击本启动器。后台服务可先用 node src/cli.mjs doctor 确认 PID 后结束。');
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 401) throw Object.assign(new Error('服务正在重新生成本地凭据。'), { code: 'STARTUP_RACE' });
    throw new Error(`已有服务拒绝检查（HTTP ${response.status}）。请检查服务和数据目录；启动器不会另开服务或更改凭据。`);
  }
  let value;
  try { value = await response.json(); } catch { throw new Error('已有服务返回了无效数据，请重启此项目的服务后重试。'); }
  if (!Array.isArray(value?.agents)) throw new Error('已有服务尚不兼容 Agent 管理接口，请更新并重启服务。');
  if (!value.agents.some(agent => agent?.kind === 'claude') || !value.features?.includes('directory-picker') || !value.features?.includes('worktree-preflight') || !value.features?.includes('retry-worktree-preflight')) {
    throw new Error('已有服务版本过旧，不支持当前的 Agent 或工作目录检查。请先停止旧服务，再双击启动器；可运行 node src/cli.mjs doctor 查看服务 PID。');
  }
  return { url: info.url, pid: info.pid };
}

async function openDashboard(dataDir) {
  let bridge;
  try { bridge = JSON.parse(await readFile(resolve(dataDir, 'bridge.json'), 'utf8')); }
  catch { throw new Error('服务已就绪，但无法读取 bridge.json。'); }
  try { await openBrowser(`${bridge.url}/#token=${bridge.token}`); }
  catch { throw new Error('服务已就绪，但浏览器未能打开。请手动打开 http://127.0.0.1:43120 或运行 node src/cli.mjs open。'); }
}

/** Reuse or start the local bridge; return only public connection details. */
export async function launch(options = {}, dependencies = {}) {
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('需要 Node.js 22 或更新版本，请更新 Node.js 后重试。');
  const dataDir = resolve(options.dataDir || defaultDataDir());
  const port = options.port ?? 43120;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('port 必须是 0 到 65535 的整数');
  const workers = positiveInteger(options.workers ?? 12, 'workers');
  const spawnProcess = dependencies.spawnProcess || spawn;
  const openPage = dependencies.openDashboard || openDashboard;
  const fetchApi = dependencies.fetch || fetch;
  const now = dependencies.now || Date.now;
  const wait = dependencies.sleep || sleep;
  const deadline = now() + 20000;
  let ready = await probe(dataDir, 1500, fetchApi);
  let started = false;
  let child, childExited = false;
  const logDir = resolve(dataDir, 'logs');
  const logs = { stdout: resolve(logDir, 'bridge.stdout.log'), stderr: resolve(logDir, 'bridge.stderr.log') };
  if (!ready) {
    await mkdir(logDir, { recursive: true, mode: 0o700 });
    const stdout = await open(logs.stdout, 'a', 0o600);
    let stderr;
    try {
      stderr = await open(logs.stderr, 'a', 0o600);
      child = spawnProcess(process.execPath, [cli, 'start', '--data-dir', dataDir, '--port', String(port), '--workers', String(workers)], {
        cwd: root, detached: true, windowsHide: true, shell: false, stdio: ['ignore', stdout.fd, stderr.fd],
      });
      child.once('exit', () => { childExited = true; });
      await new Promise((resolveSpawn, rejectSpawn) => {
        child.once('spawn', resolveSpawn);
        child.once('error', () => rejectSpawn(new Error(`无法启动本地服务，请查看日志：${logs.stderr}`)));
      });
      child.unref();
    } finally {
      await stdout.close(); await stderr?.close();
    }
    started = true;
    while (now() < deadline) {
      try { ready = await probe(dataDir, Math.min(1500, Math.max(1, deadline - now())), fetchApi); }
      catch (error) {
        if (error.code !== 'INVALID_DISCOVERY' && error.code !== 'STARTUP_RACE') throw error;
      }
      if (ready) break;
      if (childExited) throw new Error(`服务启动后退出。请查看日志：${logs.stderr}`);
      await wait(Math.min(200, Math.max(1, deadline - now())));
    }
    if (!ready) throw new Error(`20 秒内未检测到服务就绪。请查看日志：${logs.stderr}。启动器不会终止仍在启动的服务，稍后可再次打开。`);
  }
  if (!options.noOpen) await openPage(dataDir);
  return { started, url: ready.url, pid: ready.pid || child?.pid || null, dataDir, ...(started ? { logs } : {}) };
}

export async function main(argv = process.argv.slice(2)) {
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--no-open') { options.noOpen = true; continue; }
    if (argument === '--help') { console.log('双击 Start-Command-Center.cmd 打开控制台。\n高级用法：node scripts/launch.mjs [--data-dir PATH] [--port N] [--workers N] [--no-open]'); return; }
    if (!['--data-dir', '--port', '--workers'].includes(argument)) throw new Error(`未知参数：${argument}`);
    const next = argv[++index];
    if (!next || next.startsWith('--')) throw new Error(`${argument} 需要参数值`);
    if (argument === '--data-dir') options.dataDir = next;
    else options[argument.slice(2)] = Number(next);
  }
  const result = await launch(options);
  console.log(`${result.started ? '已在后台启动控制台服务' : '已连接现有控制台服务'}：${result.url}`);
  if (!options.noOpen) console.log('已打开浏览器；关闭此窗口不会停止任务。');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(`启动失败：${error.message}`); process.exitCode = 1; });
}
