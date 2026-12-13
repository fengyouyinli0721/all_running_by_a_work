import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';
import { execFileSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
async function sources(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await sources(path));
    else if (/\.m?js$/.test(entry.name)) files.push(path);
  }
  return files;
}
const files = (await Promise.all(['src', 'web', 'test', 'scripts', 'dsh-plugin', 'agent-tools'].map(name => sources(join(root, name))))).flat().sort();
for (const path of files) {
  try { execFileSync(process.execPath, ['--check', path], { stdio: 'pipe', windowsHide: true }); }
  catch (error) {
    console.error(`Syntax check failed: ${relative(root, path)}`);
    console.error(String(error.stderr || error.message));
    process.exit(1);
  }
}
console.log(`Syntax checked ${files.length} JavaScript files.`);
