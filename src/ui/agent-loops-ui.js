// Unified Agent Loops dashboard: lists every independent Agent Loop task.
const $ = (id) => document.getElementById(id);
const BUSINESSES = ['DRVO Tech', 'Cut Salon', 'Creative Marketing', 'Hawai', 'Personal'];
let tasks = [], tab = 'all', search = '', business = '', loaded = false, busy = false, refreshToken = 0;

async function call(type, args = {}) {
  const r = await chrome.runtime.sendMessage({ type, ...args });
  if (!r?.ok) throw Error(r?.error || 'DRVO is not available.');
  return r.data;
}
function showError(e) { $('error').hidden = !e; $('error').textContent = e ? String(e.message || e) : ''; }
const formatElapsed = (ms) => {
  const total = Math.max(0, Math.floor((ms || 0) / 1000));
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
};
const formatWhen = (at) => {
  if (!at) return '—';
  const diff = Math.max(0, Date.now() - at);
  if (diff < 60_000) return Math.max(0, Math.floor(diff / 1000)) + 's ago';
  if (diff < 3_600_000) return Math.floor(diff / 60_000) + 'm ago';
  if (diff < 86_400_000) return Math.floor(diff / 3_600_000) + 'h ago';
  return new Date(at).toLocaleDateString();
};
const statusLabel = (s) => ({ idle: 'Idle', running: 'Running', paused: 'Paused', completed: 'Completed', stopped: 'Stopped', 'needs-attention': 'Needs Attention' }[s] || s);
const isReadyLink = (w) => !!w && (['opencode', 'kilo', 'claude'].includes(w.type) ? !!String(w.projectDir || '').trim() : !!String(w.url || '').trim());
const hasLinks = (t) => {
  const links = t.links || {};
  const readySupervisor = links.supervisor ? isReadyLink(links.supervisor) : !!String(links.supervisorUrl || '').trim();
  return readySupervisor && (links.workers || []).some(isReadyLink);
};

function renderFilters() {
  const current = $('business-filter').value;
  const names = [...BUSINESSES];
  for (const t of tasks) if (t.business && !names.includes(t.business)) names.push(t.business);
  $('business-filter').replaceChildren();
  for (const value of ['', ...names]) {
    const opt = document.createElement('option');
    opt.value = value; opt.textContent = value || 'All businesses';
    $('business-filter').append(opt);
  }
  $('business-filter').value = names.includes(current) ? current : '';
  business = $('business-filter').value;
}

function visibleTasks() {
  const q = search.trim().toLowerCase();
  return tasks.filter((t) => {
    if (tab === 'needs-attention' ? t.status !== 'needs-attention' : tab !== 'all' && t.status !== tab) return false;
    if (business && t.business !== business) return false;
    if (q && !(`${t.name} ${t.business} ${t.notes || ''} ${t.activity || ''}`.toLowerCase().includes(q))) return false;
    return true;
  });
}

function actionButton(label, action, enabled, kind = 'small') {
  const b = document.createElement('button');
  b.type = 'button'; b.className = kind; b.textContent = label; b.dataset.action = action;
  b.disabled = busy || !enabled;
  b.onclick = () => runAction(action, b.closest('.card').dataset.taskId);
  return b;
}

function render() {
  const root = $('tasks');
  root.replaceChildren();
  const list = visibleTasks();
  $('empty').hidden = list.length > 0 || !loaded;
  for (const t of list) {
    const card = document.createElement('article');
    card.className = 'card'; card.dataset.taskId = t.id; card.dataset.status = t.status;
    const head = document.createElement('div'); head.className = 'card-head';
    const title = document.createElement('h2'); title.textContent = t.name; title.dataset.field = 'name';
    const pill = document.createElement('span'); pill.className = 'status-pill'; pill.dataset.status = t.status; pill.dataset.field = 'status'; pill.textContent = statusLabel(t.status);
    head.append(title, pill);
    const meta = document.createElement('div'); meta.className = 'card-meta';
    const row = (label, value, field) => {
      const span = document.createElement('span');
      const strong = document.createElement('strong'); strong.textContent = value;
      if (field) strong.dataset.field = field;
      span.append(label + ': ', strong); return span;
    };
    meta.append(
      row('Business', t.business, 'business'),
      row('Priority', t.priority, 'priority'),
      row('Status', statusLabel(t.status), 'status-text'),
      row('Workers', String(t.workers), 'workers'),
    );
    const now = document.createElement('div'); now.className = 'card-now';
    const activity = document.createElement('p'); activity.className = 'card-activity';
    const actLabel = document.createElement('span'); actLabel.className = 'label'; actLabel.textContent = 'CURRENT ACTIVITY';
    const actValue = document.createElement('span'); actValue.dataset.field = 'activity'; actValue.textContent = t.activity || 'Idle';
    activity.append(actLabel, actValue);
    const facts = document.createElement('div'); facts.className = 'card-facts';
    facts.append(
      row('Last activity', formatWhen(t.lastActivityAt), 'last-activity'),
      row('Elapsed', formatElapsed(t.elapsedMs), 'elapsed'),
    );
    now.append(activity, facts);
    const actions = document.createElement('div'); actions.className = 'card-actions';
    const open = document.createElement('button'); open.type = 'button'; open.className = 'small'; open.textContent = 'Open'; open.dataset.action = 'open';
    open.onclick = () => { location.href = 'agent-loop.html?task=' + encodeURIComponent(t.id); };
    const running = t.status === 'running', paused = t.status === 'paused';
    actions.append(open,
      actionButton('Start', 'start', !running && !paused && hasLinks(t)),
      actionButton('Pause', 'pause', running),
      actionButton('Resume', 'resume', paused),
      actionButton('Stop', 'stop', running || paused || t.status === 'needs-attention', 'small danger'));
    card.append(head, meta, now, actions);
    root.append(card);
  }
  for (const b of $('tabs').querySelectorAll('.tab')) {
    const on = b.dataset.tab === tab;
    b.setAttribute('aria-pressed', String(on)); b.dataset.active = String(on);
  }
}

async function refresh() {
  if (!loaded || busy) return;
  const token = ++refreshToken;
  try {
    const list = await call('agentTasksList');
    if (token !== refreshToken || busy) return;
    tasks = Array.isArray(list) ? list : [];
    loaded = true;
    renderFilters(); render();
  } catch (e) { showError(e); }
}

async function runAction(action, taskId) {
  if (busy || !taskId) return;
  const task = tasks.find((t) => t.id === taskId);
  if (!task) return;
  busy = true; showError(null); render();
  try {
    if (action === 'open') { location.href = 'agent-loop.html?task=' + encodeURIComponent(taskId); return; }
    if (action === 'start') {
      if (!hasLinks(task)) { location.href = 'agent-loop.html?task=' + encodeURIComponent(taskId); return; }
      await call('agentTaskStart', { taskId });
    } else if (action === 'pause') await call('agentTaskPause', { taskId });
    else if (action === 'resume') await call('agentTaskResume', { taskId });
    else if (action === 'stop') await call('agentTaskStop', { taskId });
  } catch (e) { showError(e); }
  finally { busy = false; await refresh(); }
}

$('new-task').onclick = async () => {
  if (busy) return;
  busy = true; showError(null);
  try {
    const task = await call('agentTaskCreate', { name: 'New Task', business: 'DRVO Tech', priority: 'normal' });
    location.href = 'agent-loop.html?task=' + encodeURIComponent(task.id);
  } catch (e) { showError(e); busy = false; render(); }
};
$('tabs').addEventListener('click', (e) => {
  const b = e.target.closest('.tab'); if (!b) return;
  tab = b.dataset.tab; render();
});
$('search').addEventListener('input', () => { search = $('search').value; render(); });
$('business-filter').addEventListener('change', () => { business = $('business-filter').value; render(); });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes['agentLoop.tasks.v1'] || Object.keys(changes).some((k) => k.startsWith('agentLoop.run.'))) void refresh();
});
(async () => {
  try {
    tasks = await call('agentTasksList');
    loaded = true; renderFilters(); render();
    void refresh();
  } catch (e) { showError(e); loaded = true; }
})();
