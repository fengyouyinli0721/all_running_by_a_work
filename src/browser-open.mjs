import { access } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';

const execFileAsync = promisify(execFile);
const WINDOWS_BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

async function exists(path) { try { await access(path); return true; } catch { return false; } }

export async function resolveBrowser(options = {}) {
  if (options.browserPath && await exists(options.browserPath)) return options.browserPath;
  if (process.platform === 'win32') {
    for (const candidate of WINDOWS_BROWSERS) if (await exists(candidate)) return candidate;
    try {
      const result = await execFileAsync('where.exe', ['msedge.exe'], { windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024 });
      const found = String(result.stdout || '').split(/\r?\n/).map(value => value.trim()).find(Boolean);
      if (found) return found;
    } catch {}
  }
  return null;
}

export async function openBrowser(url, options = {}) {
  const browser = await resolveBrowser(options);
  const spawnProcess = options.spawnProcess || spawn;
  let child;
  if (browser) {
    child = spawnProcess(browser, ['--new-window', url], { detached: true, stdio: 'ignore', windowsHide: true, shell: false });
  } else if (process.platform === 'win32') {
    child = spawnProcess('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true, shell: false });
  } else if (process.platform === 'darwin') {
    child = spawnProcess('open', [url], { detached: true, stdio: 'ignore', shell: false });
  } else {
    child = spawnProcess('xdg-open', [url], { detached: true, stdio: 'ignore', shell: false });
  }
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', resolve);
  });
  child.unref();
  return { browser: browser || 'system-default' };
}
