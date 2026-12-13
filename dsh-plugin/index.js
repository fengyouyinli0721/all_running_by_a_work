import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';

export const name = 'all-running-by-a-work-dsh';
export const inject = ['tools'];
const DEFAULT_DATA_DIR = resolve(homedir(), '.all-running-by-a-work');
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

async function readConnection(config = {}, signal) {
  const dataDir = resolve(typeof config.dataDir === 'string' && config.dataDir.trim() ? config.dataDir.trim() : DEFAULT_DATA_DIR);
  const file = resolve(dataDir, 'bridge.json');
  let connection;
  try { connection = JSON.parse(await readFile(file, { encoding: 'utf8', signal })); }
  catch (error) {
    signal?.throwIfAborted();
    throw new Error(`Cannot read bridge connection file at ${file}; start the All running by a work service first`);
  }
  const token = connection?.token;
  let url;
  try { url = new URL(connection?.url); } catch { throw new Error('Invalid local bridge URL in bridge.json'); }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || !Number(url.port)) {
    throw new Error('The bridge URL must be a local 127.0.0.1 HTTP address');
  }
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/i.test(token)) throw new Error('Invalid local bridge access token');
  return { baseUrl: url.origin, token };
}

async function callApi(config, path, { method = 'GET', body, signal } = {}) {
  const { baseUrl, token } = await readConnection(config, signal);
  const timeout = AbortSignal.timeout(12_000);
  const response = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    redirect: 'error',
  });
  const chunks = []; let length = 0;
  const reader = response.body?.getReader();
  if (reader) {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > MAX_RESPONSE_BYTES) {
          await reader.cancel();
          throw new Error('Bridge response exceeded 16 MiB');
        }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
  }
  const bytes = new Uint8Array(length); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  let payload;
  try { payload = JSON.parse(new TextDecoder().decode(bytes)); }
  catch { throw new Error(`Bridge returned invalid JSON (HTTP ${response.status})`); }
  if (!response.ok) throw Object.assign(new Error(typeof payload?.error === 'string' ? payload.error : `Bridge returned HTTP ${response.status}`), { status: response.status });
  return payload;
}

const objectOutput = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
};
const taskId = { type: 'string', description: 'Task ID returned by araw_submit, araw_continue, or araw_retry.' };
const prompt = { type: 'string', description: 'Nonempty instructions for the selected Agent, at most 20,000 characters.' };
const parameters = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

// Raw definitions keep this Host-only bundle dependency-free. DSH's raw registry
// does not validate arguments for us (defineTool would); enforce them here using
// only the schema vocabulary supported by the installed 0.2.2-rc.5 runtime.
function validateArgs(schema, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Arguments must be an object');
  for (const key of Object.keys(args)) {
    const spec = schema.properties[key];
    if (!spec) throw new Error(`Unknown argument: ${key}`);
    const value = args[key];
    if (spec.type === 'integer' ? !Number.isSafeInteger(value) : spec.type === 'array' ? !Array.isArray(value) : typeof value !== spec.type) throw new Error(`${key} must be ${spec.type}`);
    if (spec.enum && !spec.enum.includes(value)) throw new Error(`${key} must be one of ${spec.enum.join(', ')}`);
  }
  for (const key of schema.required) if (!Object.hasOwn(args, key)) throw new Error(`${key} is required`);
  for (const key of ['prompt', 'cwd', 'taskId', 'agentId']) {
    if (args[key] !== undefined && !args[key].trim()) throw new Error(`${key} must not be empty`);
  }
  if (args.cwd !== undefined && !isAbsolute(args.cwd.trim())) throw new Error('cwd must be an absolute project directory');
  for (const [key, max] of [['prompt', 20000], ['title', 100], ['model', 100]]) {
    if (args[key]?.length > max) throw new Error(`${key} must be at most ${max} characters`);
  }
  if (args.after !== undefined && args.after < 0) throw new Error('after must be a nonnegative integer');
}

export function buildTaskTools(config = {}) {
  const definitions = [
    {
      name: 'araw_status',
      description: 'Show the latest 100 task summaries across Codex, DSH, Claude Code, and configured Agents, total and per-state counts, worker queue, conversation turn limit, and connection health. Use araw_task with a known ID for older tasks.',
      parameters: parameters(),
      async execute(_args, exec) {
        const results = await Promise.allSettled([callApi(config, '/status', exec), callApi(config, '/health', exec)]);
        const failed = results.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
        const [state, health] = results.map(result => result.value);
        return { ok: true, ...state, health: Object.fromEntries(
          ['service', 'version', 'active', 'maxConcurrency', 'maxConversationTurns', 'codex', 'codexAvailable', 'codexVersion', 'authConfigured', 'authenticated', 'error', 'dshAvailable', 'dshVersion', 'claudeAvailable', 'claudeVersion']
            .filter(key => health[key] !== undefined).map(key => [key, health[key]]),
        ) };
      },
    },
    {
      name: 'araw_submit',
      description: 'Submit a task to a configured Codex, DSH, Claude Code, or custom Agent. Omit agentId to use the service default. Uses an isolated Git worktree by default; shared-directory execution is opt-in.',
      parameters: parameters({
        prompt,
        agentId: { type: 'string', description: 'Optional ID from the service Agent registry, for example codex-main, dsh-host, or claude-code.' },
        title: { type: 'string', description: 'Short display title, at most 100 characters.' },
        cwd: { type: 'string', description: 'Required absolute project directory on the bridge host.' },
        workerId: { type: 'string', description: 'Optional worker slot, for example worker-1.' },
        isolation: { type: 'string', enum: ['worktree', 'shared'], description: 'worktree (default) or shared project directory.' },
        model: { type: 'string', description: 'Optional model override for Codex or Claude Code, at most 100 characters.' },
      }, ['prompt', 'cwd']),
      async execute(args, exec) {
        const task = await callApi(config, '/tasks', { ...exec, method: 'POST', body: {
          prompt: args.prompt, title: args.title, cwd: args.cwd.trim(), workerId: args.workerId,
          isolation: args.isolation || 'worktree', model: args.model, agentId: args.agentId,
        } });
        return { ok: true, task };
      },
    },
    {
      name: 'araw_task',
      description: 'Inspect one task, its Agent session and conversation lineage, result, and recent ordered output events.',
      parameters: parameters({ taskId, after: { type: 'integer', description: 'Nonnegative event cursor; only return events with IDs greater than this value.' } }, ['taskId']),
      async execute(args, exec) {
        const id = encodeURIComponent(args.taskId);
        const task = await callApi(config, `/tasks/${id}`, exec);
        const events = await callApi(config, `/tasks/${id}/events?after=${args.after ?? 0}`, exec);
        let children = [];
        try { children = (await callApi(config, `/tasks/${id}/children`, exec)).children || []; }
        catch (error) { if (error.status !== 404) throw error; }
        return { ok: true, task, events, children };
      },
    },
    {
      name: 'araw_delegate',
      description: 'Create 1-12 child agent windows under a parent task. Every child is linked to the parent orchestration and runs as an independent queued task; use araw_task to inspect results.',
      parameters: parameters({
        taskId,
        tasks: { type: 'array', description: 'One to twelve child windows; each item needs prompt and agentId, and may include title, cwd, workerId, isolation.' },
      }, ['taskId', 'tasks']),
      async execute(args, exec) {
        if (args.tasks.length < 1 || args.tasks.length > 12) throw new Error('tasks must contain 1-12 child windows');
        const allowed = new Set(['prompt', 'title', 'cwd', 'workerId', 'isolation', 'agentId', 'model']);
        for (const [index, item] of args.tasks.entries()) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`tasks[${index}] must be an object`);
          for (const key of Object.keys(item)) if (!allowed.has(key)) throw new Error(`Unknown field in tasks[${index}]: ${key}`);
          if (typeof item.prompt !== 'string' || !item.prompt.trim()) throw new Error(`tasks[${index}].prompt is required`);
          if (typeof item.agentId !== 'string' || !item.agentId.trim()) throw new Error(`tasks[${index}].agentId is required`);
          if (item.title !== undefined && (typeof item.title !== 'string' || item.title.length > 100)) throw new Error(`tasks[${index}].title must be at most 100 characters`);
          if (item.cwd !== undefined && (typeof item.cwd !== 'string' || !isAbsolute(item.cwd.trim()))) throw new Error(`tasks[${index}].cwd must be an absolute project directory`);
          if (item.isolation !== undefined && !['worktree', 'shared'].includes(item.isolation)) throw new Error(`tasks[${index}].isolation must be worktree or shared`);
          if (item.workerId !== undefined && typeof item.workerId !== 'string') throw new Error(`tasks[${index}].workerId must be a string`);
          if (item.model !== undefined && typeof item.model !== 'string') throw new Error(`tasks[${index}].model must be a string`);
        }
        const result = await callApi(config, `/tasks/${encodeURIComponent(args.taskId)}/delegate`, { ...exec, method: 'POST', body: { tasks: args.tasks } });
        return { ok: true, ...result };
      },
    },
    {
      name: 'araw_continue',
      description: 'Continue a finished Codex, DSH, Claude Code, or configured Agent task with a new prompt. Resumes its saved session by default; freshSession starts a handoff in a new session. Returns the new task.',
      parameters: parameters({
        taskId, prompt,
        freshSession: { type: 'boolean', description: 'Default false: resume the saved Agent session. Set true for a fresh-session handoff carrying service-generated context.' },
      }, ['taskId', 'prompt']),
      async execute(args, exec) {
        const response = await callApi(config, `/tasks/${encodeURIComponent(args.taskId)}/continue`, {
          ...exec, method: 'POST', body: { prompt: args.prompt, freshSession: args.freshSession ?? false },
        });
        if (!response?.task || typeof response.task !== 'object' || Array.isArray(response.task)) throw new Error('Bridge continue response must contain {task}; update the local service');
        return { ok: true, task: response.task };
      },
    },
    ...[
      ['araw_cancel', 'cancel', 'Cancel a queued or running task and stop its active Agent process tree.'],
      ['araw_retry', 'retry', 'Retry a failed, cancelled, or interrupted task using its saved project and execution settings.'],
    ].map(([name, action, description]) => ({
      name, description, parameters: parameters({ taskId }, ['taskId']),
      async execute(args, exec) {
        return { ok: true, task: await callApi(config, `/tasks/${encodeURIComponent(args.taskId)}/${action}`, { ...exec, method: 'POST', body: {} }) };
      },
    })),
  ];
  return definitions.map(definition => ({
    ...definition, output: objectOutput, timeoutMs: 15_000,
    async execute(args = {}, exec = {}) {
      try {
        exec.signal?.throwIfAborted();
        validateArgs(definition.parameters, args);
        return await definition.execute(args, { signal: exec.signal });
      } catch (error) {
        exec.signal?.throwIfAborted();
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  }));
}

export function apply(ctx, config = {}) {
  return ctx.effect(() => {
    const disposers = [];
    const dispose = () => { for (const fn of disposers.splice(0).reverse()) fn(); };
    try { for (const definition of buildTaskTools(config)) disposers.push(ctx.tools.register(definition)); }
    catch (error) { dispose(); throw error; }
    return dispose;
  });
}
