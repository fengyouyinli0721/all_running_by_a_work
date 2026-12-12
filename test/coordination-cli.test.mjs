import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../agent-tools/coordination.mjs';

test('coordination CLI delegates a child through the authenticated local API', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'araw-coordination-cli-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const token = 'a'.repeat(64);
  await writeFile(join(dataDir, 'bridge.json'), JSON.stringify({ url: 'http://127.0.0.1:43120/', token }));
  let invocation;
  const result = await main(['delegate', 'lead-id', '--agent', 'dsh-host', '--prompt', 'check the boundary cases', '--shared', '--data-dir', dataDir], {
    fetch: async (url, options) => {
      invocation = { url, options };
      return { ok: true, status: 201, text: async () => JSON.stringify({ results: [{ ok: true, task: { id: 'child-id' } }] }) };
    },
  });
  assert.equal(invocation.url, 'http://127.0.0.1:43120/api/tasks/lead-id/delegate');
  assert.equal(invocation.options.headers.Authorization, `Bearer ${token}`);
  assert.deepEqual(JSON.parse(invocation.options.body), { tasks: [{ agentId: 'dsh-host', prompt: 'check the boundary cases', isolation: 'shared' }] });
  assert.deepEqual(result, { results: [{ ok: true, task: { id: 'child-id' } }] });
});

test('coordination CLI rejects non-loopback bridge discovery before network access', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'araw-coordination-invalid-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await writeFile(join(dataDir, 'bridge.json'), JSON.stringify({ url: 'https://example.invalid/', token: 'a'.repeat(64) }));
  await assert.rejects(main(['status', '--data-dir', dataDir], { fetch: async () => { throw new Error('must not call fetch'); } }), /Invalid local bridge/);
});
