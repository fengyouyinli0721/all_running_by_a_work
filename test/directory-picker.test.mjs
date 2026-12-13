import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseDirectory } from '../src/directory-picker.mjs';

test('Windows picker opens PowerShell STA dialog with the requested initial directory', async () => {
  let invocation;
  const selected = await chooseDirectory({
    platform: 'win32',
    initialDirectory: 'C:\\projects\\my app',
    run: async (...args) => { invocation = args; return { stdout: 'C:\\项目\\已选目录\r\n' }; },
  });

  assert.equal(selected, 'C:\\项目\\已选目录');
  assert.equal(invocation[0], 'powershell.exe');
  assert.deepEqual(invocation[1].slice(0, 4), ['-NoLogo', '-NoProfile', '-STA', '-Command']);
  assert.match(invocation[1][4], /FolderBrowserDialog/);
  assert.match(invocation[1][4], /OutputEncoding.*Encoding\]::UTF8/);
  assert.equal(invocation[2].windowsHide, true);
  assert.equal(invocation[2].env.ARAW_PICKER_INITIAL_DIRECTORY, 'C:\\projects\\my app');
});

test('macOS and Linux pickers receive native folder-selection arguments', async () => {
  const calls = [];
  const run = async (...args) => {
    calls.push(args);
    return { stdout: calls.length === 1 ? '/Users/me/project/\n' : '/home/me/project\n' };
  };

  assert.equal(await chooseDirectory({ platform: 'darwin', run }), '/Users/me/project/');
  assert.equal(await chooseDirectory({ platform: 'linux', initialDirectory: '/home/me/start', run }), '/home/me/project');
  assert.equal(calls[0][0], 'osascript');
  assert.deepEqual(calls[0][1].slice(0, 1), ['-e']);
  assert.match(calls[0][1][1], /choose folder/);
  assert.equal(calls[1][0], 'zenity');
  assert.deepEqual(calls[1][1], ['--file-selection', '--directory', '--title=选择 Agent 工作目录', '--filename=/home/me/start/']);
});

test('picker cancellation returns null for Windows, macOS and Linux cancellation conventions', async () => {
  assert.equal(await chooseDirectory({ platform: 'win32', run: async () => ({ stdout: '' }) }), null);
  assert.equal(await chooseDirectory({ platform: 'darwin', run: async () => { throw Object.assign(new Error('cancelled'), { code: -128 }); } }), null);
  assert.equal(await chooseDirectory({ platform: 'linux', run: async () => { throw Object.assign(new Error('cancelled'), { code: 1 }); } }), null);
});

test('picker reports missing native chooser and other process errors clearly', async () => {
  await assert.rejects(
    chooseDirectory({ platform: 'win32', run: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } }),
    /找不到 Windows 文件夹选择器/,
  );
  await assert.rejects(
    chooseDirectory({ platform: 'darwin', run: async () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); } }),
    /无法打开目录选择器：permission denied/,
  );
});
