const $ = id => document.getElementById(id);
const storage = {
  get(key) { try { return sessionStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { sessionStorage.setItem(key, value); } catch {} },
  remove(key) { try { sessionStorage.removeItem(key); } catch {} },
};
const tokenKey = 'araw.token';
let token = new URLSearchParams(location.hash.slice(1)).get('token') || storage.get(tokenKey) || '';
if (token) storage.set(tokenKey, token);
if (location.hash) history.replaceState(null, '', location.pathname + location.search);
const query = new URLSearchParams(location.search);
let selectedTaskId = query.get('task') || '';
let workerFilter = query.get('worker') || '';
let selectedAgentIds = new Set();
let selectedLeadAgentId = '';
let selectedDelegateAgentIds = new Set();
let agentSelectionInitialized = false;
let dispatchResults = [];
const dispatchRetries = new Map();
const draftKey = 'araw.draft';
const statusNames = { queued: '排队中', preparing: '准备中', running: '运行中', succeeded: '完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' };
const terminal = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);
let state = { tasks: [], workers: [], settings: {}, agents: [] };
let streamController;
let reconnectTimer;
let streamGeneration = 0;
let retryDelay = 1000;
let lastSync = '';
let connected = false;
let refreshVersion = 0;
let refreshPromise;
let detailTaskId = '';
let fallbackView;
let submitting = false;
let continuing = false;
let choosingDirectory = false;
const outputCache = new Map();
const pendingActions = new Set();
const followups = new Map();
let framePending = false;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = String(text);
  return node;
}
function button(text, action, id, className = 'ghost small') {
  const node = element('button', className, text);
  node.type = 'button'; node.dataset.action = action;
  if (id) node.dataset.id = id;
  return node;
}
function date(value) { return value ? new Date(value).toLocaleString() : '—'; }
function taskField(task, key) { return task?.[key] ?? task?.engine?.[key]; }
function turns(task) { return Number(taskField(task, 'conversationTurns')) || 0; }
function newGroupId() {
  try { if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID(); } catch {}
  return `group-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}
function boundedWindowCount(input) {
  const value = Number(input.value || 1);
  if (!Number.isInteger(value) || value < 1 || value > 12) throw new Error('窗口数必须是 1 到 12');
  return value;
}
function turnLimit() { return Number(state.settings?.maxConversationTurns ?? state.settings?.sessionTurnLimit) || 90; }
function continuationLabel(task) {
  const previousId = taskField(task, 'previousTaskId');
  if (!previousId) return '首次任务';
  const previous = state.tasks.find(item => item.id === previousId);
  const thread = taskField(task, 'threadId') || task.result?.threadId;
  const previousThread = taskField(previous, 'threadId') || previous?.result?.threadId;
  if (thread && thread === previousThread) return '同会话接续';
  return previous ? '新会话交接' : '关联上一轮任务';
}
function taskUrl(taskId = '', workerId = '', withToken = false) {
  const url = new URL(location.pathname, location.origin);
  if (taskId) url.searchParams.set('task', taskId);
  if (workerId) url.searchParams.set('worker', workerId);
  if (withToken && token) url.hash = new URLSearchParams({ token }).toString();
  return url;
}
function updateUrl() { history.replaceState(null, '', taskUrl(selectedTaskId, workerFilter)); }
function notice(message) { $('notice').textContent = message; }
function connection(label, kind, detail) {
  $('health').textContent = label; $('health').className = `pill ${kind || ''}`;
  $('connection-detail').textContent = detail;
}
async function api(path, options = {}) {
  if (!token) throw new Error('缺少访问令牌，请通过 araw open 重新打开页面');
  const response = await fetch(`/api${path}`, { ...options, signal: options.signal || AbortSignal.timeout(15000), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(options.headers || {}) } });
  let value;
  try { value = await response.json(); }
  catch {
    if (response.ok) throw new Error('服务响应未完整读取');
    value = {};
  }
  if (!response.ok) {
    const error = new Error(value.error || `HTTP ${response.status}`);
    error.status = response.status;
    if (response.status === 401) {
      stopStream(); connection('凭据已失效', 'bad', '请通过 araw open 重新打开页面；本窗口草稿已保留。');
    }
    throw error;
  }
  return value;
}
function submissionError(error) {
  return error.status && error.status < 500
    ? `${error.message}（草稿已保留）`
    : `${error.message}。提交结果尚未确认，请先刷新并检查队列，避免重复提交；草稿已保留。`;
}
function outputText(event) {
  const value = event?.value;
  if (typeof value === 'string') return value;
  if (typeof value?.text === 'string') return value.type && value.type !== 'text' ? `[${value.type}] ${value.text}` : value.text;
  if (typeof value?.item?.text === 'string') return value.item.text;
  if (typeof value?.item?.command === 'string') return `$ ${value.item.command}`;
  try { return JSON.stringify(value) || ''; } catch { return ''; }
}
function rememberOutput(event) {
  if (event?.type !== 'output' || !event.taskId) return;
  const list = outputCache.get(event.taskId) || [];
  if (!event.id || !list.some(item => item.id === event.id)) list.push(event);
  list.sort((a, b) => (a.id || 0) - (b.id || 0));
  outputCache.set(event.taskId, list.slice(-40));
}
function taskOutput(task, count = 4) {
  const output = task.result?.lastMessage || task.result?.text || task.result?.message;
  const recent = (outputCache.get(task.id) || []).map(outputText).filter(Boolean).slice(-count).join('\n');
  return [output, recent && (!output || !recent.includes(String(output)) ? recent : '')].filter(Boolean).join('\n\n');
}
function orchestrationChildren(task) {
  const orchestrationId = taskField(task, 'orchestrationId');
  const parentWindowIds = new Set(state.tasks
    .filter(item => (taskField(item, 'orchestrationId') || item.id) === orchestrationId && taskField(item, 'windowIndex') === taskField(task, 'windowIndex'))
    .map(item => item.id));
  const candidates = orchestrationId
    ? state.tasks.filter(item => (taskField(item, 'orchestrationId') || item.id) === orchestrationId && parentWindowIds.has(taskField(item, 'parentTaskId')))
    : state.tasks.filter(item => taskField(item, 'parentTaskId') === task.id);
  const latest = new Map();
  for (const item of candidates) {
    const key = taskField(item, 'windowIndex') || item.id;
    const current = latest.get(key);
    if (!current || String(item.createdAt || '') >= String(current.createdAt || '')) latest.set(key, item);
  }
  return [...latest.values()].sort((a, b) => (taskField(a, 'windowIndex') || 999) - (taskField(b, 'windowIndex') || 999));
}
function visibleTasks() {
  if (selectedTaskId) return state.tasks.filter(task => task.id === selectedTaskId);
  return state.tasks.filter(task => !workerFilter || task.workerId === workerFilter).slice().reverse();
}
const agentKindNames = { codex: 'Codex', dsh: 'DSH Agent', claude: 'Claude Code' };
function agentFor(id) { return (state.agents || []).find(agent => agent.id === id); }
function renderMetrics() {
  const tasks = state.tasks;
  const active = tasks.filter(task => ['preparing', 'running'].includes(task.status)).length;
  const queued = tasks.filter(task => task.status === 'queued').length;
  const succeeded = tasks.filter(task => task.status === 'succeeded').length;
  const attention = tasks.filter(task => ['failed', 'interrupted'].includes(task.status)).length;
  $('metric-active').textContent = active;
  $('metric-queued').textContent = queued;
  $('metric-succeeded').textContent = succeeded;
  $('metric-attention').textContent = attention;
  $('metric-workers').textContent = state.workers.length;
  $('command-sync').textContent = connected ? '实时同步' : (lastSync ? `最后同步 ${lastSync}` : '等待同步');
  const channels = [...new Set([...Object.keys(agentKindNames), ...(state.agents || []).map(agent => agent.kind), ...tasks.map(task => task.runnerKind)].filter(Boolean))].map(kind => {
    const channelTasks = tasks.filter(task => (task.runnerKind || agentFor(task.agentId)?.kind || 'codex') === kind);
    const running = channelTasks.filter(task => ['preparing', 'running'].includes(task.status)).length;
    const queued = channelTasks.filter(task => task.status === 'queued').length;
    const completed = channelTasks.filter(task => task.status === 'succeeded').length;
    const node = element('div', `agent-lane ${kind}`);
    const heading = element('div', 'agent-lane-heading');
    heading.append(element('strong', '', `${agentKindNames[kind] || kind} 通道`), element('span', '', `${running} 运行 · ${queued} 排队 · ${completed} 完成`));
    node.append(heading);
    const recent = element('div', 'agent-lane-tasks');
    recent.append(...channelTasks.slice(-3).reverse().map(task => button(`${statusNames[task.status] || task.status} · ${task.title || task.id.slice(0, 8)}`, 'select-task', task.id, 'ghost small')));
    if (!channelTasks.length) recent.append(element('span', 'hint', '等待此通道的首个任务'));
    node.append(recent);
    return node;
  });
  $('agent-lanes').replaceChildren(...channels);
}
function renderAgents() {
  const agents = Array.isArray(state.agents) ? state.agents : [];
  ensureAgentSelection();
  if (agentSelectionInitialized) selectedAgentIds = new Set([...selectedAgentIds].filter(id => agents.some(agent => agent.id === id && agent.enabled !== false)));
  $('agent-summary').textContent = `${agents.filter(agent => agent.enabled !== false).length} 个已启用 · ${agents.length} 个配置`;
  const choices = agents.map(agent => {
    const label = element('label', `agent-choice ${agent.kind || ''}`);
    const input = element('input'); input.type = 'checkbox'; input.value = agent.id; input.checked = selectedAgentIds.has(agent.id); input.disabled = agent.enabled === false;
    label.append(input, element('span', '', `${agent.name || agent.id} · ${agentKindNames[agent.kind] || agent.kind}`));
    return label;
  });
  $('agent-picker').replaceChildren(...(choices.length ? choices : [element('span', 'hint', '未连接 Agent 配置。')]));
  const enabledAgents = agents.filter(agent => agent.enabled !== false);
  const selectedAgents = enabledAgents.filter(agent => selectedAgentIds.has(agent.id));
  if (!selectedAgents.some(agent => agent.id === selectedLeadAgentId)) selectedLeadAgentId = selectedAgents[0]?.id || '';
  const leadSelect = $('lead-agent');
  const oldLead = leadSelect.value;
  leadSelect.replaceChildren(...enabledAgents.map(agent => new Option(`${agent.name}（${agentKindNames[agent.kind] || agent.kind}）`, agent.id)));
  leadSelect.value = enabledAgents.some(agent => agent.id === oldLead) ? oldLead : selectedLeadAgentId;
  if (leadSelect.value) selectedLeadAgentId = leadSelect.value;
  const delegatePicker = $('delegate-agent-picker');
  if (delegatePicker) {
    if (!selectedDelegateAgentIds.size && detailTaskId) selectedDelegateAgentIds = new Set([state.tasks.find(task => task.id === detailTaskId)?.agentId || selectedLeadAgentId].filter(Boolean));
    delegatePicker.replaceChildren(...enabledAgents.map(agent => {
      const label = element('label', `agent-choice ${agent.kind || ''}`);
      const input = element('input'); input.type = 'checkbox'; input.value = agent.id; input.checked = selectedDelegateAgentIds.has(agent.id);
      label.append(input, element('span', '', `${agent.name || agent.id} · ${agentKindNames[agent.kind] || agent.kind}`));
      return label;
    }));
  }
  const nodes = agents.map(agent => {
    const node = element('article', `agent-card ${agent.enabled !== false ? 'active' : ''}`);
    const head = element('div', 'agent-card-head');
    head.append(element('span', 'agent-name', agent.name || agent.id), element('span', `agent-kind ${agent.kind || ''}`, agentKindNames[agent.kind] || agent.kind || 'Agent'));
    node.append(head);
    node.append(element('div', 'agent-meta', agent.description || '未填写说明'));
    const settings = [agent.workerId ? `槽位 ${agent.workerId}` : '自动分配', agent.model || '默认模型', agent.enabled === false ? '已停用' : '已启用'];
    node.append(element('div', 'agent-meta', settings.join(' · ')));
    const actions = element('div', 'agent-actions');
    const toggle = button(selectedAgentIds.has(agent.id) ? '取消并行派发' : '加入并行派发', 'toggle-agent', agent.id, 'ghost small'); toggle.disabled = agent.enabled === false;
    actions.append(toggle, button('编辑', 'edit-agent', agent.id, 'ghost small'));
    if (!['codex-main', 'dsh-host', 'claude-code'].includes(agent.id)) actions.append(button('删除', 'delete-agent', agent.id, 'ghost small'));
    node.append(actions); return node;
  });
  $('agents').replaceChildren(...(nodes.length ? nodes : [element('div', 'empty', '暂无 Agent 配置。点击“新增 Agent”开始。')]));
  renderDispatchResults();
}
function ensureAgentSelection() {
  if (agentSelectionInitialized || !Array.isArray(state.agents) || !state.agents.length) return;
  let saved;
  try { saved = JSON.parse(storage.get(draftKey))?.agentIds; } catch {}
  const enabledIds = state.agents.filter(agent => agent.enabled !== false).map(agent => agent.id);
  const preferredAgent = state.agents.find(agent => agent.id === 'claude-code' && agent.enabled !== false)
    || state.agents.find(agent => agent.kind === 'codex' && agent.enabled !== false)
    || state.agents.find(agent => agent.enabled !== false);
  const initial = Array.isArray(saved) ? saved : (preferredAgent ? [preferredAgent.id] : []);
  selectedAgentIds = new Set(initial.filter(id => enabledIds.includes(id)));
  const savedLead = (() => { try { return JSON.parse(storage.get(draftKey))?.leadAgentId; } catch { return ''; } })();
  selectedLeadAgentId = savedLead && enabledIds.includes(savedLead) ? savedLead : selectedAgentIds.values().next().value || preferredAgent?.id || '';
  if (selectedLeadAgentId && !selectedAgentIds.size) selectedAgentIds.add(selectedLeadAgentId);
  agentSelectionInitialized = true;
}
function renderDispatchResults() {
  const box = $('dispatch-results');
  box.hidden = dispatchResults.length === 0;
  box.replaceChildren(...dispatchResults.map(result => {
    const row = element('div', `dispatch-result ${result.ok ? 'ok' : 'bad'}`);
    row.append(element('span', 'dispatch-agent', result.name), element('span', 'dispatch-outcome', result.ok ? `已提交 · ${result.task.id}` : result.error));
    if (!result.ok && dispatchRetries.has(result.key || result.agentId)) row.append(button('重试窗口', 'retry-agent', result.key || result.agentId, 'ghost small'));
    return row;
  }));
}
function resetAgentForm() {
  $('agent-form').reset?.(); $('agent-name').value = ''; $('agent-channel').value = 'codex'; $('agent-worker').value = '';
  $('agent-model').value = ''; $('agent-description').value = ''; $('agent-enabled').checked = true; $('agent-form-title').textContent = '新增 Agent'; $('agent-form').dataset.id = '';
  $('agent-form-status').textContent = '';
  syncAgentModel();
}
function syncAgentModel() {
  const kind = $('agent-channel').value;
  const dsh = kind === 'dsh';
  $('agent-model').disabled = dsh;
  $('agent-model').placeholder = dsh ? '使用 DSH headless profile 配置' : `沿用 ${agentKindNames[kind] || kind} 配置`;
}
function openAgentForm(agent = null) {
  $('agent-form').hidden = false; $('agent-form').dataset.id = agent?.id || '';
  $('agent-form-title').textContent = agent ? '编辑 Agent' : '新增 Agent';
  $('agent-name').value = agent?.name || ''; $('agent-channel').value = agent?.kind || 'codex'; $('agent-worker').value = agent?.workerId || '';
  $('agent-model').value = agent?.model || ''; $('agent-description').value = agent?.description || ''; $('agent-enabled').checked = agent?.enabled !== false;
  $('agent-name').focus?.();
  syncAgentModel();
}
async function loadAgents() {
  try { const value = await api('/agents'); if (Array.isArray(value?.agents)) { state.agents = value.agents; ensureAgentSelection(); renderAgents(); } }
  catch (error) { $('agent-summary').textContent = `Agent 配置暂不可用：${error.message}`; }
}
async function saveAgent(event) {
  event.preventDefault();
  const name = $('agent-name').value.trim();
  if (!name) { $('agent-form-status').textContent = '请输入 Agent 名称。'; return; }
  const id = $('agent-form').dataset.id;
  const kind = $('agent-channel').value;
  const payload = { name, kind, workerId: $('agent-worker').value || null, model: kind === 'dsh' ? null : $('agent-model').value.trim() || null, description: $('agent-description').value.trim(), enabled: $('agent-enabled').checked };
  $('save-agent').disabled = true; $('agent-form-status').textContent = '保存中…';
  try {
    const value = await api(id ? `/agents/${encodeURIComponent(id)}` : '/agents', { method: id ? 'PATCH' : 'POST', body: JSON.stringify(payload) });
    const agent = value.agent || value;
    state.agents = id ? state.agents.map(item => item.id === agent.id ? agent : item) : [...state.agents, agent];
    if (!id && agent.enabled !== false) selectedAgentIds.add(agent.id);
    renderAgents(); saveDraft(); resetAgentForm(); $('agent-form').hidden = true; notice(id ? 'Agent 已更新。' : 'Agent 已新增并加入并行派发。');
  } catch (error) { $('agent-form-status').textContent = error.message; }
  finally { $('save-agent').disabled = false; }
}
async function deleteAgent(id) {
  const agent = agentFor(id); if (!agent) return;
  if (!window.confirm(`删除 Agent“${agent.name || id}”？`)) return;
  try { await api(`/agents/${encodeURIComponent(id)}`, { method: 'DELETE' }); state.agents = state.agents.filter(item => item.id !== id); selectedAgentIds.delete(id); dispatchRetries.delete(id); renderAgents(); saveDraft(); notice('Agent 已删除。'); }
  catch (error) { notice(error.message); }
}
async function hydrateOutput() {
  const tasks = visibleTasks().slice(0, 15);
  await Promise.all(tasks.map(async task => {
    try {
      const list = await api(`/tasks/${encodeURIComponent(task.id)}/events?after=0&limit=40&tail=1`);
      for (const event of Array.isArray(list) ? list : []) rememberOutput(event);
    } catch {}
  }));
  scheduleRender();
}
function scheduleRender() {
  if (framePending) return;
  framePending = true;
  requestAnimationFrame(() => { framePending = false; render(); });
}
function acceptState(value) {
  if (!Array.isArray(value?.tasks) || !Array.isArray(value?.workers)) return;
  state = { ...value, agents: Array.isArray(value.agents) ? value.agents : state.agents || [] }; refreshVersion++; lastSync = date(Date.now());
  if (connected) connection('实时已连接', 'ok', `共享服务实时同步 · 最近更新 ${lastSync}`);
  scheduleRender();
}
async function refresh({ outputs = true } = {}) {
  if (refreshPromise) return refreshPromise;
  const version = refreshVersion;
  refreshPromise = (async () => {
    try {
      const value = await api('/state');
      if (version === refreshVersion) acceptState(value);
      if (outputs) await hydrateOutput();
    } catch (error) {
      if (error.status !== 401) {
        connection('无法同步', 'bad', `显示最后一次数据（${lastSync || '尚未同步'}）；${error.message}`);
      }
    }
  })().finally(() => { refreshPromise = null; });
  return refreshPromise;
}
function syncOptions(select, first, ids) {
  const value = select.value;
  const wanted = ['', ...ids];
  if ([...select.options].map(option => option.value).join('|') === wanted.join('|')) return;
  const options = [new Option(first, ''), ...ids.map(id => new Option(id, id))];
  select.replaceChildren(...options); select.value = wanted.includes(value) ? value : '';
}
function render() {
  const workerIds = state.workers.map(worker => worker.id);
  if (workerFilter && !workerIds.includes(workerFilter)) workerIds.push(workerFilter);
  syncOptions($('worker'), '自动分配', workerIds);
  syncOptions($('worker-filter'), '全部 worker', workerIds);
  syncOptions($('agent-worker'), '自动分配', workerIds);
  const projects = [...new Set(state.tasks.map(task => task.cwd).filter(Boolean))].slice(-12).reverse();
  const projectSelect = $('project-quickpick');
  const previousProject = projectSelect.value;
  projectSelect.replaceChildren(new Option('选择最近使用的项目', ''), ...projects.map(project => new Option(project, project)));
  projectSelect.value = projects.includes(previousProject) ? previousProject : '';
  $('worker-filter').value = workerFilter;
  $('open-worker').disabled = !workerFilter;
  $('view-title').textContent = selectedTaskId ? '独立任务视图' : workerFilter ? `${workerFilter} 的任务` : '实时队列';
  const tasks = visibleTasks();
  $('summary').textContent = `${tasks.length} / ${state.tasks.length} 个任务 · ${state.tasks.filter(t => ['preparing', 'running'].includes(t.status)).length} 个运行中`;
  const workers = state.workers.map(worker => {
    const node = element('div', `worker ${['running', 'preparing'].includes(worker.status) ? 'running' : ''}`);
    node.append(element('strong', '', worker.id), element('span', '', worker.taskId ? `${statusNames[worker.status] || worker.status} · ${worker.taskId.slice(0, 8)}` : '空闲'));
    const actions = element('div', 'task-actions');
    actions.append(button('查看槽位', 'filter-worker', worker.id), button('独立窗口', 'open-worker', worker.id));
    if (worker.taskId) actions.append(button('当前任务', 'select-task', worker.taskId), button('任务窗口', 'open-task', worker.taskId));
    node.append(actions); return node;
  });
  $('workers').replaceChildren(...workers);
  renderMetrics(); renderAgents();
  $('tasks').replaceChildren(...(tasks.length ? tasks.map(taskCard) : [element('div', 'empty', selectedTaskId ? '此任务尚未同步或已不存在。可刷新重试或查看全部任务。' : '没有符合条件的任务。可从左侧提交任务。')]));
  renderDetail();
}
function taskCard(task) {
  const node = element('article', 'task');
  const head = element('div', 'task-head');
  const title = element('span', 'task-title', task.title || String(task.prompt || '').slice(0, 80));
  title.title = task.title || task.prompt || '';
  const status = element('span', 'status', statusNames[task.status] || task.status);
  if (Object.hasOwn(statusNames, task.status)) status.classList.add(task.status);
  head.append(title, status); node.append(head);
  node.append(element('div', 'task-agent', `${task.agentName || agentFor(task.agentId)?.name || agentKindNames[task.runnerKind || 'codex']} · ${agentKindNames[task.runnerKind || agentFor(task.agentId)?.kind || 'codex']} 后端`));
  if (task.orchestrationId) node.append(element('div', 'task-meta orchestration-meta', `${task.orchestrationRole === 'leader' ? '主控窗口' : task.parentTaskId ? `子窗口 · 主控 ${task.parentTaskId.slice(0, 8)}` : '并行窗口'} · 窗口 ${task.windowIndex || '—'}`));
  node.append(element('div', 'task-meta', `${task.workerId || '—'} · ${task.isolation === 'shared' ? '共享目录' : '独立 worktree'} · ${date(task.createdAt)}`));
  const threadId = taskField(task, 'threadId') || task.result?.threadId;
  node.append(element('div', 'task-meta', `会话 ${threadId || '待建立'} · 轮次 ${turns(task)} / ${turnLimit()} · ${continuationLabel(task)}`));
  if (task.executionCwd) node.append(element('div', 'task-meta path', `📁 ${task.executionCwd}`));
  if (task.error) node.append(element('div', 'task-error', task.error));
  const output = taskOutput(task);
  if (output) node.append(element('pre', 'task-output', output.slice(-5000)));
  const actions = element('div', 'task-actions');
  actions.append(button(terminal.has(task.status) ? '详情 / 接续' : '查看详情', 'select-task', task.id), button('独立窗口', 'open-task', task.id));
  if (['queued', 'preparing', 'running'].includes(task.status)) actions.append(button('取消', 'cancel', task.id));
  if (['failed', 'cancelled', 'interrupted'].includes(task.status)) actions.append(button('重试', 'retry', task.id));
  actions.append(button('复制任务 ID', 'copy', task.id));
  for (const item of actions.children) if (pendingActions.has(`${item.dataset.action}:${task.id}`)) item.disabled = true;
  node.append(actions); return node;
}
function saveFollowup() {
  if (!detailTaskId) return;
  const value = { prompt: $('followup-prompt').value, freshSession: $('fresh-session').checked };
  followups.set(detailTaskId, value);
  storage.set(`araw.followup:${detailTaskId}`, JSON.stringify(value));
}
function readFollowup(id) {
  if (followups.has(id)) return followups.get(id);
  try { return JSON.parse(storage.get(`araw.followup:${id}`)) || {}; } catch { return {}; }
}
function renderDetail() {
  const task = state.tasks.find(item => item.id === selectedTaskId);
  $('task-detail').hidden = !task;
  if (!task) return;
  if (detailTaskId !== task.id) {
    saveFollowup(); detailTaskId = task.id;
    const draft = readFollowup(task.id);
    $('followup-prompt').value = draft.prompt || '';
    $('fresh-session').checked = Boolean(draft.freshSession);
    $('continue-status').textContent = '';
    selectedDelegateAgentIds = new Set([task.agentId || selectedLeadAgentId].filter(Boolean));
  }
  $('detail-title').textContent = task.title || '任务详情';
  $('detail-meta').textContent = `任务 ${task.id} · ${statusNames[task.status] || task.status}\n会话 ${taskField(task, 'threadId') || task.result?.threadId || '待建立'} · 轮次 ${turns(task)} / ${turnLimit()} · ${continuationLabel(task)}\n目录 ${task.executionCwd || task.cwd || '—'}`;
  const links = [button('独立窗口', 'open-task', task.id), button('复制任务 ID', 'copy', task.id)];
  for (const [key, label] of [['previousTaskId', '上一轮任务'], ['rootTaskId', '起始任务']]) {
    const id = taskField(task, key);
    if (id && id !== task.id) links.push(button(`${label} · ${id.slice(0, 8)}`, 'select-task', id));
  }
  for (const child of state.tasks.filter(item => taskField(item, 'previousTaskId') === task.id)) links.push(button(`下一轮 · ${child.id.slice(0, 8)}`, 'select-task', child.id));
  $('detail-links').replaceChildren(...links);
  $('detail-prompt').textContent = task.prompt || '';
  $('detail-output').textContent = [task.error, taskOutput(task, 40)].filter(Boolean).join('\n\n') || '暂时没有输出。';
  const children = orchestrationChildren(task);
  const groupId = task.orchestrationId || task.id;
  const groupSize = state.tasks.filter(item => (item.orchestrationId || item.id) === groupId && !item.previousTaskId).length;
  const remainingWindows = Math.max(0, 12 - groupSize);
  $('delegation-title').textContent = `${task.agentName || agentFor(task.agentId)?.name || '此窗口'} · 指挥子窗口`;
  $('delegation-context').textContent = `任务 ${task.id.slice(0, 8)} · 项目 ${task.cwd || '—'}；每个子窗口使用独立工作区，本组还可创建 ${remainingWindows} 个。`;
  $('delegation-count').textContent = `${children.length} 个子窗口`;
  $('delegate-window-count').max = String(Math.max(1, remainingWindows));
  $('submit-delegation').disabled = remainingWindows === 0;
  if (remainingWindows === 0) $('delegate-status').textContent = '本组已达到 12 个窗口上限。';
  $('child-tasks').replaceChildren(...(children.length ? children.map(child => {
    const row = element('div', 'child-task-row');
    row.append(button(`${child.agentName || agentFor(child.agentId)?.name || child.runnerKind || 'Agent'} · ${child.title || child.id.slice(0, 8)}`, 'select-task', child.id, 'ghost small'));
    row.append(element('span', `status ${child.status}`, statusNames[child.status] || child.status));
    row.append(button('独立窗口', 'open-task', child.id, 'ghost small'));
    const output = taskOutput(child, 2);
    if (output) row.append(element('pre', 'task-output', output.slice(-1500)));
    if (child.error) row.append(element('span', 'task-error', child.error));
    return row;
  }) : [element('p', 'hint', '尚无子窗口。写明子任务后即可从此窗口派发并跟踪结果。')]));
  $('delegate-status').textContent ||= '';
  const canContinue = terminal.has(task.status);
  $('continue-form').hidden = !canContinue;
  $('continue-unavailable').hidden = canContinue;
  $('continue-unavailable').textContent = '任务结束后可提交下一轮指令；运行期间输入的草稿会保留。';
  const forced = turns(task) >= turnLimit() || !(taskField(task, 'threadId') || task.result?.threadId);
  $('continue-hint').textContent = forced
    ? `本轮已达到 ${turnLimit()} 轮上限或尚无可复用会话；服务将以新会话交接，继承当前目录与槽位。`
    : '默认继续关联会话；勾选后创建新会话并携带交接，继承当前目录与槽位。草稿保留在本窗口。';
  $('submit-continue').disabled = continuing;
}
function selectTask(id) {
  saveFollowup(); selectedTaskId = id; updateUrl(); render();
  hydrateOutput(); $('task-detail').scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
}
function selectWorker(id) {
  saveFollowup(); selectedTaskId = ''; workerFilter = id; updateUrl(); render(); hydrateOutput();
}
function openView(taskId, workerId) {
  if (!token) { notice('缺少访问令牌，请通过 araw open 重新打开。'); return; }
  const popup = window.open(taskUrl(taskId, workerId, true).href, '_blank', 'popup,width=1100,height=850');
  if (!popup) {
    fallbackView = { taskId, workerId };
    $('popup-fallback').hidden = false;
    notice('浏览器拦截了独立窗口。请允许本站弹出窗口，或点击“在本页查看”。');
  } else {
    try { popup.opener = null; } catch {}
    $('popup-fallback').hidden = true;
    notice('已打开独立窗口；各窗口连接同一共享服务。');
  }
}
async function onAction(event) {
  const target = event.target.closest('[data-action]');
  if (!target) return;
  const { action, id } = target.dataset;
  if (action === 'select-task') return selectTask(id);
  if (action === 'filter-worker') return selectWorker(id);
  if (action === 'open-task') return openView(id, '');
  if (action === 'open-worker') return openView('', id);
  if (action === 'toggle-agent') {
    if (selectedAgentIds.has(id)) selectedAgentIds.delete(id); else selectedAgentIds.add(id);
    saveDraft(); renderAgents(); return;
  }
  if (action === 'retry-agent') {
    const retry = dispatchRetries.get(id); if (!retry) return;
    dispatchRetries.delete(id); await dispatchOne(retry.agentId || id, retry.payload, retry.name, retry.metadata || { key: id }); return;
  }
  if (action === 'compose-agent') {
    const agent = agentFor(id); if (!agent) return;
    $('title').value = `［${agent.name || agent.id}］`;
    $('worker').value = agent.workerId || '';
    $('model').value = agent.model || '';
    $('task-form').scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    $('prompt').focus?.();
    notice(`已选择 ${agent.name || agent.id} 的调度默认值；填写具体任务指令后提交。`);
    return;
  }
  if (action === 'edit-agent') return openAgentForm(agentFor(id));
  if (action === 'delete-agent') return deleteAgent(id);
  if (action === 'copy') {
    try { await navigator.clipboard.writeText(id); notice('任务 ID 已复制。'); }
    catch { notice(`无法访问剪贴板，请从任务详情复制 ID：${id}`); }
    return;
  }
  if (!['cancel', 'retry'].includes(action)) return;
  const key = `${action}:${id}`;
  if (pendingActions.has(key)) return;
  pendingActions.add(key); target.disabled = true;
  try {
    await api(`/tasks/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: '{}' });
    notice(action === 'cancel' ? '取消请求已提交。' : '重试已加入队列。'); await refresh();
  } catch (error) { notice(error.message); }
  finally { pendingActions.delete(key); scheduleRender(); }
}
function saveDraft() {
  storage.set(draftKey, JSON.stringify({ version: 2, title: $('title').value, cwd: $('cwd').value, prompt: $('prompt').value, worker: $('worker').value, model: $('model').value, agentIds: [...selectedAgentIds], windowCount: $('window-count').value || '1', leadAgentId: selectedLeadAgentId, shared: $('shared').checked }));
}
function restoreDraft() {
  try {
    const draft = JSON.parse(storage.get(draftKey)) || {};
    if (draft.version !== 2) {
      draft.version = 2;
      draft.agentIds = [];
      delete draft.leadAgentId;
      draft.windowCount = '1';
      draft.shared = true;
      storage.set(draftKey, JSON.stringify(draft));
    }
    for (const id of ['title', 'cwd', 'prompt', 'model']) $(id).value = draft[id] || '';
    if (Array.isArray(draft.agentIds)) selectedAgentIds = new Set(draft.agentIds);
    $('window-count').value = draft.windowCount || '1';
    if (draft.leadAgentId) selectedLeadAgentId = draft.leadAgentId;
    $('shared').checked = draft.shared === undefined ? true : Boolean(draft.shared);
    const worker = draft.worker || workerFilter;
    if (worker) { $('worker').append(new Option(worker, worker)); $('worker').value = worker; }
  } catch {}
}
function stopStream() {
  streamGeneration++; connected = false;
  clearTimeout(reconnectTimer); streamController?.abort();
}
function consumeFrame(frame) {
  let type = 'message'; const data = [];
  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) type = line.slice(6).trim();
    if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
  }
  if (!data.length) return;
  try {
    const value = JSON.parse(data.join('\n'));
    if (type === 'state' || type === 'message') acceptState(value);
    if (type === 'task-event') {
      rememberOutput(value); scheduleRender();
      if (value.type !== 'output') refresh({ outputs: false });
    }
  } catch { notice('收到无法解析的同步数据，正在重新同步。'); refresh(); }
}
async function connectEvents() {
  stopStream();
  if (!token) { connection('缺少访问令牌', 'bad', '请通过 araw open 打开工作台；本窗口草稿会保留。'); return; }
  const generation = streamGeneration;
  streamController = new AbortController();
  const controller = streamController;
  let watchdog = setTimeout(() => controller.abort(), 15000);
  let reader;
  connection('连接中…', '', '正在连接共享服务，已有内容和草稿保留。');
  try {
    const response = await fetch('/api/events', { headers: { Authorization: `Bearer ${token}` }, signal: streamController.signal });
    if (generation !== streamGeneration) return;
    if (!response.ok) {
      if (response.status === 401) {
        connection('凭据已失效', 'bad', '请通过 araw open 重新打开页面；本窗口草稿已保留。'); return;
      }
      throw new Error(`HTTP ${response.status}`);
    }
    if (!response.body) throw new Error('浏览器不支持流式同步');
    connected = true; retryDelay = 1000;
    connection('实时已连接', 'ok', `共享服务实时同步${lastSync ? ` · 最近更新 ${lastSync}` : ''}`);
    refresh();
    reader = response.body.getReader();
    clearTimeout(watchdog); watchdog = setTimeout(() => controller.abort(), 45000);
    const decoder = new TextDecoder(); let buffer = '';
    try {
      while (generation === streamGeneration) {
        const { value, done } = await reader.read();
        if (generation !== streamGeneration) break;
        if (done) break;
        clearTimeout(watchdog); watchdog = setTimeout(() => controller.abort(), 45000);
        buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          consumeFrame(buffer.slice(0, boundary)); buffer = buffer.slice(boundary + 2);
        }
      }
    } finally { reader.releaseLock(); }
    if (generation === streamGeneration) throw new Error('实时连接已断开');
  } catch (error) {
    if (generation !== streamGeneration) return;
    connected = false;
    const delay = retryDelay; retryDelay = Math.min(retryDelay * 2, 15000);
    const reason = error.name === 'AbortError' ? '实时连接超时' : error.message;
    connection('断线重连中…', '', `${reason} · ${delay / 1000} 秒后重试 · 最后同步 ${lastSync || '尚未同步'}，草稿保留`);
    reconnectTimer = setTimeout(connectEvents, delay);
  } finally { clearTimeout(watchdog); }
}
$('project-quickpick').onchange = () => {
  if ($('project-quickpick').value) {
    $('cwd').value = $('project-quickpick').value;
    $('shared').checked = true;
  }
  saveDraft();
};
$('browse-directory').onclick = async () => {
  if (choosingDirectory) return;
  choosingDirectory = true;
  $('browse-directory').disabled = true;
  $('directory-status').textContent = '正在打开系统文件夹选择器…';
  try {
    const selected = await api('/browse-directory', {
      method: 'POST', body: JSON.stringify({ initialDirectory: $('cwd').value.trim() }),
      signal: AbortSignal.timeout(10 * 60 * 1000),
    });
    if (selected.cancelled || selected.path == null) {
      $('directory-status').textContent = '已取消选择，保留原工作目录。';
      return;
    }
    if (typeof selected.path !== 'string' || !selected.path.trim()) throw new Error('服务未返回有效的工作目录');
    $('cwd').value = selected.path;
    $('shared').checked = true;
    saveDraft();
    $('directory-status').textContent = '已选择目录；输入任务要求后即可开始。';
  } catch (error) {
    $('directory-status').textContent = `目录选择失败：${error.message}；原工作目录已保留。`;
  } finally {
    choosingDirectory = false;
    $('browse-directory').disabled = false;
  }
};
async function dispatchOne(agentId, basePayload, name, metadata = {}) {
  const key = metadata.key || `dispatch:${agentId}`;
  if (pendingActions.has(key)) return { ok: false, error: '正在提交' };
  pendingActions.add(key);
  const label = metadata.windowIndex ? `${name} · 窗口 ${metadata.windowIndex}` : name;
  const payload = {
    ...basePayload, agentId,
    title: (basePayload.title ? `${basePayload.title} · ${label}` : label).slice(0, 100),
    orchestrationId: metadata.orchestrationId,
    parentTaskId: metadata.parentTaskId || undefined,
    orchestrationRole: metadata.role || 'worker',
    windowIndex: metadata.windowIndex || 1,
  };
  dispatchResults = dispatchResults.filter(result => result.key !== key);
  try {
    const result = await api('/tasks', { method: 'POST', body: JSON.stringify(payload) });
    const task = result.task || result;
    if (!task?.id) throw new Error('服务未返回任务标识');
    state.tasks = [...state.tasks.filter(item => item.id !== task.id), task];
    dispatchResults.push({ ok: true, agentId, name: label, key, task });
    dispatchRetries.delete(key);
    return { ok: true, task, key };
  } catch (error) {
    const confirmedRejection = error.status && error.status < 500;
    dispatchResults.push({ ok: false, agentId, name: label, key, error: confirmedRejection ? error.message : `${error.message}；提交结果未确认，请先查看队列，避免重复提交` });
    if (confirmedRejection) dispatchRetries.set(key, { payload: basePayload, name, agentId, metadata });
    return { ok: false, error: error.message, key };
  } finally { pendingActions.delete(key); renderDispatchResults(); }
}
$('task-form').addEventListener('input', saveDraft);
$('task-form').addEventListener('change', saveDraft);
$('agent-picker').addEventListener('change', event => {
  const input = event.target;
  if (!input?.value) return;
  if (input.checked) selectedAgentIds.add(input.value); else selectedAgentIds.delete(input.value);
  saveDraft(); renderAgents();
});
$('followup-prompt').addEventListener('input', saveFollowup);
$('fresh-session').addEventListener('change', saveFollowup);
$('task-form').onsubmit = async event => {
  event.preventDefault(); if (submitting) return;
  submitting = true; $('submit-task').disabled = true; $('form-status').textContent = '提交中…';
  const payload = { title: $('title').value.trim() || undefined, cwd: $('cwd').value.trim(), prompt: $('prompt').value.trim(), workerId: $('worker').value || undefined, model: $('model').value.trim() || undefined, isolation: $('shared').checked ? 'shared' : 'worktree' };
  const agents = [...selectedAgentIds].map(agentFor).filter(agent => agent && agent.enabled !== false);
  if (!payload.prompt) { submitting = false; $('submit-task').disabled = false; $('form-status').textContent = '请输入任务指令。'; return; }
  if (!agents.length) { submitting = false; $('submit-task').disabled = false; $('form-status').textContent = '至少选择一个已启用 Agent。'; return; }
  let windowCount;
  try { windowCount = boundedWindowCount($('window-count')); }
  catch (error) { submitting = false; $('submit-task').disabled = false; $('form-status').textContent = error.message; return; }
  const lead = agents.find(agent => agent.id === selectedLeadAgentId) || agents[0];
  const originalTitle = $('title').value; const originalPrompt = $('prompt').value;
  try {
    const orchestrationId = newGroupId();
    const childAgents = agents.map(agent => agent.id);
    const launchPrompt = windowCount > 1
      ? `${payload.prompt}\n\n[Team launch plan]\nThe user requested ${windowCount} total windows, including you as leader. Before implementation, split the request into exactly ${windowCount - 1} distinct, non-overlapping child tasks. Use the coordination mechanism described below to create each child with a specific prompt; choose each child agent from these enabled IDs: ${childAgents.join(', ')}. Use your own task ID as the parent ID. Do not give children the full duplicate request. Then coordinate and integrate their results. Do not create more than ${windowCount - 1} children.`
      : payload.prompt;
    const leaderPayload = { ...payload, prompt: launchPrompt };
    const leadKey = `${orchestrationId}:window:1`;
    dispatchResults = [];
    const leadResult = await dispatchOne(lead.id, leaderPayload, lead.name || lead.id, {
      key: leadKey, orchestrationId, windowIndex: 1, role: 'leader',
    });
    if (!leadResult.ok) throw new Error(leadResult.error || '主控窗口创建失败。');
    if ($('title').value === originalTitle) $('title').value = '';
    if ($('prompt').value === originalPrompt) $('prompt').value = '';
    saveDraft(); renderAgents(); $('form-status').textContent = `${lead.name} 主控窗口已提交；要求编队共 ${windowCount} 个窗口，主控会拆分并派发 ${windowCount - 1} 个不同子任务。`;
    state.tasks = [...state.tasks.filter(item => item.id !== leadResult.task.id), leadResult.task];
    selectTask(leadResult.task.id);
    await refresh();
  } catch (error) { $('form-status').textContent = submissionError(error); }
  finally { submitting = false; $('submit-task').disabled = false; }
};
$('lead-agent').onchange = () => {
  selectedLeadAgentId = $('lead-agent').value;
  if (selectedLeadAgentId) selectedAgentIds.add(selectedLeadAgentId);
  saveDraft(); renderAgents();
};
$('delegate-agent-picker').addEventListener('change', event => {
  const input = event.target;
  if (!input?.value) return;
  if (input.checked) selectedDelegateAgentIds.add(input.value); else selectedDelegateAgentIds.delete(input.value);
});
$('delegate-form').onsubmit = async event => {
  event.preventDefault();
  if ($('submit-delegation').disabled) return;
  const parent = state.tasks.find(item => item.id === detailTaskId);
  if (!parent) return;
  const prompt = $('delegate-prompt').value.trim();
  if (!prompt) { $('delegate-status').textContent = '请输入子任务内容。'; return; }
  let windowCount;
  try { windowCount = boundedWindowCount($('delegate-window-count')); }
  catch (error) { $('delegate-status').textContent = error.message; return; }
  const agents = [...selectedDelegateAgentIds].map(agentFor).filter(agent => agent && agent.enabled !== false);
  if (!agents.length) { $('delegate-status').textContent = '至少选择一个已启用 Agent。'; return; }
  const groupId = parent.orchestrationId || parent.id;
  const currentGroupSize = state.tasks.filter(task => (task.orchestrationId || task.id) === groupId && !task.previousTaskId).length;
  if (currentGroupSize + windowCount > 12) { $('delegate-status').textContent = `本组已有 ${currentGroupSize} 个窗口，最多还可新增 ${Math.max(0, 12 - currentGroupSize)} 个。`; return; }
  const entries = Array.from({ length: windowCount }, (_, index) => agents[index % agents.length]);
  const basePayload = { cwd: parent.cwd, prompt, title: `子任务 · ${parent.title || parent.id.slice(0, 8)}`, isolation: 'worktree' };
  $('submit-delegation').disabled = true;
  $('delegate-status').textContent = `正在向 ${entries.length} 个子窗口派发…`;
  try {
    const response = await api(`/tasks/${encodeURIComponent(parent.id)}/delegate`, { method: 'POST', body: JSON.stringify({ tasks: entries.map(agent => ({ ...basePayload, agentId: agent.id })) }) });
    const results = Array.isArray(response.results) ? response.results : [];
    for (const result of results) if (result.ok && result.task?.id) state.tasks = [...state.tasks.filter(item => item.id !== result.task.id), result.task];
    const ok = results.filter(item => item.ok).length;
    const errors = results.filter(item => !item.ok).map(item => item.error).filter(Boolean);
    $('delegate-status').textContent = `${ok} / ${entries.length} 个子窗口已提交。${errors.length ? ` ${errors.join('；')}` : '可在子窗口列表查看状态和结果。'}`;
    if (ok === entries.length) $('delegate-prompt').value = '';
    await refresh();
  } catch (error) { $('delegate-status').textContent = submissionError(error); }
  finally { $('submit-delegation').disabled = currentGroupSize + entries.length >= 12; scheduleRender(); }
};
$('continue-form').onsubmit = async event => {
  event.preventDefault(); if (continuing) return;
  const id = detailTaskId;
  const task = state.tasks.find(item => item.id === id);
  if (!task || !terminal.has(task.status)) return;
  const prompt = $('followup-prompt').value.trim();
  if (!prompt) { $('continue-status').textContent = '请输入下一轮指令。'; return; }
  const draft = { prompt: $('followup-prompt').value, freshSession: $('fresh-session').checked };
  saveFollowup(); continuing = true; $('submit-continue').disabled = true; $('continue-status').textContent = '提交下一轮…';
  try {
    const result = await api(`/tasks/${encodeURIComponent(id)}/continue`, { method: 'POST', body: JSON.stringify({ prompt, freshSession: draft.freshSession }) });
    if (!result.task?.id) throw new Error('服务未返回下一轮任务，请刷新确认，避免重复提交');
    const current = readFollowup(id);
    if (current.prompt === draft.prompt && current.freshSession === draft.freshSession) {
      followups.delete(id); storage.remove(`araw.followup:${id}`);
      if (detailTaskId === id) { $('followup-prompt').value = ''; $('fresh-session').checked = false; }
    }
    const next = result.task;
    state.tasks = [...state.tasks.filter(item => item.id !== next.id), next];
    notice('下一轮已加入队列；可查看上一轮与起始任务的关联。');
    if (detailTaskId === id) selectTask(next.id);
    await refresh();
  } catch (error) { if (detailTaskId === id) $('continue-status').textContent = submissionError(error); else notice(submissionError(error)); }
  finally { continuing = false; $('submit-continue').disabled = false; }
};
document.addEventListener('click', onAction);
$('add-agent').onclick = () => openAgentForm();
$('cancel-agent').onclick = () => { resetAgentForm(); $('agent-form').hidden = true; };
$('agent-form').onsubmit = saveAgent;
$('agent-channel').onchange = syncAgentModel;
$('worker-filter').onchange = () => selectWorker($('worker-filter').value);
$('open-worker').onclick = () => openView('', workerFilter);
$('show-all').onclick = () => selectWorker('');
$('close-detail').onclick = () => { saveFollowup(); selectedTaskId = ''; updateUrl(); render(); hydrateOutput(); };
$('popup-fallback').onclick = () => { if (fallbackView) { if (fallbackView.taskId) selectTask(fallbackView.taskId); else selectWorker(fallbackView.workerId); } $('popup-fallback').hidden = true; };
$('refresh').onclick = () => { refresh(); refreshHealth(); connectEvents(); };
$('clear-token').onclick = () => {
  stopStream(); token = ''; storage.remove(tokenKey);
  connection('已清除本页凭据', '', '本窗口已停止连接，其他窗口与后台任务继续运行；草稿保留。');
};
window.addEventListener('online', () => { if (token) { refresh(); connectEvents(); } });
window.addEventListener('offline', () => { stopStream(); connection('浏览器离线', 'bad', `最后同步 ${lastSync || '尚未同步'}；联网后自动重连，草稿保留。`); });
window.addEventListener('pagehide', () => { saveDraft(); saveFollowup(); stopStream(); });
window.addEventListener('pageshow', event => { if (event.persisted && token) { refresh(); connectEvents(); } });
window.addEventListener('popstate', () => { const params = new URLSearchParams(location.search); saveFollowup(); selectedTaskId = params.get('task') || ''; workerFilter = params.get('worker') || ''; render(); hydrateOutput(); });
async function refreshHealth() {
  try {
    const health = await api('/health');
    const authConfigured = health.authConfigured ?? health.authenticated;
    $('codex-health').textContent = health.codexAvailable ? `Codex ${health.codexVersion || '可用'} · ${authConfigured ? '认证已配置' : '认证未配置'}` : 'Codex CLI 未就绪';
    $('codex-health').className = `pill ${health.codexAvailable && authConfigured ? 'ok' : 'bad'}`;
    $('codex-health').title = '认证配置检测，不代表请求已验证成功';
    $('dsh-health').textContent = health.dshAvailable ? `DSH ${health.dshVersion || '可用'}` : 'DSH CLI 未就绪';
    $('dsh-health').className = `pill ${health.dshAvailable ? 'ok' : 'bad'}`;
    $('dsh-health').title = 'CLI 检测；DSH 使用 headless profile 的模型和账户配置';
    $('claude-health').textContent = health.claudeAvailable ? `Claude Code ${health.claudeVersion || '可用'}` : 'Claude Code CLI 未就绪';
    $('claude-health').className = `pill ${health.claudeAvailable ? 'ok' : 'bad'}`;
    $('claude-health').title = 'CLI 检测；Claude Code 使用本机账户与模型配置';
  } catch {
    for (const [kind, label] of Object.entries(agentKindNames)) {
      $(`${kind}-health`).textContent = `${label} 状态未知`;
      $(`${kind}-health`).className = 'pill';
    }
  }
  if (!$('dsh-health').textContent.startsWith('DSH ')) { $('dsh-health').textContent = 'DSH 状态未知'; $('dsh-health').className = 'pill'; }
}
restoreDraft();
refresh(); refreshHealth(); loadAgents(); connectEvents();
