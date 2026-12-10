'use strict';
const $ = id => document.getElementById(id);
const usageNames = { chat: '聊天回复', proactive: '插话判断', memory_extract: '记忆提炼', memory_summary: '聊天摘要', persona_learn: '表达学习',
  image_description: '图片描述', image_inspect: '重看图片', embedding_recall: '向量检索', embedding_index: '记忆向量入库', embedding_test: '向量连接测试', decision: '判断模型', rerank: '记忆重排序',
  web_search: '网页搜索', web_fetch: '网页阅读', other: '其他调用' };
const words = { connected: '已连接', disconnected: '已断开', starting: '启动中', ready: '已就绪', stopping: '停止中', failed: '失败', error: '连接异常',
  completed: '已完成', queued: '等待处理', running: '处理中', sending: '发送中', unknown: '结果未知', expired: '已过期', cancelled: '已取消',
  no_trigger: '未触发回复', active: '已启用', disabled: '已停用', pending: '等待激活', scheduled: '等待到点', sent: '已确认发送', succeeded: '已成功', private: '私聊', mention: '@机器人', keyword: '触发词' };
words.connecting = '连接中';
const reasons = { private: '私聊默认回复', mention: '@机器人', keyword: '命中触发词', no_trigger: '未触发回复', duplicate: '重复消息', own_message: '机器人自身消息', group_not_allowed: '群不在白名单', chat_disabled: '聊天已停用', invalid_message: '格式无效', account_mismatch: '账号不匹配' };
const viewTitles = { overview: '主页', chats: '聊天记录', logs: '过程日志', usage: '模型用量', 'model-settings': '回复模型', 'qq-settings': 'QQ 接入', memories: '聊天与记忆', persona: '人设与学习', tooling: '工具与行动', reminders: '定时提醒', plugins: '插件' };
Object.assign(reasons, { proactive_superseded: '已被明确召唤覆盖或目标消息过时', quote: '引用回复小狼', proactive: '主动插话', no_trigger: '未命中直接触发条件' });
const dateFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
const timeFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
let logs = [], cursor = 0, busy = false, selected, runStarted;
let logBefore = null, logHistory = false, logBusy = false, logVersion = 0, logGeneration;
let settings, settingsLoading = false, applying = false;
const dirtyForms = new Set();
let pluginDetails, pluginDirty = false;
const triggerForm = $('trigger-form');
function parkTriggerForm() { $('trigger-settings').append(triggerForm); }
function element(tag, className, text) { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; }
function time(value, full = false) { const date = new Date(value); return Number.isFinite(date.getTime()) ? (full ? dateFormat : timeFormat).format(date) : '—'; }
function tone(state) { return ['completed', 'connected', 'active', 'sent', 'succeeded', 'ready'].includes(state) ? 'good' : ['failed', 'error', 'unknown'].includes(state) ? 'bad' : ['queued', 'running', 'sending', 'pending', 'starting'].includes(state) ? 'waiting' : 'neutral'; }
function badge(state) { return element('span', `badge ${tone(state)}`, words[state] ?? state); }
function notice(text) { $('notice').textContent = text; $('notice').hidden = !text; }
let authenticationLost = false;
function checkAccess(response) {
  if (response.status === 401 && !authenticationLost) { authenticationLost = true; location.reload(); }
}
async function get(path) { const response = await fetch(path, { cache: 'no-store', signal: AbortSignal.timeout(7000) }); checkAccess(response); if (!response.ok) throw new Error(`HTTP ${response.status}`); return response.json(); }
let registeredPages = [], detailDeclarations = {}, customCleanup, customPageVersion = 0;
const viewIcons = {
  logs: 'M5 6.5h14M5 12h14M5 17.5h9', chats: 'M4.5 5.5h15v10h-9l-4.5 3.5v-3.5H4.5z', usage: 'M6 19.5v-7M12 19.5v-13M18 19.5v-9.5M4 19.5h16',
  tooling: 'M14.7 6.3a4 4 0 0 0-5.2 5.2l-5 5 2.9 3 5-5a4 4 0 0 0 5.2-5.3l-2.4 2.4-2.6-.6-.6-2.6z', 'model-settings': 'M7.5 7.5h9v9h-9zM10 3.5v4M14 3.5v4M10 16.5v4M14 16.5v4M3.5 10h4M3.5 14h4M16.5 10h4M16.5 14h4',
  'trigger-settings': 'M13 3.5 5.5 13h5.5l-1 7.5L17.5 11H12z', memories: 'M6 4.5h9.5a2.5 2.5 0 0 1 2.5 2.5v12.5H8.5A2.5 2.5 0 0 1 6 17zM6 17a2.5 2.5 0 0 1 2.5-2.5H18M9.5 8.5h5',
  persona: 'M12 11.5a3.75 3.75 0 1 0 0-7.5 3.75 3.75 0 0 0 0 7.5zM5 20a7 7 0 0 1 14 0', reminders: 'M6.5 16V11a5.5 5.5 0 0 1 11 0v5l1.5 2h-14zM10 20.5h4',
};
function showView(requested, fromHistory = false) {
  customCleanup?.(); customCleanup = undefined;
  const version = ++customPageVersion;
  const page = registeredPages.find(page => page.id === requested || page.view === requested);
  const view = page?.view ?? (page?.entry ? `registered-${page.id}` : requested);
  if (page?.entry && !$(view)) { const section = element('section', 'view'); section.id = view; $('notice').parentNode.insertBefore(section, document.querySelector('footer')); }
  if (!$(view)?.classList.contains('view')) return;
  for (const section of document.querySelectorAll('.view')) section.hidden = section.id !== view;
  for (const button of document.querySelectorAll('.nav')) { button.classList.toggle('active', button.dataset.view === (page?.id ?? view)); if (button.dataset.view === (page?.id ?? view)) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current'); }
  $('page-title').textContent = page?.title ?? viewTitles[view] ?? requested;
  // Keep the current page in the URL so refresh, bookmarks and the back button return to it.
  const route = page?.id ?? view, target = route === 'overview' ? location.pathname + location.search : `#${encodeURIComponent(route)}`;
  if (!fromHistory && decodeURIComponent(location.hash.slice(1)) !== (route === 'overview' ? '' : route)) history.pushState({ view: route }, '', target);
  document.title = `小狼 · ${$('page-title').textContent}`;
  window.scrollTo(0, 0);
  if (page?.entry) mountPanelContent(page, $(view)).then(cleanup => { if (version === customPageVersion) customCleanup = cleanup; else cleanup?.(); }).catch(() => notice('页面加载失败'));
  if (view === 'overview') { refreshSystem(); refreshHome(); }
  if (view === 'chats') refreshChats();
  if (view === 'memories') refreshMemory();
  if (view === 'persona') { loadPersonaPrompt(); refreshPersona(); }
  if (view === 'tooling') refreshTools();
  if (view === 'reminders') refreshReminders();
  if (view === 'logs') { renderLogs(); if (!logHistory) refreshLogs(); }
  if (view === 'usage') refreshUsage();
  if (view.endsWith('-settings') && !settings) loadSettings();
}
async function mountPanelContent(content, root, plugin) {
  const controller = new AbortController();
  const target = element('div', 'plugin-content'); root.replaceChildren(target);
  const module = await import(content.entry);
  if (typeof module.mount !== 'function') throw new Error('invalid_panel_module');
  const cleanup = await module.mount({ root: target, plugin: plugin ?? { id: content.plugin }, signal: controller.signal,
    api: { get, request: async (path, body) => { if (!settings) await loadSettings(); const result = await settingsRequest(path, body); if (result.model && result.qq && result.trigger) fillSettings(result); return result; } },
    navigate: showView, openPlugin });
  return () => { controller.abort(); if (typeof cleanup === 'function') cleanup(); target.remove(); };
}
async function loadPanel() {
  try {
    const registration = await get('/api/panel'); registeredPages = registration.pages; detailDeclarations = registration.details;
    $('plugin-navigation').replaceChildren(...registeredPages.map(page => {
      const button = element('button', 'nav'), mark = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      for (const [name, value] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.65', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) mark.setAttribute(name, value);
      const shape = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      shape.setAttribute('d', viewIcons[page.view] ?? 'M5 3.5h14v17H5zM9 8h6M9 12h6M9 16h3'); mark.append(shape);
      button.type = 'button'; button.dataset.view = page.id; button.append(mark, document.createTextNode(page.title));
      button.addEventListener('click', () => showView(page.id)); return button;
    }));
  } catch { notice('插件页面加载失败'); }
}
let homeBusy = false;
async function refreshHome() {
  if (homeBusy) return;
  homeBusy = true;
  try {
    const data = await get('/api/panel/home');
    const cards = data.items.map(item => {
      const card = element('article', 'panel panel-open info-row home-module'); card.dataset.home = item.id;
      card.append(element('span', 'home-module-title info-label', item.title), element('strong', `home-module-value info-value ${item.tone}`, item.value));
      if (item.detail) card.append(element('small', 'muted info-detail', item.detail));
      if (item.action) {
        const button = element('button', 'link info-action', '配置 →'); button.type = 'button';
        button.addEventListener('click', () => item.action.page ? showView(item.action.page) : openPlugin(item.action.plugin));
        card.append(button);
      }
      return card;
    });
    const root = $('home-modules');
    // Preserve focused controls while unchanged polling results arrive.
    const snapshot = JSON.stringify(data.items);
    if (root.dataset.snapshot !== snapshot) { root.replaceChildren(...cards); root.dataset.snapshot = snapshot; }
    root.hidden = !cards.length;
  } catch {
    for (const value of document.querySelectorAll('.home-module-value')) { value.textContent = '暂不可用'; value.className = 'home-module-value info-value neutral'; }
    for (const detail of document.querySelectorAll('.home-module small')) detail.remove();
    delete $('home-modules').dataset.snapshot;
  } finally { homeBusy = false; }
}
function bytes(value) { return value >= 1073741824 ? `${(value / 1073741824).toFixed(1)} GB` : `${(value / 1048576).toFixed(1)} MB`; }
async function refreshSystem() {
  try {
    const data = await get('/api/panel/system');
    $('host-cpu').textContent = data.machine.cpuModel; $('host-cores').textContent = data.machine.logicalCpus;
    $('host-memory').textContent = bytes(data.machine.memoryTotal); $('host-system').textContent = `${data.machine.platform} / ${data.machine.arch}`;
    $('process-memory').textContent = bytes(data.process.memoryBytes);
    $('process-cpu').textContent = `${data.process.cpuPercent.toFixed(2)}%`;
    $('process-cpu').title = '相对于全部逻辑核心'; $('process-heap').textContent = bytes(data.process.heapBytes); $('process-node').textContent = data.process.nodeVersion;
    $('container-limit-row').hidden = !data.container.memoryLimit; $('container-limit').textContent = data.container.memoryLimit ? bytes(data.container.memoryLimit) : '—';
  } catch { $('process-memory').textContent = '暂时无法读取'; }
}
for (const button of document.querySelectorAll('[data-view]')) button.addEventListener('click', event => {
  if (button.tagName === 'A') { if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); }
  showView(button.dataset.view);
});
for (const button of document.querySelectorAll('[data-open-plugin]')) button.addEventListener('click', () => openPlugin(button.dataset.openPlugin));
function renderStatus(status) {
  $('hero-state').textContent = ({ ready: '运行正常', starting: '启动中', stopping: '停止中', failed: '启动失败' })[status.state] ?? '暂不可用';
  $('today-date').textContent = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'long', day: 'numeric', weekday: 'long' }).format(new Date());
  const counts = status.counts;
  $('pending').textContent = counts ? `${(counts.running ?? 0) + (counts.sending ?? 0)} / ${counts.queued ?? 0}` : '—';
  $('completed').textContent = counts ? `已完成 ${counts.completed ?? 0} 轮` : '会话存储未启用';
  const seconds = Math.floor(status.uptimeMs / 1000), minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60);
  $('uptime').textContent = hours ? `${hours} 小时 ${minutes % 60} 分` : minutes ? `${minutes} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
  $('failures').textContent = counts ? ['failed', 'unknown', 'cancelled', 'expired'].reduce((total, key) => total + (counts[key] ?? 0), 0) : '—';
  $('last-message').textContent = status.lastMessage ? time(status.lastMessage, true) : status.intakeEnabled ? '本次启动尚无消息' : '消息接收未启用';
  const active = status.plugins.filter(plugin => plugin.state === 'active').length;
  $('plugin-count').textContent = `${active} / ${status.plugins.length}`;
  const builtin = status.plugins.filter(plugin => plugin.kind === 'builtin').length;
  $('plugins-summary').textContent = `内置 ${builtin} · 外挂 ${status.plugins.length - builtin} · 已启用 ${active}`;
  $('plugin-empty').hidden = status.plugins.length > 0;
  renderPlugins(status.plugins);
}
let pluginCatalog = [];
function renderPlugins(plugins = pluginCatalog) {
  pluginCatalog = plugins;
  const query = $('plugin-search').value.trim().toLowerCase(), source = $('plugin-source').value;
  const filtered = plugins.filter(plugin => (!source || plugin.kind === source) && `${plugin.title} ${plugin.id}`.toLowerCase().includes(query));
  $('plugin-empty').hidden = filtered.length > 0;
  $('plugin-empty').textContent = '暂无匹配插件';
  $('plugin-rows').replaceChildren(...filtered.map(plugin => {
    const card = element('button', 'plugin-card'); card.type = 'button'; card.setAttribute('aria-label', `查看插件：${plugin.title ?? plugin.id}`);
    const head = element('div', 'plugin-card-heading');
    head.append(element('strong', '', plugin.title ?? plugin.id), badge(plugin.state));
    const foot = element('div', 'plugin-card-footer'); foot.append(element('span', '', plugin.kind === 'builtin' ? '内置' : '外挂'), element('span', '', '↗'));
    card.append(head, element('small', 'module', plugin.id), foot);
    card.addEventListener('click', () => openPlugin(plugin.id)); return card;
  }));
}
$('plugin-search').addEventListener('input', () => renderPlugins());
$('plugin-source').addEventListener('change', () => renderPlugins());

function renderLogs() {
  $('log-count').textContent = logs.length;
  const box = $('log-list'), top = box.scrollTop;
  const open = new Set([...box.querySelectorAll('details[open]')].map(node => node.dataset.log));
  box.replaceChildren(...logs.map(({ seq, entry, display }) => {
    const row = element('div', `log-line ${entry.level ?? 'info'}`), body = element('div');
    row.append(element('time', '', time(entry.time, true))); body.append(element('strong', '', display?.title ?? entry.label ?? entry.code));
    if (entry.preview !== undefined) body.append(element('p', 'log-preview', entry.preview));
    const result = [entry.reason ? reasons[entry.reason] ?? entry.reason : '', entry.errorCode, entry.durationMs === undefined ? '' : `${entry.durationMs} ms`].filter(Boolean);
    if (result.length) body.append(element('p', 'log-result', result.join(' · ')));
    const cause = entry.fields?.find(field => field.label === '异常')?.value;
    if (cause !== undefined) body.append(element('p', 'log-cause', String(cause)));
    if (display?.meta) {
      const detail = element('details', 'log-meta'); detail.dataset.log = String(seq); detail.open = open.has(String(seq));
      detail.append(element('summary', '', '技术信息'), element('div', 'mono', display.meta)); body.append(detail);
    }
    row.append(body); return row;
  }));
  if (!logs.length) box.append(element('p', 'empty', '暂无日志'));
  $('log-older').disabled = logBusy || !logBefore;
  $('log-latest').hidden = !logHistory;
  box.scrollTop = !logHistory && $('follow').checked ? box.scrollHeight : top;
}
let logEventsBusy = false, logEventsUpdated = 0;
async function refreshLogEvents() {
  if (logEventsBusy || Date.now() - logEventsUpdated < 10000) return;
  logEventsBusy = true;
  try {
    const data = await get('/api/logs/events'), select = $('log-event'), selected = select.value;
    const options = [element('option', '', `全部事件（${data.total}）`)]; options[0].value = '';
    const labels = new Map(); for (const item of data.events) labels.set(item.label ?? item.code, (labels.get(item.label ?? item.code) ?? 0) + 1);
    for (const item of data.events) { const label = item.label ?? item.code; const option = element('option', '', labels.get(label) > 1 ? `${label} · ${item.code}` : label); option.value = item.code; options.push(option); }
    if (selected && !data.events.some(item => item.code === selected)) { const option = element('option', '', select.selectedOptions[0]?.textContent ?? selected); option.value = selected; options.push(option); }
    const snapshot = JSON.stringify(options.map(option => [option.value, option.textContent]));
    if (select.dataset.snapshot !== snapshot) { select.replaceChildren(...options); select.value = selected; select.dataset.snapshot = snapshot; }
    logEventsUpdated = Date.now();
  } catch { /* Keep the current selection; log reads have their own error state. */ }
  finally { logEventsBusy = false; }
}
function resetLogs() {
  logVersion++; logs = []; cursor = 0; logBefore = null; logHistory = false; renderLogs(); refreshLogs();
}
async function refreshLogs(older = false) {
  if (logBusy || logHistory && !older) return;
  logBusy = true; const version = logVersion;
  const box = $('log-list'), height = box.scrollHeight, top = box.scrollTop;
  let more = false;
  try {
    const query = new URLSearchParams({ limit: '200', q: $('log-filter').value.trim(), event: $('log-event').value, level: $('log-level').value });
    refreshLogEvents();
    if (older && logBefore) query.set('before', logBefore); else if (cursor) query.set('after', cursor);
    let page = await get(`/api/logs?${query}`);
    if (version !== logVersion) return;
    if (logGeneration && logGeneration !== page.generation || page.reset) {
      logs = []; cursor = 0; logBefore = null; logHistory = false;
      query.delete('after'); query.delete('before'); page = await get(`/api/logs?${query}`);
      if (version !== logVersion) return;
    }
    logGeneration = page.generation;
    const initial = !logs.length, merged = new Map(logs.map(item => [item.seq, item]));
    for (const item of page.items) merged.set(item.seq, item);
    const ordered = [...merged.values()].sort((a,b) => a.seq - b.seq);
    logs = older ? ordered.slice(0, 500) : ordered.slice(-500);
    if (older || initial) logBefore = page.before;
    else if (logBefore !== null || ordered.length > 500) logBefore = logs[0]?.seq ?? null;
    if (older) logHistory = true; else { cursor = page.cursor; more = page.hasMore; }
    $('log-status').textContent = page.degraded ? '部分日志未能保存' : page.persistent ? '' : '临时记录';
    renderLogs();
    if (older) box.scrollTop = top + box.scrollHeight - height;
  } catch (error) {
    if (version === logVersion) $('log-status').textContent = error.message === 'HTTP 503' ? '日志服务未启用' : '日志读取失败';
  } finally {
    logBusy = false; $('log-older').disabled = !logBefore;
    if (version !== logVersion || more) queueMicrotask(() => refreshLogs());
  }
}
function detailSection(title, text, className = '') {
  const section = element('section', 'detail-section'); section.append(element('h3', '', title), element('div', `bubble ${className}`, text)); return section;
}
async function openDetail(id) {
  selected = id; $('detail-body').replaceChildren(element('p', 'empty', '正在读取…'));
  if (!$('detail').open) $('detail').showModal();
  try {
    const detail = await get(`/api/turns/${encodeURIComponent(id)}`);
    if (selected !== id) return;
    const body = $('detail-body'), meta = element('div', 'detail-meta');
    meta.append(badge(detail.state), element('span', '', time(detail.received, true)), element('span', '', reasons[detail.reason] ?? detail.reason));
    body.replaceChildren(meta, element('p', 'mono', `轮次 ${detail.id}`));
    if (detail.plan) body.append(detailSection('插话目标', detail.plan.replies.map(reply => `消息 ${reply.seq}：${reply.reason}`).join('\n') + `\n上下文截至 ${detail.plan.through}；共用生成轮次 ${detail.plan.id}`));
    if (detail.errorCode) body.append(element('p', 'error-box', `失败原因：${detail.errorCode}。发送结果未知时不会自动重发，请核对 QQ。`));
    body.append(detailSection(`收到消息${detail.inputTruncated ? '（已截断）' : ''}`, detail.input || '（非文字消息）'));
    body.append(detailSection(`已确认回复${detail.replyTruncated ? '（已截断）' : ''}`, detail.reply || '尚无已确认发送的回复', 'reply'));
    if (detail.sends.length) {
      const section = element('section', 'detail-section'); section.append(element('h3', '', '逐段发送结果'));
      for (const send of detail.sends) { const row = element('div', 'send-line'); row.append(element('span', 'muted', send.kind === 'feedback' ? '故障提示 ' : `第 ${send.part} 段 `), badge(send.state), element('p', '', send.text)); if (send.receipt) row.append(element('div', 'mono', `回执 ${send.receipt}`)); section.append(row); }
      body.append(section);
    }
    try { const recall = await get(`/api/memory-recalls/${encodeURIComponent(detail.plan?.id ?? id)}`);
      if (selected === id && (recall.items?.length || recall.summary)) body.append(detailSection('本轮使用的记忆与摘要', [recall.summary ? `摘要：${recall.summary}` : '', ...(recall.items ?? []).map(item => `${item.content}\n记忆 ${item.id} · 来源 ${item.sources.join(', ')}`)].filter(Boolean).join('\n\n')));
      if (selected === id && recall.plan) {
        const names = { system: '系统提示与工具', current: '当前消息', recent: '最近原文', summary: '摘要分段', recall: '召回记忆', older: '更早原文' };
        body.append(detailSection('本轮输入分配', [`合计 ${numberText(recall.plan.used)} / ${numberText(recall.plan.budget)} Token`,
          ...Object.entries(recall.plan.sections).map(([key, section]) => `${names[key] ?? key}：${numberText(section.tokens)} Token${section.dropped ? ` · 放不下 ${section.dropped} 项` : ''}`)].join('\n')));
      }
    } catch { /* Older server versions may not expose memories. */ }
    if (detail.tools.length) body.append(detailSection('工具调用', detail.tools.map(tool => `${tool.name} · ${words[tool.state] ?? tool.state}`).join('\n')));
    try {
      const usage = await get(`/api/usage?range=all&turn=${encodeURIComponent(detail.plan?.id ?? id)}`);
      if (selected === id) body.append(detailSection('本轮 API 用量', usage.summary.calls ? [
        `合计 ${numberText(usage.summary.total)} Token · ${usage.summary.calls} 次请求${usage.summary.unknown ? ` · ${usage.summary.unknown} 次用量未知` : ''}`,
        ...usage.byPurpose.map(row => `${usageNames[row.purpose] ?? row.purpose}：输入 ${numberText(row.input)}，输出 ${numberText(row.output)}，合计 ${numberText(row.total)} Token`),
      ].join('\n') : '这轮没有用量记录（更新前的调用无法补算）。'));
    } catch { /* Usage may be unavailable on an older server. */ }
    const button = element('button', 'secondary detail-log-button', '查看这一轮的过程日志');
    button.addEventListener('click', () => { $('detail').close(); selected = undefined; $('log-filter').value = detail.id; $('log-event').value = ''; $('log-level').value = ''; resetLogs(); showView('logs'); }); body.append(button);
  } catch { $('detail-body').replaceChildren(element('p', 'error-box', '暂时无法读取详情，请关闭后重试。')); }
}
$('close-detail').addEventListener('click', () => { selected = undefined; $('detail').close(); });
$('detail').addEventListener('close', () => { selected = undefined; });
let logSearchTimer;
$('log-filter').addEventListener('input', () => { clearTimeout(logSearchTimer); logSearchTimer = setTimeout(resetLogs, 250); });
$('clear-filter').addEventListener('click', () => { clearTimeout(logSearchTimer); $('log-filter').value = ''; $('log-event').value = ''; $('log-level').value = ''; resetLogs(); });
$('log-event').addEventListener('change', resetLogs);
$('log-level').addEventListener('change', resetLogs);
$('log-older').addEventListener('click', () => refreshLogs(true));
$('log-latest').addEventListener('click', resetLogs);
$('follow').addEventListener('change', renderLogs);
async function poll() {
  if (busy) return; busy = true;
  try {
    const status = await get('/api/status');
    if (runStarted !== undefined && runStarted !== status.started) {
      settings = undefined; dirtyForms.clear(); await loadSettings(); await loadPanel();
    }
    if (applying && status.state === 'ready') { await loadSettings(); if (settings && !settings.pendingRestart) { applying = false; fillSettings(settings); } }
    runStarted = status.started;
    renderStatus(status);
    if (!$('overview').hidden) await Promise.all([refreshSystem(), refreshHome()]);
    if (!$('logs').hidden && !logHistory) refreshLogs();
    notice('');
    if (!$('chats').hidden) await refreshChats();
    if (!$('tooling').hidden) await refreshTools();
    if (!$('reminders').hidden) await refreshReminders();
    if (!$('usage').hidden && Date.now() - usageUpdated > 10000) await refreshUsage(false);
  } catch { notice('连接中断，显示上次数据。'); }
  finally { busy = false; }
}

const settingsErrors = {
  proactive_reply_invalid: '多目标回复格式异常，未发送。', proactive_candidate_too_long: '消息超过插话判断预算。',
  model_output_truncated: '生成达到上限，结果未保存。', model_timeout: '模型请求超时。', turn_timeout: '本轮处理超时。', model_network: '模型连接异常。',
  model_empty_response: '模型未返回有效内容。', model_invalid_json: '模型返回格式异常。', model_http_429: '模型请求过于频繁。', cancelled: '处理已中断。',
  data_busy: '小狼正在处理消息或发送提醒，请稍后再删。', message_not_found: '这条消息已经不存在，请刷新。', invalid_delete_request: '删除请求无效，请刷新后重试。',
  conversation_conflict: '会话备注已被修改，请关闭窗口重新编辑。', invalid_conversation_request: '备注最多 80 字，不能包含换行。', conversation_not_found: '会话已不存在，请刷新列表。',
  persona_rate_limited: '已达到学习冷却时间或每日上限。', persona_not_enough_messages: '本批用户消息不足，继续聊天后再学习。', persona_catalog_full: '表达习惯已达上限，后续只更新已有习惯。', persona_busy: '正在学习，请稍后刷新。', invalid_persona_result: '本次学习结果未通过检查，原补充保持不变。',
  persona_conflict: '学习补充已有新版本，草稿已保留；请刷新并核对后重试。', invalid_persona_request: '学习补充格式不正确或超过长度上限。', persona_not_found: '找不到这份学习补充。', persona_disabled: '后台学习尚未开启。',
  reminder_not_found: '这条提醒已不存在，请刷新列表。', invalid_reminder_request: '提醒参数不正确。', reminders_unavailable: '定时提醒服务暂时不可用。',
  memory_conflict: '记忆已更新，请关闭详情重新读取后再修改。', invalid_memory_request: '记忆字段填写不正确，请检查内容、用户ID或有效期。', memory_not_found: '这条记忆已不存在。', memory_disabled: '记忆功能尚未启用，请先在插件配置中开启并应用。', embedding_key_missing: '尚未配置百炼 API Key。', embedding_http_401: '百炼鉴权失败，请检查 API Key 和业务空间地址。', embedding_http_403: '百炼未授权此模型，请检查模型权限和地址。', embedding_http_404: '百炼地址或模型标识不正确。', embedding_network: '向量服务暂时无法连接或请求超时。', rerank_timeout: '记忆重排序超时，本轮只召回强匹配。', rerank_network: '记忆重排序服务暂时无法连接。', rerank_http_401: '百炼重排序鉴权失败，请检查 API Key。', rerank_http_403: '百炼未授权重排序模型，请检查模型权限。', rerank_http_404: '重排序地址或模型标识不正确。', rerank_invalid_response: '重排序返回格式不正确。', memory_batch_skipped: '有一批聊天连续 3 次整理失败，已跳过。', settings_conflict: '配置已被其他页面修改，请重新读取后再保存。', settings_busy: '配置正在保存或应用，请稍后重试。',
  chat_busy: '小狼正在处理消息，请等回复结束后再应用。已保存的配置不会丢失。', no_pending_settings: '没有需要应用的新配置。',
  invalid_config: '参数不符合范围，请检查表单。', invalid_qq_config: 'QQ 配置不完整或超出范围，请检查。',
  invalid_saved_settings: '配置不符合要求，请检查字段和填写范围。', invalid_secret: '密钥格式不正确，请检查是否包含换行。',
  invalid_url: 'API 地址格式不正确，不能包含账号、密码或查询参数。',
  write_authorization_required: '页面连接已更新，请重新读取配置后再保存。', configuration_unavailable: '当前运行方式没有启用配置写入服务。',
  trigger_configuration_unavailable: '当前使用外部触发插件，请配置该插件。',
  plugin_required: '该插件没有可保存的启停配置。', plugin_not_configurable: '插件尚未声明可编辑的配置。', invalid_plugin_config: '插件配置不符合声明的格式，请检查。', plugin_not_found: '插件不存在，请刷新列表。',
  settings_write_failed: '配置未保存成功，请检查数据目录权限。', invalid_settings_request: '配置格式不正确，请重新读取后重试。',
};
function statusError(id, codes) {
  const status = $(id), errors = [...new Set(codes.filter(Boolean))];
  let details = $(id + '-error');
  if (!details) {
    details = element('details', 'status-error technical-details'); details.id = id + '-error';
    details.append(element('summary', '', '技术信息'), element('code'));
    status.after(details);
  }
  details.hidden = !errors.length;
  const text = errors.join('\n'); if (details.lastElementChild.textContent !== text) details.lastElementChild.textContent = text;
  if (errors.length) status.append(element('span', 'status-problem', ' · ' + errors.map(code => settingsErrors[code] ?? '处理异常').join(' · ')));
}
async function settingsRequest(path, body) {
  const response = await fetch(path, { cache: 'no-store', signal: AbortSignal.timeout(7000),
    ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Xiaolang-Token': settings.writeToken }, body: JSON.stringify(body) }) });
  checkAccess(response);
  const result = await response.json();
  if (!response.ok) throw new Error(settingsErrors[result.error] ?? '操作未完成，请稍后重试。');
  return result;
}
function formMessage(section, message, kind = '') {
  const target = $(`${section}-settings-message`); target.textContent = message; target.className = kind ? `form-${kind}` : 'muted';
}
function formValue(form, name, value) { form.elements.namedItem(name).value = value ?? ''; }
function fillSettings(data, sections = ['model', 'qq', 'trigger']) {
  settings = data;
  $('settings-banner').hidden = !data.pendingRestart && !data.lastApplyFailed;
  $('settings-banner-text').textContent = data.lastApplyFailed ? '应用失败，已恢复原配置。' : '已保存，待应用。';
  $('apply-settings').disabled = !data.pendingRestart || applying;
  $('apply-settings').textContent = applying ? '正在应用…' : '应用配置并重启';
  $('model-active').textContent = data.active.model;
  $('qq-active').textContent = data.active.environment === 'production' ? '正式环境' : '沙箱环境';
  for (const section of sections) {
    if (dirtyForms.has(section)) continue;
    const form = $(`${section}-form`), values = data[section];
    if (section === 'model') {
      for (const name of ['baseUrl', 'name', 'maxOutputTokens', 'retries', 'temperature', 'topP', 'reasoningEffort', 'imageInspectThinking']) formValue(form, name, values[name]);
      formValue(form, 'thinking', String(values.thinking)); formValue(form, 'timeoutSeconds', values.timeoutMs / 1000);
      formValue(form, 'stop', (values.stop ?? []).join('\n'));
      if (data.turnTimeoutMs) $('model-budget-note').textContent = `单轮上限 ${data.turnTimeoutMs / 1000} 秒`;
    } else if (section === 'qq') {
      for (const name of ['appId', 'environment', 'groupMessages']) formValue(form, name, values[name]);
      formValue(form, 'connectTimeoutSeconds', values.connectTimeoutMs / 1000); formValue(form, 'groupIds', (values.groupIds ?? []).join('\n'));
      for (const control of form.elements) control.disabled = values.supported === false;
    }
    if (section === 'trigger') {
      for (const name of ['privateReply', 'groupMention', 'groupReply', 'groupKeywords']) form.elements.namedItem(name).checked = values[name];
      formValue(form, 'words', (values.words ?? []).join('\n'));
      form.elements.namedItem('proactiveEnabled').checked = values.proactive.enabled;
      formValue(form, 'proactiveThinking', values.proactive.thinking ?? 'off');
      formValue(form, 'proactiveGroups', values.proactive.excludedGroupIds.join('\n'));
      for (const name of ['activeSeconds', 'idleSeconds', 'idleMessages', 'historyMessages', 'maxRepliesPerMinute']) formValue(form, name, values.proactive[name]);
      formValue(form, 'proactiveDecider', values.proactive.decider ?? 'veto');
      formValue(form, 'deciderMaxPerDay', values.proactive.deciderMaxPerDay ?? 300);
      for (const control of form.elements) control.disabled = values.supported === false;
      $('trigger-provider').textContent = values.supported === false ? '使用外部替换插件' : '内置默认插件';
      formMessage(section, values.supported === false ? '使用外部触发配置' : '');
      continue;
    }
    formValue(form, 'secret', '');
    $(`${section}-secret-state`).textContent = values.secretConfigured ? '已配置' : '未配置';
    formMessage(section, '');
  }
  syncThinkingFields();
}
async function loadSettings(sections = ['model', 'qq', 'trigger']) {
  if (settingsLoading) return; settingsLoading = true;
  try { fillSettings(await settingsRequest('/api/settings'), sections); }
  catch (error) { for (const section of ['model', 'qq', 'trigger']) formMessage(section, error.message, 'error'); }
  finally { settingsLoading = false; }
}
function syncThinkingFields() {
  const form = $('model-form'), thinking = form.elements.namedItem('thinking').value === 'true';
  form.elements.namedItem('temperature').disabled = thinking;
  form.elements.namedItem('topP').disabled = !thinking;
  form.elements.namedItem('reasoningEffort').disabled = !thinking;
}
for (const section of ['model', 'qq', 'trigger']) {
  const form = $(`${section}-form`);
  form.addEventListener('input', () => { dirtyForms.add(section); formMessage(section, '有未保存的修改。'); syncThinkingFields(); });
  form.addEventListener('change', () => { dirtyForms.add(section); formMessage(section, '有未保存的修改。'); syncThinkingFields(); });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!settings) { await loadSettings(); return; }
    const control = name => form.elements.namedItem(name).value;
    const lines = value => value.split(/\r?\n/).map(item => item.trim()).filter(Boolean);
    let value;
    if (section === 'model') {
      value = { baseUrl: control('baseUrl').trim(), name: control('name').trim(), thinking: control('thinking') === 'true',
        maxOutputTokens: Number(control('maxOutputTokens')), timeoutMs: Number(control('timeoutSeconds')) * 1000, retries: Number(control('retries')) };
      for (const name of ['temperature', 'topP']) if (control(name) !== '') value[name] = Number(control(name));
      if (control('reasoningEffort')) value.reasoningEffort = control('reasoningEffort');
      if (control('imageInspectThinking')) value.imageInspectThinking = control('imageInspectThinking');
      if (lines(control('stop')).length) value.stop = lines(control('stop'));
    } else if (section === 'qq') value = { appId: control('appId').trim(), environment: control('environment'), groupMessages: control('groupMessages'),
      connectTimeoutMs: Number(control('connectTimeoutSeconds')) * 1000, groupIds: lines(control('groupIds')) };
    else value = { privateReply: form.elements.namedItem('privateReply').checked, groupMention: form.elements.namedItem('groupMention').checked, groupReply: form.elements.namedItem('groupReply').checked,
      groupKeywords: form.elements.namedItem('groupKeywords').checked, words: [...new Set(lines(control('words')))],
      proactive: { enabled: form.elements.namedItem('proactiveEnabled').checked, thinking: control('proactiveThinking'), excludedGroupIds: [...new Set(lines(control('proactiveGroups')))],
        ...Object.fromEntries(['activeSeconds', 'idleSeconds', 'idleMessages', 'historyMessages', 'maxRepliesPerMinute'].map(name => [name, Number(control(name))])),
        decider: control('proactiveDecider'), deciderMaxPerDay: Number(control('deciderMaxPerDay')),
        // Policy coefficients have no form yet; keep what is saved.
        ...(settings.trigger?.proactive?.policy ? { policy: settings.trigger.proactive.policy } : {}) } };
    const button = form.querySelector('button[type="submit"]'); button.disabled = true;
    try {
      const result = await settingsRequest(`/api/settings/${section}`, { revision: settings.revision, value, ...(section === 'trigger' ? {} : { secret: control('secret') }) });
      dirtyForms.delete(section); fillSettings(result, [section]);
      formMessage(section, result.pendingRestart ? '已保存，待应用。' : '没有变更。', 'success');
    } catch (error) { formMessage(section, error.message, 'error'); }
    finally { button.disabled = false; }
  });
}
for (const button of document.querySelectorAll('[data-reload-settings]')) button.addEventListener('click', () => {
  const section = button.dataset.reloadSettings; dirtyForms.delete(section); loadSettings([section]);
});
$('apply-settings').addEventListener('click', async () => {
  if (!settings || applying) return;
  if (dirtyForms.size || pluginDirty || personaPromptDirty) { $('settings-banner-text').textContent = '还有未保存的修改，请先保存，再应用配置。'; return; }
  applying = true; $('apply-settings').disabled = true;
  try {
    await settingsRequest('/api/settings/apply', { revision: settings.revision });
    $('settings-banner-text').textContent = '正在重启…'; $('apply-settings').textContent = '正在应用…';
  } catch (error) {
    applying = false; $('apply-settings').disabled = false; $('settings-banner-text').textContent = error.message;
  }
});


let detailCleanup, detailMountVersion = 0;
async function openPlugin(id) {
  detailCleanup?.(); detailCleanup = undefined; const version = ++detailMountVersion;
  parkTriggerForm();
  pluginDetails = undefined; pluginDirty = false;
  $('plugin-title').textContent = '正在读取…'; $('plugin-detail-body').replaceChildren();
  if (!$('plugin-detail').open) $('plugin-detail').showModal();
  try { const detail = await settingsRequest(`/api/plugins/${encodeURIComponent(id)}`); if (version === detailMountVersion) renderPlugin(detail); }
  catch (error) { $('plugin-detail-body').append(element('p', 'error-box', error.message)); }
}
function renderPlugin(detail) {
  parkTriggerForm();
  pluginDetails = detail; pluginDirty = false;
  $('plugin-title').textContent = detail.title;
  const body = $('plugin-detail-body'), meta = element('div', 'detail-meta');
  meta.append(badge(detail.state), element('span', '', detail.kind === 'builtin' ? '内置' : '外挂'));
  const technical = element('details', 'technical-details');
  technical.append(element('summary', '', '技术信息'), element('p', 'mono', `${detail.id} · ${detail.module}`));
  body.replaceChildren(meta);
  if (detail.missingDependencies?.length) body.append(detailSection('等待服务', detail.missingDependencies.join('、')));
  const relations = element('div', 'plugin-relations');
  relations.append(detailSection('依赖服务', detail.dependencies.join('、') || '无'), detailSection('提供服务', detail.provides.join('、') || '无')); technical.append(relations);
  for (const page of registeredPages.filter(page => page.plugin === detail.id)) {
    const button = element('button', 'secondary detail-log-button', page.title); button.type = 'button';
    button.addEventListener('click', () => { $('plugin-detail').close(); showView(page.id); }); body.append(button);
  }
  const form = element('form', 'plugin-form'), fields = element('div', 'form-grid');
  if (detail.canToggle) {
    const line = element('label', 'switch-line'), text = element('span');
    text.append(element('strong', '', '启用插件'));
    const enabled = element('input'); enabled.type = 'checkbox'; enabled.name = '_enabled'; enabled.checked = detail.enabled; enabled.disabled = !detail.canToggle;
    line.append(text, enabled); form.append(line);
  }
  for (const [name, definition] of Object.entries(detailDeclarations[detail.id] ? {} : detail.schema?.properties ?? {})) {
    const toggle = definition.type === 'boolean', multiline = definition.type === 'array' || definition.type === 'string' && definition.maxLength > 4096;
    const label = element('label', toggle ? 'switch-line field-switch full' : `field${multiline || definition.maxLength > 512 ? ' full' : ''}`), required = detail.schema.required?.includes(name);
    label.append(element('span', '', definition.title || name));
    let input;
    if (definition.enum) {
      input = element('select');
      if (!required) { const option = element('option', '', '默认'); option.value = ''; input.append(option); }
      const labels = detail.id === 'xiaolang-output' ? { normal: '普通输出', streaming: '流式输出' }
        : (detail.id === 'xiaolang-memory' && name.endsWith('Thinking')) || (detail.id === 'xiaolang-persona' && name === 'learningThinking') ? { off: '关闭思考', low: '低 · low', high: '高 · high', max: '最高 · max' } : {};
      for (const item of definition.enum) { const option = element('option', '', labels[item] ?? String(item)); option.value = String(item); input.append(option); }
    } else if (multiline) { input = element('textarea'); input.rows = definition.type === 'array' ? 3 : 7; }
    else { input = element('input'); input.type = toggle ? 'checkbox' : definition.writeOnly ? 'password' : ['number', 'integer'].includes(definition.type) ? 'number' : 'text'; }
    input.name = name;
    if (definition.type === 'boolean') input.checked = detail.config[name] ?? definition.default ?? false;
    else input.value = definition.writeOnly ? '' : definition.type === 'array' ? (detail.config[name] ?? definition.default ?? []).join('\n') : detail.config[name] ?? definition.default ?? '';
    if (definition.writeOnly) { input.autocomplete = 'new-password'; input.placeholder = detail.secretConfigured[name] ? '已有配置，留空保留' : '尚未配置'; }
    if (required && !definition.writeOnly && !toggle) input.required = true;
    if (definition.minimum !== undefined) input.min = definition.minimum;
    if (definition.maximum !== undefined) input.max = definition.maximum;
    if (definition.type === 'integer') input.step = '1'; else if (definition.type === 'number') input.step = 'any';
    if (definition.maxLength !== undefined) input.maxLength = definition.maxLength;
    if (definition.description) input.title = definition.description;
    label.append(input); fields.append(label);
  }
  if (fields.children.length) form.append(fields);
  if (!detail.schema && !detailDeclarations[detail.id]) form.append(element('p', 'muted', '无配置项'));
  if (detail.canToggle || detail.schema) {
    const footer = element('div', 'form-footer'), message = element('p', 'muted', ''), save = element('button', 'primary', '保存');
    save.type = 'submit'; message.setAttribute('role', 'status'); footer.append(message, save); form.append(footer);
    form.addEventListener('input', () => { pluginDirty = true; message.textContent = '有未保存的修改。'; });
    form.addEventListener('change', () => { pluginDirty = true; message.textContent = '有未保存的修改。'; });
    form.addEventListener('submit', async event => {
      event.preventDefault(); save.disabled = true;
      const payload = { revision: detail.revision };
      if (detail.canToggle) payload.enabled = form.elements.namedItem('_enabled').checked;
      if (detail.schema && !detailDeclarations[detail.id]) {
        payload.config = {};
        for (const [name, definition] of Object.entries(detail.schema.properties)) {
          const input = form.elements.namedItem(name);
          if (definition.type === 'boolean') payload.config[name] = input.checked;
          else if (definition.writeOnly) { if (input.value.trim()) payload.config[name] = input.value.trim(); }
          else if (input.value !== '') payload.config[name] = definition.type === 'array' ? input.value.split(/\r?\n/).map(item => item.trim()).filter(Boolean)
            : ['number', 'integer'].includes(definition.type) ? Number(input.value) : input.value;
        }
      }
      try {
        const result = await settingsRequest(`/api/plugins/${encodeURIComponent(detail.id)}`, payload);
        pluginDirty = false; fillSettings(result); renderPlugin(result.plugin);
        $('plugin-detail').close(); showView('plugins');
      } catch (error) { message.textContent = error.message; message.className = 'form-error'; save.disabled = false; }
    });
  }
  body.append(form, technical);
  mountPluginDetail(detail);
}
$('close-plugin').addEventListener('click', () => $('plugin-detail').close());
$('plugin-detail').addEventListener('close', () => { detailCleanup?.(); detailCleanup = undefined; ++detailMountVersion; parkTriggerForm(); pluginDetails = undefined; pluginDirty = false; });


function mountPluginDetail(detail) {
  const content = detailDeclarations[detail.id];
  if (!content) return;
  const root = element('div', 'plugin-custom-detail'); $('plugin-detail-body').append(root);
  if (content.view) {
    const source = $(content.view); if (!source) return;
    const children = [...source.childNodes]; root.append(...children);
    detailCleanup = () => source.append(...children);
    if (content.view.endsWith('-settings')) loadSettings();
  } else if (content.entry) {
    const version = detailMountVersion;
    mountPanelContent(content, root, detail).then(cleanup => { if (version === detailMountVersion) detailCleanup = cleanup; else cleanup(); }).catch(() => root.append(element('p', 'form-error', '配置加载失败')));
  }
}

get('/api/auth/session').then(auth => { $('logout').hidden = !auth.enabled; }).catch(() => {});
$('logout').addEventListener('click', async () => {
  try {
    const response = await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(7000) });
    if (response.ok) location.reload(); else notice('退出未完成，请重试。');
  } catch { notice('退出未完成，请检查连接后重试。'); }
});
let reminderPage, reminderFilter = '', reminderBusy = false, reminderSnapshot = '', reminderNamesAt = 0;
const reminderNames = new Map(), reminderDetails = new Map(), cancellingReminders = new Set();
const reminderRepeat = { once: '一次性', daily: '每天', weekly: '每周' };
const reminderErrors = { qq_push_permission_denied: '没有主动发送权限', qq_push_rate_limited: 'QQ 主动发送额度或频率限制', qq_push_refused: '对方不允许主动消息', qq_not_ready: 'QQ 连接未就绪，稍后重试', process_interrupted: '发送时服务重启，请核对是否已收到', qq_send_unknown: '发送结果不明，请核对是否已收到' };
const reminderDate = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
const reminderClock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false });
function reminderDestination(task) { return reminderNames.get(task.conversationId) || `${task.scope === 'group' ? '群聊' : '私聊'} · ${task.recipient.slice(0, 8)}`; }
function reminderActive(task) { return ['scheduled', 'queued', 'sending'].includes(task.state); }
async function loadReminderDetails(task, target) {
  target.replaceChildren(element('p', 'muted', '正在读取…'));
  try {
    const key = JSON.stringify(task); let cached = reminderDetails.get(task.id);
    if (!cached || cached.key !== key) { cached = { key, data: await get(`/api/reminders/${encodeURIComponent(task.id)}`) }; reminderDetails.set(task.id, cached); }
    if (!target.isConnected) return;
    const data = cached.data; target.replaceChildren();
    const request = element('div', 'reminder-request'); request.append(element('h3', '', '创建原文'));
    if (data.source) {
      request.append(element('small', 'muted', `${data.source.name} · ${time(data.source.time, true)}`), element('p', '', data.source.text));
      if (task.conversationId) { const chat = element('button', 'link', '对应聊天 →'); chat.type = 'button'; chat.addEventListener('click', () => openMessageProcessing(task.conversationId, data.source.seq)); request.append(chat); }
    } else request.append(element('p', 'muted', '原始消息已不可用'));
    target.append(request);
    if (data.runs.length) {
      const history = element('div', 'reminder-executions'); history.append(element('h3', '', '最近执行'));
      for (const run of data.runs) {
        const row = element('div', 'reminder-execution'); row.append(element('time', '', time(run.time, true)), badge(run.state));
        if (run.errorCode) row.append(element('small', 'form-error', reminderErrors[run.errorCode] ?? run.errorCode)); history.append(row);
      }
      target.append(history);
    }
    const technical = element('details', 'technical-details'); technical.append(element('summary', '', '技术信息'));
    const facts = [['任务编号', task.id], ['创建时间', time(task.created, true)], ['接收位置', `${task.scope === 'group' ? '群聊' : '私聊'} ${task.recipient}`], ['创建者 ID', task.owner]];
    if (data.source) facts.push(['来源消息', `#${data.source.seq}`]);
    for (const [label, value] of facts) technical.append(element('p', 'mono', `${label}：${value}`));
    for (const run of data.runs) if (run.receipt) technical.append(element('p', 'mono', `${time(run.time, true)} 回执：${run.receipt}`));
    target.append(technical);
  } catch {
    if (!target.isConnected) return;
    const retry = element('button', 'link', '详情读取失败，重试'); retry.type = 'button'; retry.addEventListener('click', () => loadReminderDetails(task, target)); target.replaceChildren(retry);
  }
}
function renderReminders() {
  if (!reminderPage) return;
  const query = $('reminder-search').value.trim().toLowerCase();
  const items = reminderPage.items.filter(task => (!reminderFilter || (reminderFilter === 'active' ? reminderActive(task) : reminderFilter === 'error' ? ['failed', 'unknown'].includes(task.state) || reminderActive(task) && task.errorCode : task.state === reminderFilter))
    && (!query || `${task.text} ${task.ownerName} ${reminderDestination(task)} ${task.recipient}`.toLowerCase().includes(query)));
  items.sort((a, b) => Number(reminderActive(b)) - Number(reminderActive(a)) || (reminderActive(a) ? Date.parse(a.nextAt) - Date.parse(b.nextAt) : (b.lastRun?.time ?? b.created) - (a.lastRun?.time ?? a.created)));
  const open = new Set([...$('reminder-rows').querySelectorAll('details.reminder-detail[open]')].map(node => node.dataset.reminder));
  $('reminder-rows').replaceChildren(...items.map(task => {
    const card = element('article', `panel reminder-card${reminderActive(task) ? ' reminder-upcoming' : ''}`), stamp = element('div', 'reminder-stamp'), body = element('div', 'reminder-body'), heading = element('div', 'reminder-heading');
    const date = new Date(task.nextAt); stamp.append(element('small', '', reminderActive(task) ? '下次执行' : '计划时间'), element('strong', '', reminderClock.format(date)), element('time', '', reminderDate.format(date)), element('span', '', reminderRepeat[task.repeat] ?? task.repeat));
    heading.append(element('h2', '', task.text), badge(task.state));
    const origin = element('div', 'reminder-origin'); origin.append(element('span', '', `创建者 · ${task.ownerName}`), element('span', '', reminderDestination(task))); origin.title = task.recipient;
    body.append(heading, origin);
    if (task.lastRun) body.append(element('p', 'reminder-last-run', `最近执行 ${time(task.lastRun.time, true)} · ${words[task.lastRun.state] ?? task.lastRun.state}`));
    if (task.errorCode) body.append(element('p', 'reminder-error', reminderErrors[task.errorCode] ?? task.errorCode));
    const actions = element('div', 'reminder-actions');
    if (['scheduled', 'queued', 'sending', 'failed', 'unknown'].includes(task.state)) {
      const cancel = element('button', 'link', '取消提醒'); cancel.type = 'button'; cancel.disabled = cancellingReminders.has(task.id);
      cancel.addEventListener('click', async () => {
        cancellingReminders.add(task.id); cancel.disabled = true;
        try {
          if (!settings) fillSettings(await settingsRequest('/api/settings'));
          const result = await settingsRequest('/api/reminders/cancel', { id: task.id });
          if (result.inFlight) alert(result.note); await refreshReminders();
        } catch (error) { $('reminder-summary').textContent = error.message; }
        finally { cancellingReminders.delete(task.id); if (cancel.isConnected) cancel.disabled = false; }
      }); actions.append(cancel);
    }
    const details = element('details', 'reminder-detail'), detailBody = element('div', 'reminder-detail-body'); details.dataset.reminder = task.id;
    details.append(element('summary', '', '详情'), detailBody);
    let loaded = false;
    details.addEventListener('toggle', () => { if (details.open && !loaded) { loaded = true; loadReminderDetails(task, detailBody); } });
    if (open.has(task.id)) details.open = true;
    body.append(actions, details); card.append(stamp, body); return card;
  }));
  $('reminder-empty').hidden = items.length > 0; $('reminder-empty').textContent = reminderPage.items.length ? '暂无匹配提醒' : '暂无提醒';
  $('reminder-summary').textContent = reminderPage.total > reminderPage.items.length ? `显示 ${reminderPage.items.length} / ${reminderPage.total} 条` : '';
}
async function refreshReminders() {
  if (reminderBusy) return; reminderBusy = true;
  try {
    const tasks = get('/api/reminders');
    const names = Date.now() - reminderNamesAt > 60000 ? get('/api/conversations').then(data => { for (const item of data.items) reminderNames.set(item.id, item.alias || item.name); }).catch(() => {}).finally(() => { reminderNamesAt = Date.now(); }) : Promise.resolve();
    const [data] = await Promise.all([tasks, names]); reminderPage = data;
    $('reminder-active').textContent = data.active; $('reminder-total').textContent = data.total;
    const snapshot = JSON.stringify([data, [...reminderNames]]);
    if (snapshot !== reminderSnapshot) { reminderSnapshot = snapshot; renderReminders(); } else if ($('reminder-summary').textContent === '提醒读取失败，显示上次数据') $('reminder-summary').textContent = '';
  } catch { $('reminder-summary').textContent = '提醒读取失败，显示上次数据'; }
  finally { reminderBusy = false; }
}
for (const button of document.querySelectorAll('[data-reminder-filter]')) button.addEventListener('click', () => {
  reminderFilter = button.dataset.reminderFilter;
  for (const other of document.querySelectorAll('[data-reminder-filter]')) other.setAttribute('aria-pressed', String(other === button)); renderReminders();
});
$('reminder-search').addEventListener('input', renderReminders);
$('refresh-reminders').addEventListener('click', () => { reminderNamesAt = 0; refreshReminders(); });

loadPanel().then(() => { const route = decodeURIComponent(location.hash.slice(1)); if (route) showView(route, true); });
addEventListener('popstate', () => showView(decodeURIComponent(location.hash.slice(1)) || 'overview', true));
poll();
loadSettings();
const timer = setInterval(poll, 2000);
window.addEventListener('pagehide', () => clearInterval(timer));

let memoryBefore, memoryNext, editingMemory;
async function refreshMemory() {
  try {
    const params = new URLSearchParams({ q: $('memory-search').value.trim(), kind: $('memory-kind').value });
    if (memoryBefore) params.set('before', memoryBefore);
    const data = await get(`/api/memory?${params}`), state = data.status;
    memoryNext = data.next; $('memory-older').disabled = !data.next;
    const vector = state.vectorState === 'ready' ? '混合检索可用' : state.vectorState === 'missing_key' ? '未配置百炼密钥 · 当前仅关键词检索' : '当前使用关键词检索';
    $('memory-status').textContent = `${state.enabled ? '已启用' : '已停用'} · ${state.total} 条记忆 · ${state.indexed} 已索引 · ${state.segments} 段摘要${state.summary?.working ? ' · 正在整理摘要' : ''}${state.summary?.error ? ` · 摘要出错 ${state.summary.error}` : ''}${state.vectorState === 'ready' ? '' : ` · ${vector}`}${state.rerankState === 'error' ? ' · 重排序暂不可用，只召回强匹配' : ''}${state.processing ? ' · 正在整理聊天' : ''}`;
    statusError('memory-status', [state.extractionError, state.vectorState === 'error' ? state.vectorError : null, state.rerankState === 'error' ? state.rerankError : null]);
    $('memory-list').replaceChildren(...data.items.map(item => {
      const card = element('button', 'memory-card'); card.type = 'button';
      card.append(element('span', 'badge neutral', item.kind === 'profile' ? '人物资料' : '经历与计划'), element('p', '', item.content), element('small', 'muted', `${item.pinned ? '已置顶 · ' : ''}重要度 ${item.importance} · ${time(item.updated, true)} · ${item.sources.length} 条来源`));
      card.addEventListener('click', () => openMemory(item.id)); return card;
    }));
    if (!data.items.length) $('memory-list').append(element('p', 'empty', '暂无匹配记忆'));
  } catch { $('memory-status').textContent = '暂时无法读取记忆，请稍后重试。'; }
}
async function openMemory(id) {
  if (!settings) await loadSettings();
  editingMemory = id ? await get(`/api/memory/${encodeURIComponent(id)}`) : undefined;
  const form = $('memory-form'), item = editingMemory;
  for (const [key, value] of Object.entries({ content: item?.content ?? '', kind: item?.kind ?? 'profile', importance: item?.importance ?? 3, people: item?.people?.join('\n') ?? '', validUntil: item?.validUntil ? new Date(Date.parse(item.validUntil) + 8 * 3600000).toISOString().slice(0, 16) : '' })) form.elements.namedItem(key).value = value;
  form.elements.namedItem('pinned').checked = !!item?.pinned;
  $('memory-forget').hidden = !item;
  $('memory-form-message').textContent = '';
  $('memory-sources').replaceChildren(...(item?.sources ?? []).map(source => detailSection(`原文 ${source.seq} · ${time(source.time, true)} · ${source.name} · ${source.group ? `群 ${source.group}` : '私聊'}`, source.text)));
  renderMemoryHistory(item?.history);
  if (!$('memory-detail').open) $('memory-detail').showModal();
}
function renderMemoryHistory(history, append = false) {
  const box = $('memory-history');
  if (!append) {
    box.replaceChildren();
    if (!history) return;
    box.append(element('h3', '', '变化历史'));
  }
  box.querySelector('[data-history-more]')?.remove();
  for (const entry of history.items) {
    const label = ({ baseline: '升级时保留', add: '新记忆', update: '补充信息', supersede: '状态变化', correct: '手动编辑' })[entry.change] ?? entry.change;
    const section = detailSection(`v${entry.version} · ${label} · ${time(entry.updated, true)} · ${entry.current ? '当前版本' : entry.usable ? '历史版本' : '已纠正作废，不用于回复'}`, entry.content);
    section.append(element('p', 'module', (entry.origins ?? []).join('\n') || '没有原文来源')); box.append(section);
  }
  if (history.nextBeforeVersion) {
    const button = element('button', 'secondary', '查看更早版本'); button.type = 'button'; button.dataset.historyMore = 'true';
    const id = editingMemory.id;
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        const page = await get(`/api/memory/${encodeURIComponent(id)}?beforeVersion=${history.nextBeforeVersion}`);
        if (editingMemory?.id === id) renderMemoryHistory(page.history, true);
      } catch { button.textContent = '读取失败，点击重试'; button.disabled = false; }
    }); box.append(button);
  }
}
$('memory-config').addEventListener('click', () => openPlugin('xiaolang-memory'));
$('memory-refresh').addEventListener('click', () => { memoryBefore = undefined; refreshMemory(); });
$('memory-kind').addEventListener('change', () => { memoryBefore = undefined; refreshMemory(); });
$('memory-search').addEventListener('keydown', event => { if (event.key === 'Enter') { memoryBefore = undefined; refreshMemory(); } });
$('memory-latest').addEventListener('click', () => { memoryBefore = undefined; refreshMemory(); });
$('memory-older').addEventListener('click', () => { memoryBefore = memoryNext; refreshMemory(); });
$('memory-add').addEventListener('click', () => { openMemory().catch(() => notice('暂时无法打开记忆编辑。')); });
$('close-memory').addEventListener('click', () => $('memory-detail').close());
for (const action of ['process', 'test', 'reindex']) $('memory-' + action).addEventListener('click', async event => {
  event.target.disabled = true;
  try { if (!settings) await loadSettings(); const result = await settingsRequest('/api/memory/action', { action }); await refreshMemory(); $('memory-status').textContent += result.dimensions ? ` · 连接测试成功（${result.dimensions} 维）` : ' · 后台任务已提交'; }
  catch (error) { $('memory-status').textContent = error.message; }
  finally { event.target.disabled = false; }
});
$('memory-form').addEventListener('submit', async event => {
  event.preventDefault(); const form = event.target, fields = new FormData(form);
  const value = { content: fields.get('content'), kind: fields.get('kind'), people: String(fields.get('people')).split('\n').map(p => p.trim()).filter(Boolean), importance: Number(fields.get('importance')), sources: editingMemory?.sources?.map(p => p.seq) ?? [], pinned: form.elements.namedItem('pinned').checked, validUntil: fields.get('validUntil') ? new Date(String(fields.get('validUntil'))).toISOString() : null };
  if (editingMemory) { value.id = editingMemory.id; value.version = editingMemory.version; }
  const button = form.querySelector('[type=submit]'); button.disabled = true;
  try { await settingsRequest('/api/memory/mutate', { action: editingMemory ? 'update' : 'remember', value }); $('memory-detail').close(); await refreshMemory(); }
  catch (error) { $('memory-form-message').textContent = error.message; }
  finally { button.disabled = false; }
});
$('memory-forget').addEventListener('click', async () => {
  if (!editingMemory) return;
  if (!confirm('彻底删除这条记忆及全部版本、向量和召回记录？无法恢复。原始聊天记录仍保留。')) return;
  try { await eraseStoredData({ kind: 'memory', id: editingMemory.id, version: editingMemory.version }); $('memory-detail').close(); await refreshMemory(); }
  catch (error) { $('memory-form-message').textContent = error.message; }
});

let toolsPage, toolsSnapshot = '', toolsBusy = false, toolTab = 'catalog';
let toolActivityBusy = false, toolActivityBefore, toolActivityHistory = false, toolActivityVersion = 0, toolActivityGeneration;
let toolActivityItems = [];
function toolName(name) { return toolsPage?.items.find(tool => tool.name === name)?.title ?? name; }
function toolPlugin(id) { return toolsPage?.plugins.find(plugin => plugin.id === id); }
function toolConfigButton(plugin, title = '配置') {
  if (!plugin || !toolsPage.configurable) return null;
  const button = element('button', 'link', title); button.type = 'button';
  button.addEventListener('click', () => openPlugin(plugin.id)); return button;
}
function renderToolIntegrations() {
  const cards = toolsPage.sources.filter(source => source.status).map(source => {
    const status = source.status, rows = status.items ?? [], card = element('article', 'panel tool-integration'), head = element('div', 'panel-title');
    const config = toolConfigButton(toolPlugin(source.plugin));
    head.append(element('h2', '', source.title)); if (config) head.append(config);
    card.append(head, element('span', `badge ${tone(status.state)}`, status.label));
    if (rows.length) {
      const details = element('details', 'tool-integration-detail'); details.append(element('summary', '', '详情'));
      for (const row of rows) {
        const item = element('div', 'tool-connection'); item.append(element('strong', '', row.name));
        if (row.state) item.append(badge(row.state)); if (row.detail) item.append(element('p', 'muted', row.detail));
        if (row.errorCode) item.append(element('code', 'mono', row.errorCode)); details.append(item);
      }
      card.append(details);
    }
    return card;
  });
  $('tool-integrations').replaceChildren(...cards); $('tool-integrations').hidden = !cards.length;
}

function renderToolCatalog() {
  if (!toolsPage) return;
  const query = $('tool-search').value.trim().toLowerCase(), access = $('tool-access-filter').value, groups = new Map();
  for (const tool of toolsPage.items) {
    const source = toolsPage.sources.find(source => source.id === tool.source), plugin = toolPlugin(source?.plugin ?? tool.owner ?? tool.source), title = source?.title ?? plugin?.title ?? tool.source;
    if (access && tool.access !== access || query && !`${toolName(tool.name)} ${tool.name} ${tool.description} ${title} ${tool.source}`.toLowerCase().includes(query)) continue;
    if (!groups.has(tool.source)) groups.set(tool.source, { plugin, title, tools: [] }); groups.get(tool.source).tools.push(tool);
  }
  const open = new Set([...$('tool-groups').querySelectorAll('details[open]')].map(node => node.dataset.tool));
  $('tool-groups').replaceChildren(...[...groups.entries()].map(([source, group]) => {
    const card = element('article', 'panel tool-group'), head = element('div', 'panel-title'), heading = element('div', 'tool-group-title');
    heading.append(element('h2', '', group.title), element('span', 'count', group.tools.length)); head.append(heading);
    const config = toolConfigButton(group.plugin, '插件 →'); if (config) head.append(config);
    card.append(head);
    for (const tool of group.tools) {
      const item = element('details', 'tool-item'), summary = element('summary'), text = element('div', 'tool-item-name'); item.dataset.tool = tool.name; item.open = open.has(tool.name);
      text.append(element('strong', '', toolName(tool.name)), element('small', 'muted', tool.summary ?? (tool.description.split(/[。\n]/)[0].slice(0, 58) || tool.name)));
      summary.append(text, element('span', `badge ${tool.access === 'admin' ? 'waiting' : 'neutral'}`, tool.access === 'admin' ? '仅管理员' : '所有用户'), element('span', 'tool-chevron', '＋'));
      item.append(summary, element('code', 'mono', tool.name), element('p', 'tool-description', tool.description), element('small', 'muted', `${source} · ${tool.effect === 'read' ? '只读' : '有写入或外部操作'}`)); card.append(item);
    }
    return card;
  }));
  $('tool-empty').hidden = groups.size > 0; $('tool-empty').textContent = !toolsPage.available ? '工具服务未启用' : toolsPage.items.length ? '暂无匹配工具' : '暂无已注册工具';
}
async function refreshTools() {
  if (toolsBusy) return; toolsBusy = true;
  try {
    const data = await get('/api/tools'), snapshot = JSON.stringify(data); toolsPage = data;
    $('tool-count').textContent = data.items.length; $('tool-note').textContent = data.sourceError ? '来源状态暂不可用' : '';
    const registry = data.plugins.find(plugin => plugin.provides.includes('tools')); $('tool-access').hidden = !data.configurable || !registry; $('tool-access').dataset.plugin = registry?.id ?? '';
    if (snapshot !== toolsSnapshot) { toolsSnapshot = snapshot; renderToolIntegrations(); renderToolCatalog(); }
    if (toolTab === 'activity' && !toolActivityHistory) await refreshToolActivity();
  } catch { $('tool-note').textContent = '工具状态读取失败，显示上次数据'; }
  finally { toolsBusy = false; }
}
function renderToolActivity() {
  $('tool-activity-count').textContent = toolActivityItems.length;
  $('tool-activity-list').replaceChildren(...toolActivityItems.map(({ entry, seq }) => {
    const item = element('article', 'tool-run'), state = ({ tool_completed: 'succeeded', tool_failed: 'failed', tool_unknown: 'unknown' })[entry.code], head = element('div', 'tool-run-heading');
    head.append(element('strong', '', toolName(entry.tool ?? '未知工具')), badge(state));
    const meta = element('div', 'tool-run-meta'); meta.append(element('time', '', time(entry.time, true)), element('code', 'mono', entry.tool ?? ''));
    if (entry.durationMs !== undefined) meta.append(element('span', '', `${(entry.durationMs / 1000).toLocaleString('zh-CN', { maximumFractionDigits: 2 })} s`));
    item.append(head, meta); if (entry.errorCode) item.append(element('p', 'tool-run-error', entry.errorCode));
    if (entry.turn) { const button = element('button', 'link', '对应聊天 →'); button.type = 'button'; button.addEventListener('click', () => openDetail(entry.turn)); item.append(button); }
    item.dataset.seq = seq; return item;
  }));
  if (!toolActivityItems.length) $('tool-activity-list').append(element('p', 'empty', '暂无执行记录'));
  $('tool-activity-more').hidden = !toolActivityBefore; $('tool-activity-latest').hidden = !toolActivityHistory;
}
async function refreshToolActivity(more = false) {
  if (toolActivityBusy) return;
  toolActivityBusy = true; const version = toolActivityVersion;
  try {
    const query = new URLSearchParams({ state: $('tool-activity-state').value }); if (more && toolActivityBefore) query.set('before', toolActivityBefore);
    const page = await get(`/api/tools/activity?${query}`); if (version !== toolActivityVersion) return;
    if (more && toolActivityGeneration && page.generation !== toolActivityGeneration) { resetToolActivity(); return; }
    toolActivityGeneration = page.generation;
    const merged = new Map((more ? toolActivityItems : []).map(item => [item.seq, item])); for (const item of page.items) merged.set(item.seq, item);
    toolActivityItems = [...merged.values()].sort((a, b) => b.seq - a.seq); toolActivityBefore = page.next; if (more) toolActivityHistory = true;
    $('tool-activity-note').textContent = !page.available ? '日志服务未启用' : page.degraded ? '部分日志未能保存' : !page.persistent ? '临时记录' : '';
    const snapshot = JSON.stringify([toolActivityItems, toolActivityBefore, toolActivityHistory]);
    if ($('tool-activity-list').dataset.snapshot !== snapshot) { renderToolActivity(); $('tool-activity-list').dataset.snapshot = snapshot; }
  } catch { if (version === toolActivityVersion) $('tool-activity-note').textContent = '执行记录读取失败，请刷新重试'; }
  finally { toolActivityBusy = false; if (version !== toolActivityVersion) void refreshToolActivity(); }
}
function resetToolActivity() { toolActivityVersion++; toolActivityBefore = undefined; toolActivityHistory = false; toolActivityItems = []; delete $('tool-activity-list').dataset.snapshot; void refreshToolActivity(); }
for (const button of document.querySelectorAll('[data-tool-tab]')) button.addEventListener('click', () => {
  toolTab = button.dataset.toolTab;
  for (const other of document.querySelectorAll('[data-tool-tab]')) other.setAttribute('aria-pressed', String(other === button));
  $('tool-catalog-view').hidden = toolTab !== 'catalog'; $('tool-activity-view').hidden = toolTab !== 'activity';
  if (toolTab === 'activity') resetToolActivity();
});
$('tool-search').addEventListener('input', renderToolCatalog); $('tool-access-filter').addEventListener('change', renderToolCatalog);
$('tool-access').addEventListener('click', () => openPlugin($('tool-access').dataset.plugin));
$('tool-refresh').addEventListener('click', () => { if (toolTab === 'activity') resetToolActivity(); else refreshTools(); });
$('tool-activity-state').addEventListener('change', resetToolActivity); $('tool-activity-latest').addEventListener('click', resetToolActivity);
$('tool-activity-more').addEventListener('click', () => refreshToolActivity(true));

let personaPromptData, personaPromptDirty = false, personaPromptBusy = false;
const personaPromptForm = $('persona-prompt-form');
function personaOwner() { return registeredPages.find(page => page.view === 'persona')?.plugin; }
function syncPersonaPrompt() {
  personaPromptDirty = !!personaPromptData && ['anchor', 'replyStyle'].some(name => personaPromptForm.elements.namedItem(name).value !== personaPromptData.config[name]);
  $('persona-prompt-save').disabled = personaPromptBusy || !personaPromptData || !personaPromptDirty;
  $('persona-prompt-reset').hidden = !personaPromptDirty; $('persona-prompt-reset').disabled = personaPromptBusy;
}
function fillPersonaPrompt(detail) {
  personaPromptData = detail;
  for (const name of ['anchor', 'replyStyle']) {
    const input = personaPromptForm.elements.namedItem(name), schema = detail.schema.properties[name];
    input.value = detail.config[name]; input.minLength = schema.minLength ?? 1; input.maxLength = schema.maxLength ?? 8000;
  }
  $('persona-prompt-fields').disabled = false; syncPersonaPrompt();
}
async function loadPersonaPrompt() {
  if (personaPromptDirty || personaPromptBusy) return;
  personaPromptBusy = true; syncPersonaPrompt();
  try {
    const owner = personaOwner(); if (!owner) throw new Error('人设插件未注册');
    const detail = await settingsRequest(`/api/plugins/${encodeURIComponent(owner)}`);
    if (personaPromptDirty) return;
    if (['anchor', 'replyStyle'].some(name => detail.schema?.properties?.[name]?.type !== 'string' || typeof detail.config?.[name] !== 'string')) throw new Error('插件暂未提供主人格配置');
    fillPersonaPrompt(detail); $('persona-prompt-message').textContent = '';
  } catch (error) {
    const retry = element('button', 'link', '重试'); retry.type = 'button'; retry.addEventListener('click', loadPersonaPrompt);
    $('persona-prompt-message').replaceChildren(document.createTextNode(`${error.message} `), retry);
  } finally { personaPromptBusy = false; syncPersonaPrompt(); }
}
personaPromptForm.addEventListener('input', () => { syncPersonaPrompt(); $('persona-prompt-message').textContent = personaPromptDirty ? '有未保存的修改' : ''; });
personaPromptForm.addEventListener('invalid', event => { const details = event.target.closest('details'); if (details) details.open = true; }, true);
$('persona-prompt-reset').addEventListener('click', () => { if (personaPromptData) fillPersonaPrompt(personaPromptData); $('persona-prompt-message').textContent = ''; loadPersonaPrompt(); });
personaPromptForm.addEventListener('submit', async event => {
  event.preventDefault(); if (!personaPromptData || personaPromptBusy || !personaPromptDirty) return;
  personaPromptBusy = true; syncPersonaPrompt(); $('persona-prompt-fields').disabled = true;
  try {
    if (!settings) fillSettings(await settingsRequest('/api/settings'));
    const owner = personaOwner(); if (!owner || owner !== personaPromptData.id) throw new Error('人设插件已变更，请重新打开页面');
    const current = await settingsRequest(`/api/plugins/${encodeURIComponent(owner)}`);
    if (['anchor', 'replyStyle'].some(name => current.config[name] !== personaPromptData.config[name])) throw new Error('主人格已被其他页面修改；草稿已保留，请重新读取后再保存');
    const config = { ...current.config, anchor: personaPromptForm.elements.namedItem('anchor').value, replyStyle: personaPromptForm.elements.namedItem('replyStyle').value };
    const result = await settingsRequest(`/api/plugins/${encodeURIComponent(owner)}`, { revision: current.revision, config });
    fillSettings(result); fillPersonaPrompt(result.plugin);
    $('persona-prompt-message').textContent = result.pendingRestart ? '已保存，待应用' : '没有变更';
  } catch (error) { $('persona-prompt-message').textContent = error.message; }
  finally { personaPromptBusy = false; $('persona-prompt-fields').disabled = false; syncPersonaPrompt(); }
});

let supplementData, supplementDirty = false, supplementBusy = false, supplementLoading = false;
const supplementForm = $('persona-supplement-form');
function syncSupplement() {
  supplementDirty = !!supplementData && (supplementForm.elements.text.value !== supplementData.text || supplementForm.elements.enabled.checked !== supplementData.enabled);
  $('persona-supplement-save').disabled = supplementBusy || !supplementData || !supplementDirty;
  $('persona-supplement-reset').hidden = !supplementDirty;
  $('persona-supplement-reset').disabled = supplementBusy;
}
function fillSupplement(document) {
  supplementData = document; supplementForm.elements.text.value = document.text; supplementForm.elements.enabled.checked = document.enabled;
  $('persona-supplement-fields').disabled = false; syncSupplement();
}
async function refreshPersona() {
  if (supplementLoading) return; supplementLoading = true;
  try {
    const data = await get('/api/persona'), state = data.status;
    $('persona-status').textContent = `${state.enabled ? '学习已开启' : '学习已关闭'} · 今日 ${state.dailyCalls}/${state.maxDailyCalls} 次${state.processing ? ' · 正在学习' : ''}${state.chars ? ` · 版本 ${state.version}` : ''}${state.chars && !state.available ? ' · 当前补充未启用或来源不可用' : ''}`;
    statusError('persona-status', [state.error]);
    if (!supplementDirty && !supplementBusy) fillSupplement(data.document);
  } catch { $('persona-status').textContent = '暂时无法读取学习补充。'; }
  finally { supplementLoading = false; }
}
supplementForm.addEventListener('input', () => { syncSupplement(); $('persona-supplement-message').textContent = supplementDirty ? '有未保存的修改' : ''; });
$('persona-supplement-reset').addEventListener('click', () => { if (supplementData) fillSupplement(supplementData); $('persona-supplement-message').textContent = ''; refreshPersona(); });
supplementForm.addEventListener('submit', async event => {
  event.preventDefault(); if (!supplementData || supplementBusy || !supplementDirty) return;
  supplementBusy = true; syncSupplement(); $('persona-supplement-fields').disabled = true;
  try {
    if (!settings) await loadSettings();
    const result = await settingsRequest('/api/persona/mutate', { action: 'update', version: supplementData.version, text: supplementForm.elements.text.value, enabled: supplementForm.elements.enabled.checked });
    fillSupplement(result); $('persona-supplement-message').textContent = '已保存';
  } catch (error) { $('persona-supplement-message').textContent = error.message; }
  finally { supplementBusy = false; $('persona-supplement-fields').disabled = false; syncSupplement(); }
});
$('persona-config').addEventListener('click', () => { const owner = personaOwner(); if (owner) openPlugin(owner); });
$('persona-refresh').addEventListener('click', () => { refreshPersona(); loadPersonaPrompt(); if ($('persona-version-details').open) loadSupplementVersions(); });
$('persona-learn').addEventListener('click', async event => {
  event.target.disabled = true;
  try { if (!settings) await loadSettings(); await settingsRequest('/api/persona/learn', {}); $('persona-supplement-message').textContent = '已提交学习'; refreshPersona(); }
  catch (error) { $('persona-supplement-message').textContent = error.message; }
  finally { event.target.disabled = false; }
});
async function loadSupplementVersions() {
  try {
    const data = await get('/api/persona/supplement'); $('persona-versions').replaceChildren();
    if (!supplementDirty) $('persona-supplement-message').textContent = '';
    for (const version of data.versions) {
      const box = element('div', 'detail-section');
      box.append(element('p', 'muted', `版本 ${version.version}${version.updated ? ` · ${time(version.updated, true)}` : ''}`), element('p', 'persona-version-text', version.text || '空白补充'));
      if (version.version !== data.version) {
        const button = element('button', 'link', '恢复此版本'); button.type = 'button';
        button.addEventListener('click', async () => {
          if (supplementDirty) { $('persona-supplement-message').textContent = '请先保存或还原当前草稿'; return; }
          button.disabled = true; supplementBusy = true; $('persona-supplement-fields').disabled = true; syncSupplement();
          try {
            if (!settings) await loadSettings();
            const result = await settingsRequest('/api/persona/mutate', { action: 'rollback', version: data.version, targetVersion: version.version });
            fillSupplement(result); $('persona-supplement-message').textContent = '已恢复'; await refreshPersona(); await loadSupplementVersions();
          } catch (error) { $('persona-supplement-message').textContent = error.message; }
          finally { button.disabled = false; supplementBusy = false; $('persona-supplement-fields').disabled = false; syncSupplement(); }
        }); box.append(button);
      } $('persona-versions').append(box);
    }
  } catch (error) { $('persona-supplement-message').textContent = error.message; $('persona-versions').replaceChildren(element('p', 'muted', '历史版本暂时无法读取')); }
}
$('persona-version-details').addEventListener('toggle', () => { if ($('persona-version-details').open) loadSupplementVersions(); });

let conversationItems = [], currentConversation, conversationNext, conversationRows = [], messageNext;
let timelineLoading;
let chatLoading = false, conversationFilterVersion = 0, timelineVersion = 0, namingConversation;
function conversationLabel(item) { return item.alias || (item.scope === 'group' && item.name === `群聊 ${item.recipient}` ? `群聊 · ${item.recipient.slice(0, 12)}` : item.name); }
// Display known QQ inline tokens without changing the stored text or prompt.
const qqInlineToken = /<@!?([A-Za-z0-9_-]{1,128})>|<faceType=\d+,faceId="(\d+)"(?:,ext="[^"<>\r\n]{0,8192}")?>/g;
function readablePreview(text) {
  return (text ?? '').replace(qqInlineToken, (_, user, face) => face !== undefined ? '[表情]' : user === 'all' ? '@全体成员' : '@用户');
}
function appendMessageText(root, text, item) {
  let offset = 0;
  for (const match of (text ?? '').matchAll(qqInlineToken)) {
    root.append(document.createTextNode(text.slice(offset, match.index)));
    const mention = item?.segments?.find(part => part.type === 'mention' && part.userId === match[1]);
    const label = match[2] !== undefined ? '[表情]' : match[1] === 'all' ? '@全体成员' : `@${mention?.self ? '小狼' : mention?.name ?? '用户'}`;
    const token = element('span', match[2] !== undefined ? 'message-face' : 'message-mention', label);
    token.title = match[2] !== undefined ? `表情 ${match[2]}` : `用户 ID：${match[1]}`;
    root.append(token); offset = match.index + match[0].length;
  }
  root.append(document.createTextNode((text ?? '').slice(offset)));
}
function setConversationHeading(item) {
  $('conversation-title').textContent = conversationLabel(item);
  $('conversation-subtitle').textContent = `${item.scope === 'group' ? '群聊' : '私聊'} · ${item.messages} 条消息`; $('conversation-title').title = item.recipient;
  $('conversation-delete').disabled = false; $('conversation-name').disabled = false; $('message-latest').disabled = false;
  $('conversation-summary').disabled = false;
}
let summaryRequest = 0, summaryConversation;
async function openConversationSummary(item) {
  summaryConversation = item;
  const version = ++summaryRequest, root = $('conversation-summary-body');
  $('conversation-summary-title').textContent = `${conversationLabel(item)} · 摘要`;
  root.replaceChildren(element('p', 'muted', '正在读取…'));
  if (!$('conversation-summary-dialog').open) $('conversation-summary-dialog').showModal();
  try {
    const data = await get(`/api/conversations/${item.id}/summary`);
    if (version !== summaryRequest) return;
    root.replaceChildren();
    if (!data.available) { root.append(element('p', 'muted', '聊天与记忆插件未提供摘要')); return; }
    const status = [!data.enabled ? '当前未启用' : '', data.working ? '正在整理' : ''].filter(Boolean);
    if (status.length) root.append(element('p', 'muted', status.join(' · ')));
    const active = data.segments.filter(segment => segment.active);
    root.append(element('p', 'muted', [`已整理到消息 #${data.watermark}`, `其后未整理 ${data.pending} 条`, data.origin ? `从 #${data.origin} 开始整理` : '尚未开始整理'].join(' · ')));
    if (!active.length) root.append(element('p', 'empty', '尚未生成摘要分段'));
    else {
      const timeline = element('section', 'detail-section'); timeline.append(element('h3', '', '当前使用的分段（从早到晚）'));
      for (const segment of active) timeline.append(segmentDetails(segment));
      root.append(timeline);
    }
    const merged = data.segments.filter(segment => !segment.active);
    if (merged.length) {
      const history = element('details', 'message-process-records'); history.append(element('summary', '', `已合并进上层的分段 · ${merged.length}`));
      for (const segment of [...merged].reverse()) history.append(segmentDetails(segment));
      root.append(history);
    }
    if (data.retries?.length) root.append(detailSection('等待重试', data.retries.map(retry => `${retry.job} · 第 ${retry.attempts} 次失败 · ${retry.error} · ${time(retry.retryAt, true)} 重试`).join('\n')));
  } catch { if (version === summaryRequest) root.replaceChildren(element('p', 'muted', '摘要读取失败，请重试')); }
}
$('conversation-summary').addEventListener('click', () => { if (currentConversation) openConversationSummary(currentConversation); });
$('refresh-conversation-summary').addEventListener('click', () => { if (summaryConversation) openConversationSummary(summaryConversation); });
$('close-conversation-summary').addEventListener('click', () => $('conversation-summary-dialog').close());
$('conversation-summary-dialog').addEventListener('close', () => { summaryRequest++; summaryConversation = undefined; });
function renderConversations() {
  $('conversation-list').replaceChildren(...conversationItems.map(item => {
    const button = element('button', `conversation-item${item.id === currentConversation?.id ? ' selected' : ''}`); button.type = 'button';
    if (item.id === currentConversation?.id) button.setAttribute('aria-current', 'true');
    button.append(element('small', 'muted', `${item.scope === 'group' ? '群聊' : '私聊'} · ${item.messages} 条`), element('strong', '', conversationLabel(item)), element('span', 'conversation-preview', readablePreview(item.preview) || '（非文字消息）'));
    button.addEventListener('click', () => { selectConversation(item).catch(() => { $('conversation-message').textContent = '读取会话失败，请重试。'; }); }); return button;
  }));
  if (!conversationItems.length) $('conversation-list').append(element('p', 'empty', '暂无匹配会话'));
  $('conversation-more').hidden = !conversationNext;
}
async function refreshChats(more = false) {
  if (chatLoading) return; chatLoading = true;
  const version = conversationFilterVersion;
  try {
    const params = new URLSearchParams({ q: $('conversation-search').value.trim(), scope: $('conversation-scope').value });
    if (more && conversationNext) params.set('before', conversationNext);
    const data = await get(`/api/conversations?${params}`);
    if (version !== conversationFilterVersion) return;
    const disjoint = !more && data.items.length === 50 && conversationItems.length && !data.items.some(item => conversationItems.some(old => old.id === item.id));
    if (disjoint) conversationItems = [];
    if (more || !conversationItems.length) conversationNext = data.next;
    // Keep pages already opened while refreshing the first page.
    const map = new Map(conversationItems.map(item => [item.id, item])); for (const item of data.items) map.set(item.id, item);
    conversationItems = [...map.values()].sort((a, b) => b.lastSeq - a.lastSeq); renderConversations();
    if (!currentConversation && data.items.length) await selectConversation(data.items[0]);
    else if (currentConversation && !more) await loadTimeline(false);
    $('conversation-message').textContent = '';
  } catch { $('conversation-message').textContent = '暂时无法读取聊天记录，请检查连接后重试。'; }
  finally { chatLoading = false; }
}
async function selectConversation(item) {
  $('conversation-summary-dialog').close();
  chatAnchored = false; timelineSnapshot = undefined; $('message-new').hidden = true;
  currentConversation = item; conversationRows = []; messageNext = undefined; timelineVersion++;
  setConversationHeading(item); renderConversations(); $('message-timeline').replaceChildren(element('p', 'empty', '正在读取…'));
  await loadTimeline(false, true);
}
let messageSelection, messageRequest = 0, timelineSnapshot, chatAnchored = false, chatScrollTop = 0;
const imageErrors = { image_url_expired: '原图链接已过期', image_download_timeout: '下载超时', image_download_network: '网络异常', image_download_failed: '原图下载失败', image_host_not_allowed: '图片来源未支持', image_format_unsupported: '图片格式未支持', image_too_large: '图片过大' };
function imageDescription(image) {
  if (image?.state === 'ready') return image.description;
  if (image?.state === 'pending') return '描述生成中';
  if (image?.state === 'disabled') return '图片理解已关闭';
  if (image?.state === 'failed') return `${imageErrors[image.errorCode] ?? image.errorCode ?? '生成失败'}${image.retryAt ? ` · 下次重试 ${time(image.retryAt, true)}` : ''}`;
  return '暂无已保存的图片描述';
}
function externalLink(label, url) {
  const node = element('a', 'message-image-link', label);
  if (typeof url === 'string' && url.startsWith('https://')) { node.href = url; node.target = '_blank'; node.rel = 'noreferrer noopener'; }
  return node;
}
function renderMessageSegments(segments, root, item, counter = { image: 0 }, depth = 0) {
  if (depth > 5) return;
  for (const part of segments ?? []) {
    if (part.type === 'text') appendMessageText(root, part.text, item);
    else if (part.type === 'mention') {
      const mention = element('span', 'message-mention', part.all ? '@全体成员' : `@${part.self ? '小狼' : part.name ?? '用户'}`);
      mention.title = `用户 ID：${part.userId}`; root.append(mention);
    }
    else if (part.type === 'image') {
      counter.image++;
      const image = item.images?.find(image => image.imageId === `img_${item.seq}_${counter.image}`);
      const block = element('span', 'message-attachment'); block.append(externalLink(part.filename || '图片 · 原图 ↗', part.url));
      const caption = element('details', 'image-description'), title = element('summary', '', '图片描述');
      caption.append(title, element('p', '', imageDescription(image))); block.append(caption); root.append(block);
    } else if (part.type === 'reply') {
      const quote = element('div', 'message-quote'), heading = element('div', 'quote-heading');
      heading.append(element('strong', '', part.name ?? part.sender ?? '引用消息'));
      if (part.seq) { const jump = element('button', 'link', '定位 ↗'); jump.type = 'button'; jump.addEventListener('click', () => locateMessage(part.seq)); heading.append(jump); }
      quote.append(heading);
      if (part.segments?.length) renderMessageSegments(part.segments, quote, item, counter, depth + 1);
      else quote.append(element('span', 'muted', '引用原文不可用'));
      root.append(quote);
    } else if (part.type === 'bundle') {
      const block = element('details', 'message-bundle'); block.append(element('summary', '', `${part.kind === 'forward' ? '聊天记录' : '组合消息'} · ${part.items.length}`));
      for (const child of part.items) { const row = element('div', 'bundle-message'); row.append(element('strong', '', child.name ?? child.sender ?? '未知作者')); renderMessageSegments(child.segments, row, item, counter, depth + 1); block.append(row); }
      root.append(block);
    } else if (part.type === 'card') {
      const card = element('div', 'message-card'); card.append(element('small', 'muted', part.source ?? part.kind), element('strong', '', part.title ?? '卡片'));
      if (part.description) card.append(element('span', '', part.description));
      if (part.url) card.append(externalLink('打开链接 ↗', part.url)); root.append(card);
    } else if (part.type === 'attachment') {
      const block = element('span', 'message-attachment'), type = { voice: '语音', video: '视频', file: '文件' }[part.kind] ?? '附件';
      block.append(externalLink([type, part.filename, part.size === undefined ? '' : `${Math.ceil(part.size / 1024)} KB`].filter(Boolean).join(' · '), part.url));
      if (part.kind === 'voice') block.append(element('span', 'voice-transcript', part.transcript ? `转写 · ${part.transcript}` : '暂无语音转写'));
      root.append(block);
    } else root.append(element('span', 'muted', `[暂不支持：${part.kind}]`));
  }
}
async function locateMessage(seq) {
  if (!currentConversation) return;
  let node = document.querySelector(`#message-timeline [data-seq="${seq}"]`);
  if (!node) {
    if (timelineLoading) return;
    const id = currentConversation.id, version = ++timelineVersion, pending = { id }; timelineLoading = pending;
    try {
      const data = await get(`/api/conversations/${id}?before=${seq + 1}`);
      if (id !== currentConversation?.id || version !== timelineVersion) return;
      conversationRows = data.items; messageNext = data.next; chatAnchored = true; timelineSnapshot = undefined; renderTimeline();
      $('message-new').hidden = false; $('message-new').textContent = '回到最新 ↓';
      node = document.querySelector(`#message-timeline [data-seq="${seq}"]`);
    } catch { $('conversation-message').textContent = '无法定位原消息'; }
    finally { if (timelineLoading === pending) timelineLoading = undefined; }
  }
  if (node) { node.scrollIntoView({ block: 'center', behavior: 'smooth' }); node.classList.add('message-highlight'); setTimeout(() => node.classList.remove('message-highlight'), 1800); }
}
function decisionLabel(decision) {
  if (!decision) return '未触发回复';
  if (decision.code === 'proactive_skipped') return '已跳过';
  if (decision.code === 'proactive_judge_failed') return '判断异常';
  if (decision.code === 'proactive_observing') return '等待判断';
  if (decision.code === 'proactive_requeued') return '召唤后重新判断';
  if (decision.code === 'proactive_vetoed') return '判断模型否决';
  if (decision.code === 'proactive_judge_started') return '判断中';
  return { selected: '被选中回复', unselected: '本批未选中', silent: '无需插话', speak: '本批决定接话' }[decision.state] ?? '已判断';
}
async function openMessageProcessing(conversation, seq) {
  messageSelection = { conversation, seq };
  const version = ++messageRequest, root = $('message-processing-body');
  root.replaceChildren(element('p', 'empty', '正在读取…'));
  if (!$('message-processing').open) $('message-processing').showModal();
  try {
    const detail = await get(`/api/conversations/${conversation}/messages/${seq}`);
    if (version !== messageRequest) return;
    const message = detail.message, records = detail.logs?.items ?? [];
    const meta = element('div', 'detail-meta'); meta.append(element('strong', '', message.name), element('span', '', time(message.time, true)), badge(detail.turn?.state ?? 'no_trigger'));
    root.replaceChildren(meta);
    const direct = records.filter(item => item.entry.code === 'trigger_unmatched' || item.entry.code === 'trigger_matched' && item.entry.reason !== 'proactive').at(-1)?.entry;
    const decision = records.filter(item => ['proactive_observing', 'proactive_judge_started', 'proactive_decided', 'proactive_skipped', 'proactive_requeued', 'proactive_vetoed', 'proactive_judge_failed'].includes(item.entry.code)).at(-1)?.entry;
    const facts = element('div', 'message-facts');
    const fact = (label, value) => { facts.append(element('span', 'muted', label), element('span', '', value)); };
    fact('直接触发', detail.turn && detail.turn.reason !== 'proactive' ? reasons[detail.turn.reason] ?? detail.turn.reason : direct?.reason ? reasons[direct.reason] ?? direct.reason : '未保存直接判断记录');
    if (decision) fact('最近插话判断', [decisionLabel(decision), decision.reason, ...(decision.fields ?? []).map(field => `${field.label}：${field.value}`), decision.batchId ? `批次 ${decision.batchId.slice(0, 8)}` : ''].filter(Boolean).join(' · '));
    else if (!detail.turn) fact('处理原因', records.findLast(item => item.entry.code === 'message_ignored')?.entry.reason === 'chat_disabled' ? '聊天链路已停用' : '未保存插话判断记录');
    root.append(facts);
    if (detail.images?.length) for (const image of detail.images) root.append(detailSection(`图片描述 · ${image.imageId}`, imageDescription(image)));
    const process = element('details', 'message-process-records'); process.append(element('summary', '', `处理记录 · ${records.length}`));
    if (records.length) {
      const list = element('ol', 'message-process-list');
      for (const item of records) { const entry = item.entry, row = element('li'); row.append(element('div', 'timeline-meta', `${time(Date.parse(entry.time), true)} · ${item.display?.title ?? entry.label ?? entry.code}`));
        const fields = [entry.reason ? reasons[entry.reason] ?? entry.reason : '', entry.errorCode, ...((entry.fields ?? []).map(field => `${field.label}：${field.value}`)), entry.durationMs === undefined ? '' : `${entry.durationMs} ms`].filter(Boolean);
        if (fields.length) row.append(element('p', '', fields.join(' · '))); list.append(row); }
      process.append(list);
    } else process.append(element('p', 'muted', detail.logs ? '未保存相关处理记录，或记录已过保留期。' : '日志服务暂不可用'));
    if (detail.logs && (!detail.logs.persistent || detail.logs.degraded)) process.append(element('p', 'muted', '当前日志未完整持久化'));
    root.append(process);
    const platform = element('details', 'message-process-records'); platform.append(element('summary', '', '消息与平台信息'));
    platform.append(element('pre', 'message-metadata', JSON.stringify({ seq: message.seq, sender: message.sender, messageId: message.id, text: message.text, segments: message.segments, ...message.metadata,
      platform: detail.platform ? { connection: detail.platform.connection, present: detail.platform.present ?? '未知', push: detail.platform.push ?? '未知', receive: detail.platform.receive ?? '未知', role: detail.platform.role ?? '未知' } : '暂不可用' }, null, 2)));
    root.append(platform);
    const actions = element('div', 'form-actions message-process-actions');
    if (decision?.targetSeq && decision.targetSeq !== message.seq) {
      const locate = element('button', 'secondary', `定位回复目标 ${decision.targetSeq}`); locate.type = 'button';
      locate.addEventListener('click', () => { $('message-processing').close(); locateMessage(decision.targetSeq); }); actions.append(locate);
    }
    if (detail.turn) { const turn = element('button', 'secondary', '回复详情'); turn.type = 'button'; turn.addEventListener('click', () => { $('message-processing').close(); openDetail(detail.turn.id); }); actions.append(turn); }
    const logsButton = element('button', 'secondary', '过程日志'); logsButton.type = 'button'; logsButton.addEventListener('click', () => { $('message-processing').close(); $('log-filter').value = detail.turn?.id ?? message.key; $('log-event').value = ''; $('log-level').value = ''; resetLogs(); showView('logs'); }); actions.append(logsButton);
    const triggerPage = registeredPages.find(page => page.view === 'trigger-settings');
    if (triggerPage) { const configure = element('button', 'secondary', '触发规则'); configure.type = 'button'; configure.addEventListener('click', () => { $('message-processing').close(); showView(triggerPage.id); }); actions.append(configure); }
    root.append(actions);
  } catch { if (version === messageRequest) root.replaceChildren(element('p', 'error-box', '消息已删除或暂时无法读取。')); }
}
$('close-message-processing').addEventListener('click', () => $('message-processing').close());
$('message-processing').addEventListener('close', () => { messageSelection = undefined; messageRequest++; });
$('refresh-message-processing').addEventListener('click', () => { if (messageSelection) openMessageProcessing(messageSelection.conversation, messageSelection.seq); });

function renderTimeline() {
  const snapshot = JSON.stringify(conversationRows);
  if (timelineSnapshot === snapshot) return;
  timelineSnapshot = snapshot;
  const nodes = conversationRows.map(item => {
    const article = element('article', `timeline-item ${item.direction === 'out' ? 'outgoing' : 'incoming'}`), meta = element('div', 'timeline-meta'); article.dataset.seq = item.seq;
    meta.append(element('strong', '', item.name), element('span', '', time(item.time, true)));
    meta.title = `ID：${item.sender}`;
    if (item.kind === 'reminder') meta.append(element('span', '', '定时提醒'));
    const bubble = element('div', 'message-bubble');
    if (item.direction === 'out') bubble.textContent = item.parts?.[0] ?? item.text;
    else renderMessageSegments(item.segments, bubble, item);
    const remove = element('button', 'link message-remove', '删除'); remove.type = 'button';
    remove.addEventListener('click', async () => {
      if (!confirm(item.direction === 'in' ? '彻底删除这条消息及对应回复？关联的记忆、摘要和表达学习也会清理，无法恢复。' : '彻底删除这条回复及关联记录？无法恢复。')) return;
      remove.disabled = true;
      try { await eraseStoredData({ kind: 'message', id: currentConversation.id, seq: item.seq }); await resetChatsAfterDelete(); }
      catch (error) { $('conversation-message').textContent = error.message; remove.disabled = false; }
    }); meta.append(remove);
    article.append(meta, bubble);
    if (item.direction === 'out' && item.parts?.length > 1) for (const part of item.parts.slice(1)) article.append(element('div', 'message-bubble', part));
    if (item.direction === 'in') {
      const conversation = currentConversation.id, button = element('button', 'link timeline-detail', item.turn ? `详情 · ${words[item.turn.state] ?? item.turn.state}` : decisionLabel(item.decision));
      button.type = 'button'; button.title = '查看触发原因与处理记录'; button.addEventListener('click', () => openMessageProcessing(conversation, item.seq)); article.append(button);
    } else if (item.turn) {
      const button = element('button', 'link timeline-detail', `详情 · ${words[item.turn.state] ?? item.turn.state}`); button.type = 'button'; button.addEventListener('click', () => openDetail(item.turn.id)); article.append(button);
    }
    if (item.feedback) article.append(detailSection(`故障反馈 · ${words[item.feedback.state] ?? item.feedback.state}`, item.feedback.text));
    return article;
  });
  const expanded = new Set([...document.querySelectorAll('#message-timeline [data-seq]')].flatMap(node => [...node.querySelectorAll('details')].flatMap((detail, index) => detail.open ? [`${node.dataset.seq}:${index}`] : [])));
  $('message-timeline').replaceChildren(...nodes);
  for (const node of nodes) [...node.querySelectorAll('details')].forEach((detail, index) => { detail.open = expanded.has(`${node.dataset.seq}:${index}`); });
  if (!nodes.length) $('message-timeline').append(element('p', 'empty', '这个会话暂无消息。'));
  $('message-older').disabled = !messageNext;
  $('message-page-note').textContent = `已显示 ${conversationRows.length} 条`;
}
async function loadTimeline(older = false, initial = false) {
  if (!currentConversation || (!initial && timelineLoading?.id === currentConversation.id) || chatAnchored && !older && !initial) return;
  const pending = { id: currentConversation.id }; timelineLoading = pending;
  if (older) { $('message-older').disabled = true; $('message-older').textContent = '正在加载…'; }
  try {
  const id = currentConversation.id, version = ++timelineVersion, box = $('message-timeline');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 90, top = box.scrollTop, height = box.scrollHeight;
  const data = await get(`/api/conversations/${id}${older && messageNext ? `?before=${messageNext}` : ''}`);
  if (id !== currentConversation?.id || version !== timelineVersion) return;
  currentConversation = data.conversation; setConversationHeading(currentConversation);
  const existing = new Map(conversationRows.map(item => [item.seq, item]));
  // A burst larger than a page must not leave a hidden gap between old and new records.
  const disjoint = !older && data.items.length === 50 && conversationRows.length && !data.items.some(item => existing.has(item.seq));
  if (disjoint && !nearBottom && !initial) { $('message-new').hidden = false; $('message-new').textContent = '有新消息 ↓'; return; }
  if (disjoint) existing.clear();
  const previousLast = conversationRows.at(-1)?.seq ?? 0;
  const unseen = data.items.filter(item => item.seq > previousLast).length;
  for (const item of data.items) existing.set(item.seq, item);
  conversationRows = [...existing.values()].sort((a, b) => a.seq - b.seq);
  if (older || initial || disjoint) messageNext = data.next;
  renderTimeline();
  if (!initial && !older && !nearBottom && unseen) { $('message-new').hidden = false; $('message-new').textContent = '有新消息 ↓'; }
  if (older) box.scrollTop = top + box.scrollHeight - height;
  else box.scrollTop = initial || (nearBottom && $('message-follow').checked) ? box.scrollHeight : top;
  } finally { if (timelineLoading === pending) { timelineLoading = undefined; $('message-older').disabled = !messageNext; $('message-older').textContent = '查看更早消息'; chatScrollTop = $('message-timeline').scrollTop; } }
}
function filterConversations() {
  $('conversation-summary-dialog').close(); $('conversation-summary').disabled = true;
  timelineSnapshot = undefined; chatAnchored = false; $('message-new').hidden = true;
  conversationFilterVersion++; timelineVersion++; conversationItems = []; currentConversation = undefined; conversationNext = undefined; conversationRows = []; messageNext = undefined;
  $('conversation-title').textContent = '选择一个会话'; $('conversation-subtitle').textContent = ''; $('conversation-delete').disabled = true; $('conversation-name').disabled = true; $('message-latest').disabled = true;
  $('message-older').disabled = true; $('message-timeline').replaceChildren(element('p', 'empty', '选择群聊或私聊，查看完整聊天记录。'));
  renderConversations(); refreshChats();
}
let conversationSearchTimer;
$('conversation-search').addEventListener('input', () => { clearTimeout(conversationSearchTimer); conversationSearchTimer = setTimeout(filterConversations, 250); });
$('conversation-scope').addEventListener('change', filterConversations);
$('conversation-more').addEventListener('click', () => refreshChats(true));
$('conversation-refresh').addEventListener('click', () => refreshChats());
$('message-timeline').addEventListener('scroll', () => {
  const box = $('message-timeline'), upward = box.scrollTop < chatScrollTop; chatScrollTop = box.scrollTop;
  if (box.scrollHeight - box.scrollTop - box.clientHeight < 90 && !chatAnchored) $('message-new').hidden = true;
  if (upward && box.scrollTop < 100 && messageNext && !timelineLoading) loadTimeline(true).catch(() => { $('conversation-message').textContent = '无法读取更早消息，请重试。'; });
}, { passive: true });
$('message-new').addEventListener('click', () => { if (currentConversation) selectConversation(currentConversation).catch(() => { $('conversation-message').textContent = '读取会话失败'; }); });
$('message-older').addEventListener('click', () => { if (messageNext) loadTimeline(true).catch(() => { $('conversation-message').textContent = '无法读取更早消息，请重试。'; }); });
$('message-latest').addEventListener('click', () => { if (currentConversation) selectConversation(currentConversation).catch(() => { $('conversation-message').textContent = '读取会话失败，请重试。'; }); });
$('conversation-name').addEventListener('click', () => {
  namingConversation = structuredClone(currentConversation); $('conversation-name-form').elements.alias.value = namingConversation.alias;
  $('conversation-name-message').textContent = ''; $('conversation-name-dialog').showModal();
});
$('close-conversation-name').addEventListener('click', () => $('conversation-name-dialog').close());
$('conversation-name-form').addEventListener('submit', async event => {
  event.preventDefault(); const form = event.currentTarget, button = form.querySelector('button[type="submit"]'); button.disabled = true;
  try {
    if (!settings) await loadSettings();
    const updated = await settingsRequest(`/api/conversations/${namingConversation.id}/name`, { alias: form.elements.alias.value, version: namingConversation.version });
    const existing = conversationItems.findIndex(item => item.id === updated.id); if (existing >= 0) conversationItems[existing] = updated;
    if (currentConversation?.id === updated.id) { currentConversation = updated; setConversationHeading(updated); }
    renderConversations(); $('conversation-name-dialog').close();
  } catch (error) { $('conversation-name-message').textContent = error.message; }
  finally { button.disabled = false; }
});

async function eraseStoredData(input) {
  if (!settings) await loadSettings();
  const result = await settingsRequest('/api/data/delete', input);
  logVersion++; logs = []; cursor = 0; logBefore = null; logHistory = false; selected = undefined; renderLogs(); $('detail').close();
  return result;
}
async function resetChatsAfterDelete() {
  $('conversation-summary-dialog').close(); $('conversation-summary').disabled = true;
  conversationFilterVersion++; timelineVersion++; conversationItems = []; conversationRows = []; conversationNext = undefined; messageNext = undefined; currentConversation = undefined;
  $('conversation-title').textContent = '选择一个会话'; $('conversation-subtitle').textContent = '';
  $('conversation-name').disabled = true; $('conversation-delete').disabled = true;
  $('message-timeline').replaceChildren(); renderConversations();
  // An already-running poll must finish before reloading the erased timeline.
  while (chatLoading || timelineLoading) await new Promise(resolve => setTimeout(resolve, 30));
  await refreshChats();
}
$('conversation-delete').addEventListener('click', async event => {
  if (!currentConversation || !confirm('彻底删除这个会话的全部聊天记录和回复？关联的记忆、摘要、表达学习及来源提醒也会清理，无法恢复。')) return;
  event.target.disabled = true;
  try { await eraseStoredData({ kind: 'conversation', id: currentConversation.id }); await resetChatsAfterDelete(); }
  catch (error) { $('conversation-message').textContent = error.message; event.target.disabled = false; }
});


let usageUpdated = 0, usageNext, usageBusy = false, usageKey = '';
let usagePage, usageTrend = 'cost', usageDistribution = 'purpose', usageBalanceBusy = false, usageBalanceUpdated = 0;
let usageIssue = '', usageRevealIssue = false;
function usageQuery() {
  const query = new URLSearchParams({ range: $('usage-range').value, purpose: $('usage-purpose').value, provider: $('usage-provider').value, issue: usageIssue });
  if ($('usage-range').value === 'custom') { query.set('dateFrom', $('usage-date-from').value); query.set('dateTo', $('usage-date-to').value); }
  return query;
}
function syncUsageDates() {
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10), custom = $('usage-range').value === 'custom';
  for (const side of ['from', 'to']) {
    $(`usage-date-${side}-field`).hidden = !custom;
    const input = $(`usage-date-${side}`); input.max = today; if (!input.value) input.value = today;
  }
  $('usage-date-from').max = $('usage-date-to').value || today;
  $('usage-date-to').min = $('usage-date-from').value;
}

function selectUsagePurpose(purpose) {
  $('usage-purpose').value = purpose; usageNext = undefined;
  refreshUsage();
}
const numberText = value => value === null || value === undefined ? '—' : Number(value).toLocaleString('zh-CN');
function money(value, currency = 'CNY') {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  const amount = Number(value), symbol = currency === 'USD' ? '$' : '¥';
  if (amount > 0 && amount < 0.0001) return `< ${symbol}0.0001`;
  return symbol + amount.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: Math.abs(amount) < 1 ? 4 : 2 });
}
function cacheRate(row) { return row.cacheInput > 0 ? `${(row.cacheHit / row.cacheInput * 100).toFixed(1)}%` : '—'; }
const usageRequestHeadings = ['时间', '功能 / 模型', '状态', '预估花费', 'Token', '耗时'];
function usageTable(headings, rows) {
  const table = element('table', 'usage-table'), head = element('thead'), tr = element('tr'), body = element('tbody');
  table.setAttribute('role', 'table'); head.setAttribute('role', 'rowgroup'); body.setAttribute('role', 'rowgroup'); tr.setAttribute('role', 'row');
  for (const heading of headings) { const cell = element('th', '', heading); cell.scope = 'col'; tr.append(cell); }
  head.append(tr); table.append(head, body);
  for (const values of rows) {
    const row = element('tr'); row.setAttribute('role', 'row');
    for (const [index, value] of values.entries()) { const cell = element('td'); cell.setAttribute('role', 'cell'); cell.dataset.label = headings[index] ?? ''; cell.append(value instanceof Node ? value : document.createTextNode(String(value))); row.append(cell); }
    body.append(row);
  }
  if (!rows.length) { const row = element('tr'), cell = element('td', 'empty', '暂无调用记录'); cell.colSpan = headings.length; row.append(cell); body.append(row); }
  return table;
}
async function refreshUsageBalance() {
  if (usageBalanceBusy || Date.now() - usageBalanceUpdated < 60000) return;
  usageBalanceBusy = true;
  try {
    const data = await get('/api/usage/balance');
    const balance = data.balances?.find(item => item.currency === 'CNY') ?? data.balances?.[0];
    $('usage-balance').textContent = balance ? money(balance.total, balance.currency) : '—';
    $('usage-balance-parts').textContent = balance ? `充值 ${money(balance.toppedUp, balance.currency)} · 赠金 ${money(balance.granted, balance.currency)}` : '';
    $('usage-balance-state').textContent = data.state === 'ready' ? `${data.available ? '' : '余额不足 · '}更新于 ${time(data.updated)}` : data.state === 'unsupported' ? '余额查询不可用' : balance ? '查询失败 · 显示上次余额' : '余额查询失败';
    $('usage-balance').title = data.updated ? `账户余额 · ${time(data.updated, true)}` : '';
    usageBalanceUpdated = Date.now();
  } catch { $('usage-balance-state').textContent = '余额查询失败'; usageBalanceUpdated = Date.now() - 45000; }
  finally { usageBalanceBusy = false; }
}
function segmentTitle(segment) {
  const state = segment.state === 'failed' ? ` · 失败（${segment.error ?? '未知'}）` : ` · ${numberText(segment.tokens)} Token`;
  return `第 ${segment.level} 层 · #${segment.from}–#${segment.through} · ${time(segment.fromTime, true)} 至 ${time(segment.throughTime, true)}${state}`;
}
function segmentDetails(segment) {
  const detail = element('details', 'message-process-records'), body = element('div');
  detail.append(element('summary', '', segmentTitle(segment)), body);
  detail.addEventListener('toggle', () => { if (detail.open && !body.childNodes.length) loadSegment(segment.id, body); });
  return detail;
}
async function loadSegment(id, target) {
  target.replaceChildren(element('p', 'muted', '正在读取…'));
  try {
    const { segment, usage } = await get(`/api/memory-segments/${id}`);
    const facts = [`层级：第 ${segment.level} 层${segment.children.length ? `，由 ${segment.children.length} 段合并` : '，直接整理原文'}`, `范围：#${segment.from}–#${segment.through}`,
      `状态：${segment.state === 'ready' ? '可用' : `失败 ${segment.attempts} 次，${segment.retryAt ? `${time(segment.retryAt, true)} 重试` : '等待重试'}`}${segment.active ? '' : ' · 已合并进上层'}`, `更新于 ${time(segment.updated, true)}`];
    if (usage?.calls) facts.push(`实际用量：输入 ${numberText(usage.input)} · 输出 ${numberText(usage.output)} Token · 思考 ${numberText(usage.reasoning)} Token`, `预估费用：${money(usage.estimatedCost)}${usage.unpriced ? ' · 有未估价请求' : ''}`);
    if (segment.error) facts.push(`错误：${segment.error}`);
    target.replaceChildren(detailSection('分段详情', facts.join('\n')), ...(segment.body ? [element('div', 'bubble', segment.body)] : []));
  } catch {
    const retry = element('button', 'link', '分段读取失败，重试'); retry.type = 'button'; retry.addEventListener('click', () => loadSegment(id, target)); target.replaceChildren(retry);
  }
}
function usageRecord(row) {
  const meta = element('details', 'usage-request'), label = element('summary');
  label.append(element('strong', '', usageNames[row.purpose] ?? row.purpose), element('small', 'muted', row.model));
  meta.append(label, element('p', 'mono', `${row.provider} · 请求 #${row.id} · 第 ${row.attempt} 次尝试${row.step ? ` · 步骤 ${row.step}` : ''}`),
    element('p', 'muted', `${row.streaming ? '流式' : '普通'} · 思考 ${row.thinking === 'off' ? '关闭' : row.thinking}${row.scope ? ` · ${row.scope === 'group' ? '群聊' : '私聊'}` : ''}`),
    element('p', 'muted', `缓存命中 ${numberText(row.cached)} Token · 思考 ${numberText(row.reasoning)} Token`));
  if (row.estimatedCost === null) meta.append(element('p', 'muted', row.kind === 'web' ? '按次接口未纳入估算' : row.provider !== 'deepseek' ? '此服务暂未配置价格' : '缺少用量或适用价格，未估算费用'));
  else meta.append(element('p', 'muted', `人民币预估 · ${row.pricePeriod === 'peak' ? '高峰时段' : '空闲时段'} · ${row.pricingVersion}`));
  if (row.compaction) {
    const button = element('button', 'link', '摘要分段详情'), detail = element('div'); button.type = 'button';
    button.addEventListener('click', () => { button.hidden = true; loadSegment(row.compaction, detail); }); meta.append(button, detail);
  }
  if (row.batch) meta.append(element('p', 'mono', `插话判断批次：${row.batch.slice(0, 8)}（消息详情的“最近插话判断”显示同一编号）`));
  if (row.requestId) meta.append(element('p', 'mono', `平台请求 ID：${row.requestId}`));
  if (row.errorCode) meta.append(element('p', 'error-box', row.errorCode));
  if (row.total === null && row.kind !== 'web') meta.append(element('p', 'muted', '未返回完整 Token 用量'));
  if (row.turn) {
    const reply = element('button', 'link', '对应消息与回复'); reply.type = 'button';
    reply.addEventListener('click', () => openDetail(row.turn)); meta.append(reply);
  }
  const status = ({ success: '成功', failed: '失败', running: '进行中', interrupted: '重启中断' })[row.state] ?? row.state;
  const state = element('span', `badge ${row.state === 'success' ? 'good' : row.state === 'running' ? 'waiting' : 'bad'}`, status);
  const tokens = element('div', 'usage-cell-number'); tokens.append(element('strong', '', numberText(row.total)), element('small', 'muted', `输入 ${numberText(row.input)} · 输出 ${numberText(row.output)}`));
  const cost = element('div', 'usage-cell-number'); cost.append(element('strong', '', money(row.estimatedCost)), element('small', 'muted', row.estimatedCost === null ? '未估价' : row.pricePeriod === 'peak' ? '高峰' : '空闲'));
  return [time(row.started, true), meta, state, cost, tokens, row.durationMs === null ? '—' : `${(row.durationMs / 1000).toLocaleString('zh-CN', { maximumFractionDigits: 2 })} s`];
}
function renderUsageTrend() {
  if (!usagePage) return;
  const source = new Map(usagePage.daily.map(row => [row.day, row])), days = [];
  const end = Math.floor((usagePage.to + 8 * 3600000) / 86400000) * 86400000;
  const first = usagePage.range === 'all' ? (usagePage.firstRecorded ?? usagePage.to) : usagePage.from;
  const start = Math.floor((first + 8 * 3600000) / 86400000) * 86400000;
  for (let date = start; date <= end; date += 86400000) {
    const day = new Date(date).toISOString().slice(0, 10); days.push(source.get(day) ?? { day, total: 0, calls: 0, estimatedCost: 0, unpriced: 0 });
  }
  const key = usageTrend === 'cost' ? 'estimatedCost' : 'total', maximum = Math.max(0.000001, ...days.map(row => Number(row[key]) || 0));
  const chart = element('div', 'usage-chart'); chart.style.setProperty('--usage-days', days.length);
  chart.classList.toggle('usage-chart-single', days.length === 1);
  function selectDay(row) {
    $('usage-day-detail').textContent = `${row.day} · ${money(row.estimatedCost)} · ${numberText(row.total)} Token · ${row.calls} 次${row.unpriced ? ` · ${row.unpriced} 次未估价` : ''}`;
    for (const node of chart.children) node.classList.toggle('selected', node.dataset.day === row.day);
  }
  for (const [index, row] of days.entries()) {
    const button = element('button', `usage-chart-day${row[key] === null ? ' unpriced' : ''}`); button.type = 'button'; button.dataset.day = row.day;
    const label = `${row.day}：预估 ${money(row.estimatedCost)}，${numberText(row.total)} Token，${row.calls} 次${row.unpriced ? `，${row.unpriced} 次未估价` : ''}`;
    button.setAttribute('aria-label', label); button.title = label;
    const track = element('span', 'usage-chart-track'), bar = element('span', 'usage-chart-bar');
    bar.style.height = `${row[key] === null ? 3 : Math.max(row[key] > 0 ? 3 : 0, Number(row[key]) / maximum * 100)}%`; track.append(bar);
    button.append(track, element('small', '', days.length <= 8 || index === 0 || index === days.length - 1 || index % Math.ceil(days.length / 6) === 0 ? row.day.slice(5).replace('-', '/') : ''));
    for (const event of ['mouseenter', 'focus', 'click']) button.addEventListener(event, () => selectDay(row));
    chart.append(button);
  }
  $('usage-daily').replaceChildren(chart);
  selectDay(days.at(-1));
}
function renderUsageDistribution() {
  if (!usagePage) return;
  const byPurpose = usageDistribution === 'purpose', rows = [...(byPurpose ? usagePage.byPurpose : usagePage.byModel)];
  rows.sort((a, b) => Number(b.estimatedCost ?? 0) - Number(a.estimatedCost ?? 0) || b.total - a.total);
  const totalCost = rows.reduce((sum, row) => sum + Number(row.estimatedCost ?? 0), 0), totalTokens = rows.reduce((sum, row) => sum + row.total, 0);
  $('usage-distribution').replaceChildren(...rows.map(row => {
    const item = element(byPurpose ? 'button' : 'div', 'usage-share');
    if (byPurpose) { item.type = 'button'; item.title = '筛选此功能'; item.addEventListener('click', () => selectUsagePurpose(row.purpose)); }
    const heading = element('div', 'usage-share-heading'), amount = element('div', 'usage-share-amount');
    const share = totalCost > 0 && row.estimatedCost !== null ? row.estimatedCost / totalCost : totalCost === 0 && totalTokens > 0 ? row.total / totalTokens : 0;
    heading.append(element('strong', '', byPurpose ? usageNames[row.purpose] ?? row.purpose : row.model), element('span', '', share > 0 ? `${(share * 100).toFixed(1)}%` : ''));
    amount.append(element('strong', '', money(row.estimatedCost)), element('small', 'muted', `${numberText(row.total)} Token · ${row.calls} 次${row.unpriced ? ` · ${row.unpriced} 次未估价` : ''}`));
    const track = element('div', 'usage-share-track'), bar = element('span'); bar.style.width = `${Math.min(100, share * 100)}%`; track.append(bar);
    item.append(heading, amount, track); return item;
  }));
  if (!rows.length) $('usage-distribution').append(element('p', 'empty', '暂无调用记录'));
}
function renderUsagePricing(info) {
  const root = $('usage-pricing-body'); root.replaceChildren(); if (!info) return;
  root.append(element('p', 'muted', `人民币 / 百万 Token · 价格核对于 ${info.checked}`));
  root.append(usageTable(['模型', '缓存命中输入', '未命中输入', '输出'], info.models.map(row => [row.model, `${row.hit} / ${row.hit / 2}`, `${row.miss} / ${row.miss / 2}`, `${row.output} / ${row.output / 2}`])));
  root.append(element('p', 'muted', '单价依次为高峰 / 空闲。北京时间周一至周五 9–12、14–18 时为高峰；周末与节假日为空闲，已包含 2026 年节假日。'),
    element('p', 'muted', '历史记录按此价目补算，不还原过去的价格变动。缺少缓存用量、未知模型、百炼及按次接口暂不计价。思考 Token 已包含在输出中。'));
  root.append(externalLink('官方价格 ↗', info.source));
}
async function refreshUsage(reset = true, more = false) {
  $('usage-clear-purpose').hidden = !$('usage-purpose').value;
  void refreshUsageBalance();
  if (usageBusy) { if (reset) usageKey = ''; return; }
  if ($('usage-range').value === 'custom' && (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test($('usage-date-from').value) || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test($('usage-date-to').value) || $('usage-date-from').value > $('usage-date-to').value)) { $('usage-note').textContent = '请选择有效的起止日期'; return; }
  const query = usageQuery();
  const key = query.toString(); if (more && usageNext) query.set('before', usageNext);
  usageBusy = true;
  try {
    const page = await get(`/api/usage?${query}`);
    const currentKey = usageQuery().toString();
    if (key !== currentKey) return;
    usageKey = key; usagePage = page;
    const summary = page.summary;
    $('usage-period').textContent = ({ today: '今日', yesterday: '昨日', '7d': '近 7 天', '30d': '近 30 天', all: '累计', custom: $('usage-date-from').value === $('usage-date-to').value ? $('usage-date-from').value : `${$('usage-date-from').value} 至 ${$('usage-date-to').value}` })[page.range];
    $('usage-cost').textContent = money(summary.estimatedCost);
    $('usage-cost-coverage').textContent = summary.unpriced ? `${numberText(summary.priced)} 次已估价 · ${numberText(summary.unpriced)} 次未估价` : `${numberText(summary.calls)} 次请求`;
    $('usage-total').textContent = numberText(summary.total); $('usage-input').textContent = `输入 ${numberText(summary.input)}`; $('usage-output').textContent = `输出 ${numberText(summary.output)}`;
    $('usage-cache-rate').textContent = cacheRate(summary); $('usage-cache-tokens').textContent = summary.cacheInput > 0 ? `命中 ${numberText(summary.cacheHit)} Token` : '未取得缓存用量';
    $('usage-cache-coverage').textContent = summary.cacheUnknown ? `${numberText(summary.cacheUnknown)} 次未返回缓存信息` : summary.cacheInput > 0 ? `已知输入 ${numberText(summary.cacheInput)} Token` : '暂无缓存数据';
    $('usage-calls').textContent = `${numberText(summary.calls)} 次请求`;
    $('usage-failures').textContent = summary.failures ? `${numberText(summary.failures)} 次失败` : '';
    $('usage-unknown').textContent = summary.unknown ? `${numberText(summary.unknown)} 次未返回用量` : '';
    $('usage-failures').hidden = !summary.failures; $('usage-unknown').hidden = !summary.unknown;
    for (const button of document.querySelectorAll('[data-usage-issue]')) button.setAttribute('aria-pressed', String(button.dataset.usageIssue === usageIssue));
    $('usage-request-filter').textContent = ({ failed: '失败调用', unknown: '未返回用量' })[usageIssue] ?? '';
    $('usage-clear-issue').hidden = !usageIssue; $('usage-request-count').textContent = numberText(page.matched);
    $('usage-note').textContent = '';
    $('usage-total').title = page.firstRecorded ? `开始统计：${time(page.firstRecorded, true)}` : '接口已返回的 Token 用量';
    renderUsageTrend(); renderUsageDistribution(); renderUsagePricing(page.pricing);
    const container = $('usage-requests');
    if (more) {
      const body = container.querySelector('tbody'), existing = new Set([...body.children].map(row => row.dataset.usageId));
      const added = page.items.filter(row => !existing.has(String(row.id)));
      if (added.length) {
        const extra = usageTable(usageRequestHeadings, added.map(usageRecord));
        [...extra.querySelector('tbody').children].forEach((row, index) => { row.dataset.usageId = added[index].id; body.append(row); });
      }
      usageNext = page.next;
    } else if (reset || !container.querySelector('tbody') || !container.dataset.expanded) {
      const open = new Set([...container.querySelectorAll('tr[data-usage-id]')].filter(row => row.querySelector('details')?.open).map(row => row.dataset.usageId));
      container.replaceChildren(usageTable(usageRequestHeadings, page.items.map(usageRecord)));
      [...container.querySelector('tbody').children].forEach((row, index) => { if (page.items[index]) { row.dataset.usageId = page.items[index].id; const detail = row.querySelector('details'); if (detail) detail.open = open.has(row.dataset.usageId) || (usageIssue && usageRevealIssue && index === 0); } });
      container.dataset.expanded = ''; usageNext = page.next;
    }
    if (more) container.dataset.expanded = '1';
    if (usageRevealIssue) { usageRevealIssue = false; $('usage-request-panel').scrollIntoView({ behavior: 'smooth', block: 'start' }); }
    $('usage-more').hidden = !usageNext; usageUpdated = Date.now(); $('usage-updated').textContent = `更新于 ${time(usageUpdated)}`;
  } catch (error) { $('usage-note').textContent = error.message.includes('invalid_usage_query') ? '请检查日期，结束不能早于开始，范围最多一年且不能晚于今天' : '用量读取失败，请刷新重试'; usageUpdated = Date.now(); }
  finally {
    usageBusy = false;
    const keyNow = usageQuery().toString();
    if (keyNow !== key) void refreshUsage();
  }
}
for (const [value, title] of Object.entries(usageNames)) { const option = element('option', '', title); option.value = value; $('usage-purpose').append(option); }
for (const id of ['usage-range', 'usage-purpose', 'usage-provider', 'usage-date-from', 'usage-date-to']) $(id).addEventListener('change', () => { syncUsageDates(); refreshUsage(); });
syncUsageDates();
$('usage-clear-purpose').addEventListener('click', () => selectUsagePurpose(''));
$('refresh-usage').addEventListener('click', () => { usageBalanceUpdated = 0; refreshUsage(); });
$('usage-more').addEventListener('click', () => { if (usageKey) refreshUsage(false, true); });
for (const button of document.querySelectorAll('[data-usage-trend]')) button.addEventListener('click', () => {
  usageTrend = button.dataset.usageTrend;
  for (const other of document.querySelectorAll('[data-usage-trend]')) other.setAttribute('aria-pressed', String(other === button));
  renderUsageTrend();
});
for (const button of document.querySelectorAll('[data-usage-distribution]')) button.addEventListener('click', () => {
  usageDistribution = button.dataset.usageDistribution;
  for (const other of document.querySelectorAll('[data-usage-distribution]')) other.setAttribute('aria-pressed', String(other === button));
  renderUsageDistribution();
});
$('usage-pricing-link').addEventListener('click', event => { event.preventDefault(); $('usage-pricing').open = true; $('usage-pricing').scrollIntoView({ behavior: 'smooth', block: 'start' }); });

function selectUsageIssue(issue) {
  usageIssue = issue; usageRevealIssue = true; usageNext = undefined;
  refreshUsage();
}
for (const button of document.querySelectorAll('[data-usage-issue]')) button.addEventListener('click', () => selectUsageIssue(button.dataset.usageIssue));
$('usage-clear-issue').addEventListener('click', () => selectUsageIssue(''));
