// Service worker: message router + event-driven tab monitoring. No timers, no polling.
//
// Phase 02: one orchestration engine for every agent. Local mock agents are dispatched
// automatically (simulation); ChatGPT agents are operator-mediated — DRVO prepares and associates
// each instruction with its task, the operator confirms every live send (Phase 01 engine), and
// results / reviews are entered by the operator. ChatGPT output is never read.
import { classifyUrl, sameConversation, LIMITS } from '../lib/policy.js';
import { getAgents, getAgent, addAgent, removeAgent, updateAgent, replaceConversation as replaceRegistryConversation } from '../lib/registry.js';
import { Orchestrator, ChromeStorageStore, RoutingTransport } from '../orchestrator/orchestrator.js';
import { MockPageTransport } from '../orchestrator/mock-page-transport.js';
import { SimulatedTransport } from '../orchestrator/sim-transport.js';
import { textHash } from '../orchestrator/work-model.js';
import { loadCoordinationScenario, coordinationBehaviours, COORDINATION_LIMITS, DEMO_TAG } from '../scenarios/coordination-demo.js';
import { adapterForTarget, supports } from '../adapters/capabilities.js';
import { CHANNEL } from '../build-info.js';
import { patchSettings, getSettings, getProfileInstanceId } from '../lib/store.js';
import { log, clearLog, setLogSink, addLogSink } from '../lib/logger.js';
import { resolveBinding, connectionFromCode } from '../lib/binding.js';
import { History, ChromeHistoryBackend, classifyRecord } from '../lib/history.js';
import * as engine from '../lib/engine.js';
import { startSync, recordEngineEvent, fetchContext, recordLog, fetchQueue, fetchHub, reportExecutionSent } from '../lib/sync.js';
import { chromeAdapter } from '../adapters/browser-adapter.js';
import { isReadyForNextPrompt } from '../lib/readiness.js';
import { HINT_TYPE, createReadinessMonitor, publishReadiness } from '../lib/readiness-monitor.js';
import { checkAndApply, inspectDeployment, chromeDeps } from '../lib/updater.js';
import { createAutoContinue, rolloverText, ROLLOVER_REPLIES } from '../lib/auto-continue.js';

chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
chrome.runtime.onInstalled.addListener(async ({ reason, previousVersion }) => {
  getProfileInstanceId();
  const current = chrome.runtime.getManifest().version;
  // Only a real version change (deployment, upgrade or rollback) counts: Chrome also reports 'update'
  // (same version) or 'install' (command-line loads) on plain restarts. A fresh install has live OFF anyway.
  if (reason === 'update' && previousVersion && previousVersion !== current) {
    // Safety default: every install, update or rollback starts with live ChatGPT submissions OFF.
    const s = await getSettings();
    if (s.liveEnabled) {
      await patchSettings({ liveEnabled: false });
      await log('settings.changed', `Live ChatGPT submissions disabled after ${reason}${previousVersion ? ` from ${previousVersion}` : ''} (safety default; re-enable deliberately when needed)`, { audit: true });
    }
  }
});
engine.startRecovery();
engine.setRecorder(recordEngineEvent);
addLogSink(recordLog);
startSync();
seedAgents();

// ---------- history (retention-managed; per project / task / agent) ----------
const history = new History({ backend: new ChromeHistoryBackend(), isActive: (scope) => isActiveScope(scope) });
chrome.storage.local.get('historyRetention').then(({ historyRetention }) => { if (historyRetention) history.setRetention(historyRetention); });
setLogSink((entry, scope) => history.append({
  type: entry.event, msg: entry.msg, level: entry.level, data: entry.data,
  cls: classifyRecord(entry.event, scope.audit),
  scope: { agentId: entry.agentId, taskId: scope.taskId || entry.taskId || null, projectId: scope.projectId || null },
}));
function isActiveScope(scope) {
  if (!orch) return true; // unknown → keep
  if (scope.taskId) { const r = orch.state.tasks[scope.taskId]; return !!r && !['accepted', 'cancelled'].includes(orch.rootStatus(r.rootId)); }
  if (scope.projectId) return !!orch.state.projects[scope.projectId];
  return false;
}

// Optional pre-configured agents (config/agents.seed.json). Each seed is applied at most once,
// so an agent the operator removes is not re-created.
async function seedAgents() {
  let seeds = [];
  try {
    const r = await fetch(chrome.runtime.getURL('config/agents.seed.json'));
    if (r.ok) seeds = (await r.json()).agents || [];
  } catch { return; }
  const { seedApplied = [] } = await chrome.storage.local.get('seedApplied');
  for (const s of seeds) {
    const c = classifyUrl(s.conversationUrl || '');
    if (!c.ok || seedApplied.includes(c.canonicalUrl)) continue;
    seedApplied.push(c.canonicalUrl);
    await chrome.storage.local.set({ seedApplied });
    try {
      const agent = await addAgent({ name: s.name, project: s.project, environment: s.environment, url: c.canonicalUrl, source: 'seed' });
      await log('agent.seeded', `Agent “${agent.name}” (${agent.environment}) pre-configured for ${agent.conversationUrl}`, { agentId: agent.id });
      const st = await getSettings();
      if (!st.selectedAgentId) await patchSettings({ selectedAgentId: agent.id });
    } catch (e) {
      await log('agent.seed-skipped', `Seed for ${c.canonicalUrl} skipped: ${e.message}`, { level: 'warn' });
    }
  }
}

// ---------- tab events (also feed live-agent availability into the orchestrator) ----------
async function setConnection(a, connection, logEvent, msg, level = 'info') {
  await updateAgent(a.id, { connection });
  if (logEvent) await log(logEvent, msg, { agentId: a.id, level });
  syncAvailability({ ...a, connection });
}

function syncAvailability(a) {
  const o = orch;
  if (!o || !o.state.agents[a.id]) return;
  const ok = a.connection === 'connected' && !a.review;
  o.setAvailability(a.id, ok, ok ? null : (a.review ? 'needs-review' : a.connection || 'unknown'));
}

const readinessMonitor = createReadinessMonitor({
  adapter: chromeAdapter,
  getAgents,
  getAgent,
  isBusy: engine.isBusy,
  publish: publishReadiness,
  onSample: (agentId, sample) => autoContinue.onSample(agentId, sample),
  onOrphanHint: () => resyncReadinessSoon(),
});

// A hint whose token has no session means this worker restarted (sessions are in memory): re-attach
// once, throttled. The re-attach replaces the old observer with a new token; nothing is sent.
let lastOrphanSync = 0;
function resyncReadinessSoon() {
  if (Date.now() - lastOrphanSync < 2_000) return;
  lastOrphanSync = Date.now();
  readinessMonitor.sync().catch(() => {});
}
getAgents().then(() => readinessMonitor.sync()).catch(() => {});

// ---------- Auto Continue (v0.2.5): per agent, reuses the readiness monitor and the command engine ----------
const AC_CONFIG_KEY = 'autoContinue';          // local: per-agent settings (enabled, prompt, max cycles)
const AC_MARKER_KEY = 'autoContinueActive';    // local: agents with an active run (detects browser restarts)
const AC_RUNS_KEY = 'autoContinueRuns';        // session: run state (survives worker restarts, not browser restarts)
const autoContinue = createAutoContinue({
  getAgent,
  modeFor: (agent) => (supports(adapterForTarget(agent.targetId)?.id, 'unattendedSubmission') ? 'continue' : 'prepare'),
  sendGate: async (agent) => {
    if (agent.targetId !== 'chatgpt') return {};
    if (!(await getSettings()).liveEnabled) return { reason: 'live-disabled' };
    const waitMs = agent.lastLiveSubmitAt ? LIMITS.liveMinIntervalMs - (Date.now() - agent.lastLiveSubmitAt) : 0;
    return waitMs > 0 ? { reason: 'live-rate-limited', waitMs } : {};
  },
  submit: async (agentId, prompt) => {
    await storageGuard();
    // Same engine and policy as every other send. Auto Continue is auto-approved by the
    // adapter's unattendedSubmission capability, so the per-send confirmation is passed here;
    // the global live toggle, rate limit, draft protection and armed Stop window still apply.
    const r = await engine.submit(agentId, prompt, { liveConfirmed: true }, chromeAdapter);
    runUpdateCheck('after-send');
    return r;
  },
  resample: (agentId) => readinessMonitor.sampleNow(agentId),
  // v0.2.9: the conversation is full → copy its last replies into a new chat and follow it.
  rollover: async (agentId, prompt) => {
    await storageGuard();
    const ctx = await fetchContext(agentId); // stored memory from the local database (null if the backend is down)
    const r = await engine.rollover(agentId, { maxReplies: ROLLOVER_REPLIES, carriedDraft: prompt, buildText: (replies) => rolloverText(replies, prompt, ctx) }, chromeAdapter);
    if (r.status === 'verified') await syncReadiness(await getAgent(agentId));
    return r;
  },
  settleMs: (agent) => (agent?.targetId === 'chatgpt' ? 4000 : 700),
  store: {
    loadConfig: async () => (await chrome.storage.local.get(AC_CONFIG_KEY))[AC_CONFIG_KEY] || {},
    saveConfig: (c) => chrome.storage.local.set({ [AC_CONFIG_KEY]: c }),
    loadRuns: async () => (await chrome.storage.session.get(AC_RUNS_KEY))[AC_RUNS_KEY] || {},
    saveRuns: (r) => chrome.storage.session.set({ [AC_RUNS_KEY]: r }),
    loadMarker: async () => (await chrome.storage.local.get(AC_MARKER_KEY))[AC_MARKER_KEY] || [],
    saveMarker: (m) => chrome.storage.local.set({ [AC_MARKER_KEY]: m }),
  },
  log: (event, msg, opts) => log(event, msg, opts),
  notify: (runs) => {
    // Operator notification for staged prompts: a badge on the toolbar icon (no extra permission).
    const waiting = Object.values(runs).filter((r) => r.status === 'running' && r.phase === 'awaiting-approval').length;
    chrome.action?.setBadgeText({ text: waiting ? String(waiting) : '' }).catch?.(() => {});
    chrome.action?.setBadgeBackgroundColor({ color: '#d97706' }).catch?.(() => {});
    chrome.action?.setTitle({ title: waiting ? `DRVO Agent Control — ${waiting} continuation prompt(s) awaiting your approval` : 'Open DRVO Agent Control' }).catch?.(() => {});
  },
});
autoContinue.ready().catch(console.error);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.agents) return;
  const before = new Map((changes.agents.oldValue || []).map((a) => [a.id, a]));
  const after = new Map((changes.agents.newValue || []).map((a) => [a.id, a]));
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const x = before.get(id); const y = after.get(id);
    if (!x || !y || x.tabId !== y.tabId || x.conversationId !== y.conversationId || x.connection !== y.connection || !!x.review !== !!y.review) {
      autoContinue.onAgentChanged(id).catch(() => {});
    }
  }
});

async function syncReadiness(agent) {
  if (!agent) return;
  if (agent.connection === 'connected') await readinessMonitor.attach(agent);
  else await readinessMonitor.detach(agent.id);
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await readinessMonitor.onTabRemoved(tabId);
  for (const a of await getAgents()) {
    if (a.tabId === tabId && a.connection !== 'tab-closed') await setConnection(a, 'tab-closed', 'connection.lost', `Tab ${tabId} closed`, 'warn');
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  maybeCheckUpdate('tab-event');
  if (info.status === 'loading') {
    // A reload destroys the injected observer without a URL change: drop the session so no
    // stale readiness survives; the 'complete' event below re-attaches on the fresh document.
    for (const a of await getAgents()) if (a.tabId === tabId) await readinessMonitor.detach(a.id);
  }
  if (!info.url) {
    if (info.status === 'complete') {
      for (const a of await getAgents()) {
        if (a.tabId === tabId && a.connection === 'connected') await readinessMonitor.attach(a);
      }
    }
    return;
  }
  const c = classifyUrl(info.url);
  for (const a of await getAgents()) {
    if (a.tabId !== tabId) continue;
    const same = sameConversation(c, a.conversationUrl);
    if (!same && a.connection !== 'url-changed') {
      await setConnection(a, 'url-changed', 'connection.changed', `Tab ${tabId} navigated away from the bound conversation`, 'warn');
      await readinessMonitor.detach(a.id);
    } else if (same) {
      if (c.canonicalUrl !== a.conversationUrl) {
        await updateAgent(a.id, { conversationUrl: c.canonicalUrl });
        await log('binding.url-updated', `Conversation ${a.conversationId} is now at ${c.canonicalUrl}`, { agentId: a.id });
      }
      if (a.connection !== 'connected') await setConnection(a, 'connected', 'connection.restored', `Tab ${tabId} shows the bound conversation again`);
      await syncReadiness({ ...a, conversationUrl: c.canonicalUrl || a.conversationUrl, connection: 'connected', tabId });
    }
  }
  // A tab opened on the conversation of an agent that currently has no live tab: bind it.
  if (!c.ok) return;
  for (const a of await getAgents()) {
    if (a.tabId === tabId || !sameConversation(c, a.conversationUrl) || a.connection === 'connected') continue;
    if (await chromeAdapter.getTab(a.tabId)) continue; // old tab still exists; leave the decision to resolveBinding
    await updateAgent(a.id, { tabId, connection: 'connected', conversationUrl: c.canonicalUrl });
    await log('binding.restored', `Conversation opened in tab ${tabId}; binding updated`, { agentId: a.id });
    syncAvailability({ ...a, connection: 'connected' });
    await syncReadiness({ ...a, tabId, connection: 'connected', conversationUrl: c.canonicalUrl });
  }
});

chrome.tabs.onReplaced.addListener(async (added, removed) => {
  for (const a of await getAgents()) {
    if (a.tabId !== removed) continue;
    await updateAgent(a.id, { tabId: added });
    await syncReadiness({ ...a, tabId: added });
  }
});

// ---------- orchestration engine ----------
let orch = null;
let orchLoading = null;
const ORCH_LOGGED = /^(run\.|session\.|supervisor\.|project\.(paused|resumed|added)|context\.restored|criteria\.|contract\.|conflict\.|comm\.|agent\.(added|retired|updated)|task\.(created|completed|failed|needs-review|cancelled|duplicate-rejected|blocked|awaiting-approval|awaiting-operator|accepted|operator-result|blocker-|cancel-requested|send-not-completed|continuation-limit))/;
const sim = new SimulatedTransport(coordinationBehaviours({ latencyMs: 350 }));
let mockPage = null;

function makeTransport() {
  // Routes exist only for adapters that declare autonomous execution (local mocks). The Chrome
  // ChatGPT adapter deliberately has NO route: the engine cannot dispatch to it.
  const routes = { 'mock-virtual': sim };
  if (CHANNEL === 'dev') {
    mockPage = new MockPageTransport({
      getAgent,
      submit: (id, cmd) => engine.submit(id, cmd, {}, chromeAdapter),
      adapter: chromeAdapter,
      onState(event) {
        publishOrch();
        void log('conversation.state', `${event.from} → ${event.state}`, { agentId: event.agentId, data: event }).catch(console.error);
      },
    });
    routes['mock-page'] = mockPage;
  }
  return new RoutingTransport(routes);
}

let publishQueued = false;
function workspaceStatus(o) {
  return { ...o.status(), conversationMonitor: mockPage?.monitor.snapshot() || {} };
}
function publishOrch() {
  // coalesce bursts of events into one session-storage write per microtask turn
  if (publishQueued) return;
  publishQueued = true;
  queueMicrotask(async () => { publishQueued = false; await chrome.storage.session.set({ orchestrator: orch ? workspaceStatus(orch) : null }); });
}

function onOrchEvent(e) {
  publishOrch();
  if (!ORCH_LOGGED.test(e.type)) return;
  const { type, at, agentId, taskId, projectId, rootId, audit: isAudit, ...rest } = e;
  const who = agentId && orch?.state.agents[agentId]?.name;
  const text = Object.entries(rest).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' ');
  const msg = [taskId ? `[${taskId}]` : null, text || null].filter(Boolean).join(' ') || type;
  const task = taskId && orch?.state.tasks[taskId];
  getAgent(agentId || '').then((reg) => log(`orch.${type}`, reg || !who ? msg : `${who}: ${msg}`, {
    agentId: reg ? agentId : null,
    taskId: rootId || task?.rootId || taskId || null,
    projectId: projectId || task?.projectId || orch?.state.agents[agentId]?.projectId || null,
    level: /needs-review|failed|stopped|blocked|rework|conflict\.detected|rejected/.test(type) ? 'warn' : 'info',
    audit: !!isAudit,
  }));
}

async function getOrch() {
  if (orch) return orch;
  orchLoading ||= (async () => {
    const o = await Orchestrator.restore({ transport: makeTransport(), store: new ChromeStorageStore(), onEvent: onOrchEvent, limits: COORDINATION_LIMITS });
    orch = o;
    for (const a of await getAgents()) syncAvailability(a);
    publishOrch();
    return o;
  })();
  return orchLoading;
}
getOrch().then(() => recordDeployHealth()).then(() => runUpdateCheck('startup')).catch(() => {});

// ---------- self-update from the stable installation folder (see lib/updater.js) ----------
async function isIdleForUpdate() {
  if (engine.anyBusy()) return false;
  const o = orch;
  if (o && (o.inflight.size || Object.values(o.state.tasks).some((t) => t.status === 'sending' || t.status === 'dispatching'))) return false;
  return true;
}

let updateCheck = null;
let lastEventCheck = 0;
/** Cheap (reads two local files); throttled; event-driven — no timers or polling. */
function maybeCheckUpdate(trigger) {
  if (Date.now() - lastEventCheck < 5_000) return;
  lastEventCheck = Date.now();
  runUpdateCheck(trigger).catch(() => {});
}
function runUpdateCheck(trigger) {
  updateCheck ||= (async () => {
    try {
      await chrome.storage.session.set({ updateCheckStarted: { trigger, at: Date.now() } });
      const r = await checkAndApply({
        ...chromeDeps(),
        isIdle: isIdleForUpdate,
        beforeReload: async (info) => {
          await chrome.storage.local.set({ deployPending: { from: info.running, to: info.deployed, at: Date.now(), trigger } });
          await log('update.applying', `Applying DRVO ${info.deployed} (running ${info.running}); ${info.files} files verified; Chrome reloads the extension in place`, { audit: true });
          await new Promise((res) => setTimeout(res, 300)); // let the history sink persist the audit record
        },
      });
      await chrome.storage.session.set({ updateState: { ...r, checkedAt: Date.now(), trigger } });
      if (['incomplete', 'refused', 'error'].includes(r.state)) await log('update.not-applied', `Deployed files not applied: ${r.reason}`, { level: 'warn' });
      return r;
    } catch (e) {
      const r = { state: 'error', reason: String(e?.message || e), checkedAt: Date.now(), trigger };
      await chrome.storage.session.set({ updateState: r }).catch(() => {});
      return r;
    } finally { updateCheck = null; }
  })();
  return updateCheck;
}

/** After a self-update: confirm the new version runs with its data (health record, audit). */
async function recordDeployHealth() {
  const { deployPending } = await chrome.storage.local.get('deployPending');
  const running = chrome.runtime.getManifest().version;
  const deps = chromeDeps();
  const insp = await inspectDeployment(deps);
  const deployRec = await deps.read('deploy.json').then((b) => (b ? JSON.parse(new TextDecoder().decode(b)) : null)).catch(() => null);
  await chrome.storage.session.set({ deployInfo: { running, mode: deployRec ? 'stable-folder' : 'release-folder', deployedAt: deployRec?.deployedAt || null, previousVersion: deployRec?.previousVersion || null } });
  if (!deployPending) return;
  const { agents } = await chrome.storage.local.get('agents');
  const checks = {
    versionMatches: running === deployPending.to,
    filesCurrent: insp.state === 'current',
    storageReadable: agents === undefined || Array.isArray(agents),
    engineRestored: !!orch,
  };
  const ok = Object.values(checks).every(Boolean);
  await chrome.storage.local.set({ deployHealth: { version: running, from: deployPending.from, at: Date.now(), ok, checks } });
  await chrome.storage.local.remove('deployPending');
  await log(ok ? 'update.applied' : 'update.failed', `DRVO ${deployPending.from} → ${running}: ${ok ? 'health OK' : 'health check FAILED'} ${JSON.stringify(checks)}`, { audit: true, level: ok ? 'info' : 'warn' });
}

/** Refuse sends when local storage is nearly full: safety flags (unknown outcome) must always be writable. */
async function storageGuard() {
  const used = await chrome.storage.local.getBytesInUse(null);
  const quota = chrome.storage.local.QUOTA_BYTES || 10_485_760;
  if (used > quota * 0.85) {
    await history.cleanup().catch(() => {});
    if ((await chrome.storage.local.getBytesInUse(null)) > quota * 0.85) throw new Error('storage-near-full');
  }
}

const newId = (prefix) => `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const audit = (event, msg, extra = {}) => log(event, msg, extra);

/** Registry agent → orchestrator identity (live agents are operator-mediated, never dispatched). */
async function ensureOrchAgent(reg, { projectId, role }) {
  const o = await getOrch();
  if (!o.state.projects[projectId]) throw new Error('unknown-project');
  const adapter = adapterForTarget(reg.targetId);
  if (!adapter) throw new Error('site-not-allowed');
  if (o.state.agents[reg.id]) {
    o.updateAgent(reg.id, { role, projectId, name: reg.name });
  } else {
    await o.addAgent({ id: reg.id, name: reg.name, role, projectId, adapterId: adapter.id, conversation: { key: reg.id, url: reg.conversationUrl } });
  }
  const p = o.state.projects[projectId];
  await updateAgent(reg.id, { project: p.name });
  syncAvailability(reg);
  return o.state.agents[reg.id];
}

const orchHandlers = {
  async orchStatus() { return workspaceStatus(await getOrch()); },

  // ----- projects -----
  async createProject({ name }) {
    const o = await getOrch();
    const n = String(name || '').trim().slice(0, 80);
    if (!n) throw new Error('Project name required.');
    if (Object.values(o.state.projects).some((p) => p.name.toLowerCase() === n.toLowerCase())) throw new Error('A project with this name already exists.');
    const id = newId('p');
    await o.addProject({ id, name: n, mock: false });
    await audit('project.created', `Project “${n}” created`, { projectId: id });
    return { id };
  },
  async renameProject({ projectId, name }) {
    const o = await getOrch();
    o.updateProject(projectId, { name });
    for (const a of await getAgents()) if (o.state.agents[a.id]?.projectId === projectId) await updateAgent(a.id, { project: o.state.projects[projectId].name });
  },
  async orchPauseProject({ projectId }) { (await getOrch()).pauseProject(projectId); },
  async orchResumeProject({ projectId }) { (await getOrch()).resumeProject(projectId); },

  // ----- agents -----
  async assignAgent({ agentId, projectId, role }) {
    const reg = await getAgent(agentId);
    if (!reg) throw new Error('agent-not-found');
    const a = await ensureOrchAgent(reg, { projectId, role });
    await audit('agent.assigned', `${reg.name} → ${(await getOrch()).state.projects[projectId].name} as ${role}`, { agentId, projectId });
    return a;
  },
  async replaceConversation({ agentId, tabId, reason = 'replacement' }) {
    const tab = await chromeAdapter.getTab(tabId);
    if (!tab) throw new Error('tab-closed');
    const before = await getAgent(agentId);
    if (!before) throw new Error('agent-not-found');
    if (engine.isBusy(agentId)) throw new Error('agent-busy');
    if (before.review) throw new Error('needs-review'); // decide the unknown outcome in the old conversation first
    const o = await getOrch();
    const oa = o.state.agents[agentId];
    if (oa && (oa.session === 'retired' || Object.values(o.state.tasks).some((t) => t.agentId === agentId && t.status === 'sending'))) throw new Error('agent-busy');
    const reg = await replaceRegistryConversation(agentId, { url: tab.url, tabId: tab.id, reason });
    let handover = null;
    if (o.state.agents[agentId]) handover = o.replaceConversation(agentId, { key: agentId, url: reg.conversationUrl, reason }).handover;
    await log('agent.conversation-replaced', `${reg.name}: ${before.conversationUrl} → ${reg.conversationUrl} (identity, project, tasks and history kept)`, { agentId });
    syncAvailability(reg);
    return { agent: reg, handover };
  },
  async handover({ agentId }) {
    const o = await getOrch();
    if (!o.state.agents[agentId]) throw new Error('unknown-agent');
    return { checkpoint: o.checkpoint(agentId), text: o.handover(agentId) };
  },
  async orchPause({ agentId = null }) { (await getOrch()).pause(agentId); },
  async orchStopAgent({ agentId }) {
    if (typeof agentId !== 'string' || !agentId) throw new Error('agent-not-found');
    (await getOrch()).pause(agentId, 'operator-stop');
    return engine.stop(agentId);
  },
  async orchResume({ agentId = null }) { return (await getOrch()).resume(agentId); },

  // ----- tasks -----
  async createTask(spec) {
    const o = await getOrch();
    const id = newId('t');
    const r = o.createTask({
      id, projectId: spec.projectId, title: String(spec.title || '').trim().slice(0, 120) || 'Untitled task',
      requirements: String(spec.requirements || '').slice(0, 8000), executorId: spec.executorId, supervisorId: spec.supervisorId || null,
      criteria: (spec.criteria || []).map(String).map((s) => s.trim()).filter(Boolean).slice(0, 30),
      subtasks: (spec.subtasks || []).slice(0, 20), plan: !!spec.plan, dependsOn: spec.dependsOn || [],
      writes: (spec.writes || []).map(String).filter(Boolean), needsContracts: (spec.needsContracts || []).map(String).filter(Boolean),
      requiresApproval: !!spec.requiresApproval,
    });
    if (!r.accepted) throw new Error(r.reason);
    await audit('task.created', `Task “${o.state.tasks[id].title}” created`, { taskId: id, projectId: spec.projectId });
    return { id };
  },
  async updateTask({ taskId, patch }) { (await getOrch()).updateTask(taskId, patch); },
  async addBlocker({ taskId, text }) { return (await getOrch()).addBlocker(taskId, text); },
  async resolveBlocker({ taskId, blockerId, resolution }) { return (await getOrch()).resolveBlocker(taskId, blockerId, resolution); },
  async addRefs({ taskId, refs, tests }) { (await getOrch()).addRefs(taskId, refs, tests); },
  async verifyCriteria({ taskId, ids, note, ref }) { return (await getOrch()).verifyCriteria(taskId, ids, { note, ref }); },
  async reopenCriteria({ taskId, ids, note }) { return (await getOrch()).reopenCriteria(taskId, ids, { note }); },
  async requestReview({ taskId }) { return (await getOrch()).requestReview(taskId); },
  async cancelTask({ taskId }) { return (await getOrch()).cancelTask(taskId); },
  async orchApprove({ taskId }) {
    const ok = (await getOrch()).approve(taskId);
    if (ok) await log('orch.approved', `Operator approved ${taskId}`, { taskId });
    return ok;
  },
  async orchResolve({ taskId, decision }) { return (await getOrch()).resolveReview(taskId, decision); },
  async orchCancel({ taskId }) { return (await getOrch()).cancel(taskId); },
  async operatorResult({ unitId, result }) { return (await getOrch()).operatorResult(unitId, result || {}); },
  /** The operator sent the prepared text themselves (outside DRVO); recorded as such. */
  async operatorSentManually({ unitId, agentId }) {
    const o = await getOrch();
    const st = o.operatorSent(unitId, { agentId, outcome: 'verified', commandHash: null, code: 'manual' });
    await log('task.sent-manually', `Operator states ${unitId} was sent manually`, { agentId, taskId: o.state.tasks[unitId]?.rootId });
    return st;
  },

  // ----- communication -----
  async post(m) { return (await getOrch()).post({ ...m, from: m.from || 'operator' }); },
  async agreeContract({ projectId, name }) { return (await getOrch()).agreeContract(projectId, name); },
  async resolveConflict({ conflictId, resolution, note }) { return (await getOrch()).resolveConflict(conflictId, { resolution, note }); },

  // ----- run control -----
  async orchStart() { (await getOrch()).start(); },
  async orchStop() { (await getOrch()).stop('operator'); },
  async orchLoadDemo() {
    const o = await getOrch();
    if (o.status().run === 'running') throw new Error('Stop the current run before loading the demo.');
    if (Object.keys(o.status().projects).some((id) => id.startsWith(DEMO_TAG))) throw new Error('Demo projects are already loaded.');
    await loadCoordinationScenario(o);
    await log('orch.demo-loaded', 'MOCK demo projects loaded: Cut Salon [MOCK], Opal Poolside [MOCK] (virtual agents, no external traffic)');
  },
  async orchDeleteDemo() {
    const o = await getOrch();
    if (o.status().run === 'running') throw new Error('Stop the run before deleting the demo projects.');
    await o.purge(DEMO_TAG);
    await log('orch.demo-deleted', 'MOCK demo projects deleted');
  },

  // ----- history & resources -----
  async historyQuery({ type, ...filter }) { return history.query(filter); },
  async checkUpdate() { return runUpdateCheck('ui'); },
  async deployStatus() {
    const { deployHealth = null } = await chrome.storage.local.get('deployHealth');
    const { updateState = null, deployInfo = null } = await chrome.storage.session.get(['updateState', 'deployInfo']);
    return { running: chrome.runtime.getManifest().version, deployHealth, updateState, deployInfo };
  },
  async historyExport({ projectId = null } = {}) { return history.exportAudit({ projectId }); },
  async historyStats() { return history.stats(); },
  async historyCleanup() { return history.cleanup(); },
  async setRetention({ patch }) {
    const r = history.setRetention(patch);
    await chrome.storage.local.set({ historyRetention: r });
    await log('settings.changed', `History retention updated: ${JSON.stringify(r)}`);
    return r;
  },
  async storageStats() {
    const keys = Object.keys(await chrome.storage.local.get(null));
    const perKey = {};
    for (const k of keys) perKey[k] = await chrome.storage.local.getBytesInUse(k);
    return { total: await chrome.storage.local.getBytesInUse(null), perKey, quota: chrome.storage.local.QUOTA_BYTES };
  },
};

// ---------- messages from the side panel ----------
const handlers = {
  async addAgent({ tabId, name, project, environment, projectId = null, role = null }) {
    const tab = await chromeAdapter.getTab(tabId);
    if (!tab) throw new Error('tab-closed');
    const agent = await addAgent({ name, project, environment, url: tab.url, tabId: tab.id });
    await log('agent.added', `Agent “${agent.name}” bound to ${agent.conversationUrl}`, { agentId: agent.id });
    await patchSettings({ selectedAgentId: agent.id });
    if (projectId && role) await ensureOrchAgent(agent, { projectId, role });
    await syncReadiness({ ...agent, connection: 'connected' });
    return agent;
  },
  async removeAgent({ agentId }) {
    engine.stop(agentId);
    const o = await getOrch();
    if (o.state.agents[agentId]) o.retireAgent(agentId, 'removed');
    await readinessMonitor.detach(agentId);
    await removeAgent(agentId);
    const s = await getSettings();
    if (s.selectedAgentId === agentId) await patchSettings({ selectedAgentId: null });
    await log('agent.removed', 'Agent removed', { agentId });
  },
  async selectAgent({ agentId }) {
    await patchSettings({ selectedAgentId: agentId });
    await log('agent.selected', 'Agent selected', { agentId });
  },
  async revalidate() {
    for (const a of await getAgents()) {
      const b = await resolveBinding(a, chromeAdapter);
      const connection = b.ok ? 'connected' : connectionFromCode(b.code);
      const patch = { connection };
      if (b.ok && b.tab.id !== a.tabId) patch.tabId = b.tab.id;
      if (b.ok && b.canonicalUrl && b.canonicalUrl !== a.conversationUrl) patch.conversationUrl = b.canonicalUrl;
      if (connection !== a.connection || patch.tabId || patch.conversationUrl) {
        await updateAgent(a.id, patch);
        if (patch.tabId) await log('binding.restored', `Binding restored to tab ${patch.tabId}`, { agentId: a.id });
        if (patch.conversationUrl) await log('binding.url-updated', `Conversation ${a.conversationId} is now at ${patch.conversationUrl}`, { agentId: a.id });
      }
      syncAvailability({ ...a, ...patch });
    }
    await readinessMonitor.sync();
  },
  async isReadyForNextPrompt({ agentId }) {
    return isReadyForNextPrompt(agentId, { adapter: chromeAdapter, getAgent, isBusy: engine.isBusy });
  },
  async refreshReadiness() {
    await readinessMonitor.sync();
  },
  async focusAgentTab({ agentId }) {
    const a = (await getAgents()).find((x) => x.id === agentId);
    if (!a) throw new Error('agent-not-found');
    const b = await resolveBinding(a, chromeAdapter);
    if (!b.ok) { await updateAgent(a.id, { connection: connectionFromCode(b.code) }); throw new Error(b.code); }
    if (b.tab.id !== a.tabId) await updateAgent(a.id, { tabId: b.tab.id, connection: 'connected' });
    await chromeAdapter.focusTab(b.tab.id);
  },
  async executionQueue({ agentId }) { return (await fetchQueue(agentId)) || []; },
  async agentHub({ agentId }) { return await fetchHub(agentId); },
  async send({ agentId, command, liveConfirmed, unitId = null, executionRequestId = null }) {
    await storageGuard();
    const o = await getOrch();
    if (!unitId) {
      // A prepared task instruction must be sent as its task step (association + single-send record).
      const h = textHash(String(command || ''));
      const prepared = Object.values(o.state.tasks).find((t) => t.agentId === agentId && t.prepared && ['awaiting-operator', 'sending'].includes(t.status) && textHash(t.prepared) === h);
      if (prepared) throw new Error('task-step-not-associated');
      const r = await engine.submit(agentId, command, { liveConfirmed }, chromeAdapter);
      await autoContinue.onSubmission(agentId, r, { command, source: 'operator' }).catch(() => {});
      if (executionRequestId && r.status === 'verified') {
        const ag = await getAgent(agentId);
        await reportExecutionSent(executionRequestId, agentId, ag?.conversationId).catch(() => {});
      }
      return r;
    }
    // Task-associated send: claim the step (persisted 'sending') BEFORE the engine runs, so it cannot be
    // re-gated, reassigned, cancelled or prepared again while the submission is in progress.
    const u = o.state.tasks[unitId];
    if (!u) throw new Error('unknown-task');
    if (u.agentId !== agentId) { await log('command.rejected', `Instruction ${unitId} belongs to another agent`, { agentId, level: 'warn' }); throw new Error('wrong-task-association'); }
    if (u.status !== 'awaiting-operator') throw new Error('not-awaiting-send');
    await o.beginOperatorSend(unitId, agentId); // throws orchestration-paused when global/project/agent is paused
    let r;
    try {
      r = await engine.submit(agentId, command, { liveConfirmed }, chromeAdapter);
    } catch (e) {
      r = { status: 'unknown', code: 'script-error', message: String(e?.message || e) };
    }
    o.operatorSent(unitId, { agentId, outcome: r.status, commandHash: textHash(command), code: r.code || null });
    await log(`task.send.${r.status}`, `${unitId}: ${r.status}${r.code ? ` (${r.code})` : ''}`, { agentId, taskId: u.rootId, projectId: u.projectId, level: r.status === 'verified' ? 'info' : 'warn', audit: true });
    if (r.status === 'unknown') syncAvailability(await getAgent(agentId));
    await autoContinue.onSubmission(agentId, r, { command, source: 'operator' }).catch(() => {});
    runUpdateCheck('after-send');
    return { ...r, unitStatus: o.state.tasks[unitId]?.status };
  },
  async stop({ agentId }) {
    const r = engine.stop(agentId);
    if (!r.stopped) await log('operation.stop-ignored', r.reason === 'already-submitting' ? 'Stop requested after the single submission had started; it cannot be recalled' : 'Stop requested while idle', { agentId, level: 'warn' });
    return r;
  },
  async acknowledgeReview({ agentId }) {
    await updateAgent(agentId, { review: null });
    await log('review.acknowledged', 'Operator acknowledged the unknown outcome', { agentId });
    syncAvailability(await getAgent(agentId));
  },
  async setSettings({ patch }) {
    const allowed = {};
    if ('liveEnabled' in patch) allowed.liveEnabled = !!patch.liveEnabled;
    if ('armDelayMs' in patch) allowed.armDelayMs = Math.min(10_000, Math.max(500, Number(patch.armDelayMs) || 1500));
    const s = await patchSettings(allowed);
    if ('liveEnabled' in allowed) {
      await log('settings.changed', `Live ChatGPT submissions ${allowed.liveEnabled ? 'ENABLED' : 'disabled'}`, { level: allowed.liveEnabled ? 'warn' : 'info' });
      void autoContinue.onLiveSettingsChanged().catch(console.error);
    }
    return s;
  },
  // ----- Auto Continue -----
  async acStatus() { return autoContinue.snapshot(); },
  async acConfig({ agentId, patch }) {
    if (!(await getAgent(agentId))) throw new Error('agent-not-found');
    return autoContinue.setConfig(agentId, patch || {});
  },
  async acStart({ agentId }) { return autoContinue.start(agentId); },
  async acPause({ agentId }) { return autoContinue.pause(agentId); },
  async acResume({ agentId }) { return autoContinue.resume(agentId); },
  async acStop({ agentId }) {
    engine.stop(agentId); // also cancels a continuation still in its armed window
    return autoContinue.stop(agentId, 'operator');
  },
  async clearLog() { await clearLog(); },
  async openWorkspace() {
    await chrome.windows.create({ url: chrome.runtime.getURL('src/ui/sidepanel.html?view=workspace'), type: 'popup', width: 1440, height: 900 });
  },
  ...orchHandlers,
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Page observers may only deliver a readiness hint. They cannot invoke command handlers.
  if (msg?.type === HINT_TYPE) {
    if (sender.id !== chrome.runtime.id || !sender.tab) return false;
    Promise.resolve(readinessMonitor.onHint(msg, sender))
      .then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
    return true;
  }
  // Command handlers: only this extension's own pages.
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(`chrome-extension://${chrome.runtime.id}/`)) return false;
  maybeCheckUpdate('message'); // pages of ANY version (incl. ones served from newly deployed files) talk to this worker
  const h = Object.hasOwn(handlers, msg?.type) ? handlers[msg.type] : null;
  if (!h) return false;
  Promise.resolve()
    .then(() => h(msg))
    .then((data) => sendResponse({ ok: true, data }), (e) => sendResponse({ ok: false, error: String(e?.message || e) }));
  return true;
});
