// Optional read-only contract probe against the running Desktop installation.
// Run with DSH_NODE_EXECUTABLE and ELECTRON_RUN_AS_NODE=1 (see README).
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { buildTaskTools } from '../index.js';

assert.ok(process.env.DSH_INSTALL_DIR, 'DSH_INSTALL_DIR must name the running CLI installation');
assert.ok(process.versions.electron, 'Use the running Electron executable so ASAR paths resolve');
const requireInstalled = createRequire(resolve(process.env.DSH_INSTALL_DIR, 'package.json'));
const runtime = await import(pathToFileURL(requireInstalled.resolve('@deepseek-ai/dsh-tools')).href);
const cli = requireInstalled('./package.json');
const toolsPackage = requireInstalled('@deepseek-ai/dsh-tools/package.json');
const registry = new Map();
const receiver = {
  ctx: {},
  layers: { effect(_ctx, callback) {
    const result = callback({ tools: { insert(name, value) {
      assert.ok(!registry.has(name)); registry.set(name, value); return () => registry.delete(name);
    } } });
    return result;
  } },
};
const disposers = [];
for (const definition of buildTaskTools({ dataDir: resolve('dsh-plugin/test/nonexistent-connection') })) {
  disposers.push(runtime.ToolsService.prototype.register.call(receiver, definition));
  runtime.assertSupportedJsonSchema(definition.parameters);
  const result = await definition.execute(definition.name === 'araw_status' ? {} : { taskId: 'sample' });
  assert.deepEqual(runtime.validateJsonSchemaValue(definition.output.schema, result, ''), []);
  assert.deepEqual(result, JSON.parse(JSON.stringify(result)));
  const rendered = definition.output.render({}, result);
  assert.equal(rendered[0].type, 'text');
  assert.deepEqual(JSON.parse(rendered[0].text), result);
}
assert.equal(registry.size, 6);
for (const dispose of disposers) dispose();
assert.equal(registry.size, 0);
console.log(JSON.stringify({ cli: cli.version, tools: toolsPackage.version, electron: process.versions.electron, node: process.versions.node, definitionsRegistered: disposers.length, schemasAndRenderedErrorsValidated: true }));
