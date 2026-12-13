import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const POWERSHELL_PICKER = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = '选择 Agent 工作目录'
$dialog.ShowNewFolderButton = $true
$initial = [Environment]::GetEnvironmentVariable('ARAW_PICKER_INITIAL_DIRECTORY')
if ($initial -and (Test-Path -LiteralPath $initial -PathType Container)) { $dialog.SelectedPath = $initial }
if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.WriteLine($dialog.SelectedPath) }
$dialog.Dispose()`;

function cancelled(error) { return error?.code === 1 || error?.code === -128 || error?.signal === 'SIGTERM'; }

/** Open the native directory chooser on the machine running the local bridge. */
export async function chooseDirectory({ initialDirectory = '', platform = process.platform, run = execFileAsync } = {}) {
  let result;
  try {
    if (platform === 'win32') {
      result = await run('powershell.exe', ['-NoLogo', '-NoProfile', '-STA', '-Command', POWERSHELL_PICKER], {
        windowsHide: true, timeout: 10 * 60_000, maxBuffer: 32 * 1024,
        env: { ...process.env, ARAW_PICKER_INITIAL_DIRECTORY: initialDirectory },
      });
    } else if (platform === 'darwin') {
      result = await run('osascript', ['-e', 'POSIX path of (choose folder with prompt "选择 Agent 工作目录")'], { timeout: 10 * 60_000, maxBuffer: 32 * 1024 });
    } else {
      const command = 'zenity';
      const args = ['--file-selection', '--directory', '--title=选择 Agent 工作目录'];
      if (initialDirectory) args.push(`--filename=${initialDirectory.replace(/\/+$/, '')}/`);
      result = await run(command, args, { timeout: 10 * 60_000, maxBuffer: 32 * 1024 });
    }
  } catch (error) {
    if (cancelled(error)) return null;
    if (error?.code === 'ENOENT') throw new Error(platform === 'win32'
      ? '找不到 Windows 文件夹选择器所需的 PowerShell。'
      : platform === 'darwin' ? '找不到 macOS 文件夹选择器 osascript。' : 'Linux 目录选择需要安装 zenity。');
    throw new Error(`无法打开目录选择器：${error?.message || error}`);
  }
  const selected = String(result.stdout || '').trim();
  return selected || null;
}
