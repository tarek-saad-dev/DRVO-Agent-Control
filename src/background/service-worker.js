// Service worker: message router + event-driven tab monitoring. No timers, no polling.
//
// Phase 02: one orchestration engine for every agent. Local mock agents are dispatched
// automatically (simulation); ChatGPT agents are operator-mediated — DRVO prepares and associates
// each instruction with its task, the operator confirms every live send (Phase 01 engine), and
// results / reviews are entered by the operator. ChatGPT output is never read.
import { autoContinueSendPolicy } from '../lib/auto-continue-policy.js';
import { classifyUrl, sameConversation, LIMITS, isLiveTarget, pagePathForUrl } from '../lib/policy.js';
import { assertChatProjectPair, visibleChatProject } from '../lib/chat-project.js';
import { validateProjectChatBinding } from '../lib/project-onboarding.js';
import { buildWorkflowSpec } from '../lib/workflow-setup.js';
import { getAgents, getAgent, addAgent, removeAgent, updateAgent, setAgentWorkspaceGroup, replaceConversation as replaceRegistryConversation } from '../lib/registry.js';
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
import { createConversationRecovery } from '../lib/conversation-recovery.js';
import { History, ChromeHistoryBackend, classifyRecord } from '../lib/history.js';
import * as engine from '../lib/engine.js';
import { startSync, recordEngineEvent, fetchContext, recordLog, fetchQueue, fetchHub, reportExecutionSent, bfetch, enqueue, cacheCapturedReply } from '../lib/sync.js';
import { chromeAdapter } from '../adapters/browser-adapter.js';
import { isReadyForNextPrompt } from '../lib/readiness.js';
import { HINT_TYPE, createReadinessMonitor, publishReadiness } from '../lib/readiness-monitor.js';
import { checkReloadReadiness, inspectDeployment, chromeDeps } from '../lib/updater.js';
import { HOLD_KEY, extensionUpdateJob, holdForVersion, updateIsIdle, shouldReopenWorkspace, openWorkspaceWindow, AUTO_UPDATE_KEY, AUTO_ATTEMPT_KEY, autoUpdateTarget } from '../lib/inline-update.js';
import { getUpdateNotice } from '../lib/update-notice.js';
import { createAutoContinue, rolloverText, ROLLOVER_REPLIES } from '../lib/auto-continue.js';
import { createAutoPilot, AUTOPILOT_LIMITS } from '../lib/auto-pilot.js';
import { createRelay } from '../lib/relay.js';
import { createTaskManager, DEFAULT_TASK_ID, normalizeLinks, normalizeWorker } from '../lib/agent-tasks.js';
import { agentPayload } from '../lib/sync.js';
import { pageAgent, selectorsForTarget } from '../adapters/page-agent.js';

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
const engineRecovery=engine.startRecovery();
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
  turnIdentity: id=>agentTasks.isSupervisor(id),
  onSample: (agentId, sample) => { autoContinue.onSample(agentId, sample); autoPilot.onSample(agentId, sample); void agentTasks.onSample(agentId, sample).catch(console.error); },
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
// Freebuff follows the same Auto Continue/Agent Loop rules as ChatGPT; the signed policy file
// is not modified, so the target is presented to it through this bounded helper.
const LIVE_CHAT_TYPES = ['chatgpt', 'freebuff', 'gemini'];
const chatTypeOf = (value) => (value === 'freebuff' || value === 'gemini' ? value : 'chatgpt');
const autoContinueLiveAgent = async (id) => {
  const a = await getAgent(id);
  return a && a.targetId !== 'chatgpt' && LIVE_CHAT_TYPES.includes(a.targetId) ? { ...a, targetId: 'chatgpt' } : a;
};
const autoContinuePolicy = autoContinueSendPolicy({
    getAgent: autoContinueLiveAgent, getSettings, checkStorage: storageGuard,
    canContinue: (agent) => supports(adapterForTarget(agent.targetId)?.id, 'unattendedSubmission'),
    submit: async (agentId, prompt, authorization) => {
      const r = await engine.submit(agentId, prompt, authorization, chromeAdapter);
      // Fresh sample after every verified Auto Continue send so readiness listeners (Auto Pilot)
      // observe the generation window instead of missing it between "engine busy" and "reply finished".
      if (r?.status === 'verified') void readinessMonitor.sampleNow(agentId).catch(() => {});
      return r;
    },
    afterSend: () => runUpdateCheck('after-send'),
    liveIntervalMs: LIMITS.liveMinIntervalMs,
});
const autoContinue = createAutoContinue({
  runtimeVersion: chrome.runtime.getManifest().version,
  getAgent: autoContinueLiveAgent,
  modeFor: (agent) => (supports(adapterForTarget(agent.targetId)?.id, 'unattendedSubmission') ? 'continue' : 'prepare'),
  ...autoContinuePolicy,
  resample: (agentId) => readinessMonitor.sampleNow(agentId),
  // v0.2.9: the conversation is full → copy its last replies into a new chat and follow it.
  rollover: async (agentId, prompt) => {
    await storageGuard();
    const ctx = await fetchContext(agentId); // stored memory from the local database (null if the backend is down)
    const r = await engine.rollover(agentId, { maxReplies: ROLLOVER_REPLIES, carriedDraft: prompt, buildText: (replies) => rolloverText(replies, prompt, ctx) }, chromeAdapter);
    if (r.status === 'verified') await syncReadiness(await getAgent(agentId));
    return r;
  },
  settleMs: (agent) => (LIVE_CHAT_TYPES.includes(agent?.targetId) ? 4000 : 700),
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

// ---------- Auto Pilot: bounded unattended mission loop for ChatGPT agents. The orchestrator
// decides every step; Auto Pilot only sends prepared packet units and feeds captured replies
// back as supervision packets. Same engine guards as every other send ----------
const AUTOPILOT_CONFIG_KEY = 'autoPilot';      // local: per-agent { enabled, maxSteps }
const AUTOPILOT_STATE_KEY = 'autoPilotState';  // session: cycle/retry state (survives worker restarts)
const REPLIES_KEY = 'agentReplies';            // local: bounded per-agent reply store (last N per agent)

async function captureLastReply(agentId, afterUserTurnId) {
  const agent = await getAgent(agentId);
  if (!agent) return afterUserTurnId === undefined ? null : {code:'agent-not-found'};
  const bound = await resolveBinding(agent, chromeAdapter);
  if (!bound.ok) return afterUserTurnId === undefined ? null : {code:bound.code};
  const url = new URL(bound.canonicalUrl);
  const out = await chromeAdapter.runInTab(bound.tab.id, pageAgent, ['capture', {
    expectedPath: pagePathForUrl(bound.canonicalUrl), expectedOrigin: url.origin, selectors: selectorsForTarget(agent.targetId),
    maxChars: AUTOPILOT_LIMITS.replyMaxChars,
    ...(afterUserTurnId === undefined ? {} : { afterUserTurnId, waitForReplyMs:12000 }),
  }]);
  return out?.status === 'ok' && typeof out.text === 'string' && out.text.trim()
    ? { text: out.text, turnKey: out.turnKey || null, truncated: !!out.truncated, ...(out.originalChars?{originalChars:out.originalChars}:{}), ...(afterUserTurnId === undefined ? {} : { afterUserTurnId: out.afterUserTurnId }) } : afterUserTurnId === undefined ? null : {code:out?.code||'no-replies-found'};
}

async function queueCapturedReply(agentId,entry) {
  if(entry.synced)return;
  const agent=await getAgent(agentId);
  if(!entry.conversationId || !entry.turnKey || !agent || agent.conversationId!==entry.conversationId)throw Error('reply-binding-changed');
  const queued=await enqueue('agent.reply',{
    agentId,conversationId:entry.conversationId,conversationUrl:agent.conversationUrl||null,
    projectId:entry.projectId||agent.projectId||null,rootId:entry.rootId||null,unitId:entry.unitId||null,
    turnKey:entry.turnKey,instructionHash:entry.instructionHash||null,packetStatus:entry.packetStatus||null,
    fromAgentId:entry.fromAgentId||null,content:entry.text,truncated:!!entry.truncated,at:entry.at||Date.now()
  },`reply:${entry.conversationId}:${entry.turnKey}`);
  if(!queued)throw Error('reply-sync-queue-failed');
}
async function storeReply(agentId,entry){
  await cacheCapturedReply(agentId,entry);
  await queueCapturedReply(agentId,entry);
}

const autoPilot = createAutoPilot({
  getAgent,
  getAgents,
  getOrch,
  isAcActive: async (agentId) => {
    const snap = await autoContinue.snapshot();
    const r = snap?.runs?.[agentId];
    return !!r && ['running', 'paused'].includes(r.status);
  },
  isBusy: engine.isBusy,
  resample: (agentId) => readinessMonitor.sampleNow(agentId),
  settleMs: (agent) => (LIVE_CHAT_TYPES.includes(agent?.targetId) ? 4000 : 700),
  capture: captureLastReply,
  // The orchestrator is the only router: Auto Pilot sends the unit the engine prepared and
  // feeds the captured reply back through operatorPacket — never peer-to-peer forwarding.
  sendUnit: async (unitId) => {
    await storageGuard();
    const o = await getOrch();
    const u = o.state.tasks[unitId];
    if (!u?.prepared) return { status: 'failed', code: 'no-prepared-instruction' };
    // Internal Auto Pilot authorization (explicit per-agent opt-in); every other guard applies.
    return dispatchUnitSend({ agentId: u.agentId, unitId, command: u.prepared, preparedText: u.prepared, liveConfirmed: true, source: 'autopilot' });
  },
  packetResult: async (unitId, raw) => {
    const o = await getOrch();
    const status = o.operatorPacket(unitId, raw);
    await o.flush({ required: true }).catch(() => {});
    return status;
  },
  ensureReplyQueued: queueCapturedReply,
  readStoredReplies: async (agentId) => ((await chrome.storage.local.get(REPLIES_KEY))[REPLIES_KEY] || {})[agentId] || [],
  storeReply: async (agentId, entry) => {
    await storeReply(agentId, entry);
    await log('autopilot.reply-captured', `Reply stored (${entry.text.length} chars${entry.truncated ? ', TRUNCATED at capture bound' : ''}${entry.unitId ? `, unit ${entry.unitId}` : ''})`, { agentId });
  },
  log: (event, msg, opts) => log(event, msg, opts),
  store: {
    loadConfig: async () => (await chrome.storage.local.get(AUTOPILOT_CONFIG_KEY))[AUTOPILOT_CONFIG_KEY] || {},
    saveConfig: (c) => chrome.storage.local.set({ [AUTOPILOT_CONFIG_KEY]: c }),
    loadState: async () => (await chrome.storage.session.get(AUTOPILOT_STATE_KEY))[AUTOPILOT_STATE_KEY] || {},
    saveState: (s) => chrome.storage.session.set({ [AUTOPILOT_STATE_KEY]: s }),
  },
});
autoPilot.ready().then(() => autoPilot.kick()).catch(console.error);

// Agent Loop: one supervisor and independent worker conversations.
// Existing Auto Continue and Task Management retain ownership of their own agents.
const RELAY_KEY = 'agentLoop.v2';
const LEGACY_RELAY_KEY = 'agentLoop';
// Reserve only the selected agents during setup; ordinary sends remain concurrent
// so the existing command engine rejects duplicate in-flight requests.
const relayPreparing = new Set();
const pendingOperatorSends = new Map();
// Native CLI workers (OpenCode, Kilo, Claude) run through the existing local backend. The relay attempt
// id is also the backend job id (idempotency key), so a restart can only recover the same job.
const CLI_PROVIDERS = ['opencode','kilo','claude'];
const CLI_MODELS = {opencode:'opencode/deepseek-v4.1-flash-free',kilo:'kilo/upstage/solar-mini-4-5-free',claude:'sonnet'};
const CLI_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;
const opencodeStarts = new Map();
function isCliProvider(value){return CLI_PROVIDERS.includes(value);}
function cliProvider(peer){for(const value of [peer?.provider,peer?.targetId,peer?.type])if(isCliProvider(value))return value;return 'opencode';}
function isOpenCodePeer(peer){return isCliProvider(peer?.targetId)||isCliProvider(peer?.type);}
function isCliEntry(entry){return entry&&typeof entry==='object'&&isCliProvider(entry.type);}
function cliDescriptor(entry={}){
  const provider=isCliProvider(entry.type)?entry.type:'opencode';
  const projectDir=typeof entry.projectDir==='string'?entry.projectDir.trim():'';
  if(!projectDir)throw Error('Choose a project directory for each CLI worker.');
  const sessionId=typeof entry.sessionId==='string'&&entry.sessionId.trim()?entry.sessionId.trim():null;
  let model=CLI_MODELS[provider];
  if(entry.model!==undefined){
    if(typeof entry.model!=='string'||!CLI_MODEL.test(entry.model.trim()))throw Error('Enter a valid model for each CLI worker.');
    model=entry.model.trim();
  }
  // Keep one stable Worker identity per row so its worktree/branch is reused across runs.
  const requested=typeof entry.workerId==='string'?entry.workerId.trim():'';
  const id=/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(requested)?requested:crypto.randomUUID();
  return {type:provider,targetId:provider,provider,id,workerId:id,conversationId:provider+':'+id,url:provider+'://worker/'+id,
    model,projectDir,sessionId};
}
function supervisorLinkEntry(peer){
  if(isOpenCodePeer(peer)){
    const provider=cliProvider(peer),sessionId=peer.lastJob?.sessionId||peer.sessionId||null;
    return {type:provider,projectDir:peer.projectDir||'',model:peer.model||CLI_MODELS[provider],...(sessionId?{sessionId}:{}),...(peer.id?{workerId:peer.id}:{})};
  }
  return {type:chatTypeOf(peer?.targetId),url:peer?.url||''};
}
function supervisorTeamInput(supervisor,supervisorUrl){
  if(isCliEntry(supervisor))return supervisor;
  if(supervisor&&typeof supervisor==='object'&&supervisor.url!==undefined)return String(supervisor.url||'');
  return String(supervisorUrl||'');
}
function supervisorLink(supervisor,supervisorUrl){
  if(isCliEntry(supervisor))return normalizeWorker(supervisor);
  if(supervisor&&typeof supervisor==='object'&&supervisor.url!==undefined)return normalizeWorker(supervisor);
  const url=String(supervisorUrl||'');
  return normalizeWorker({type:chatTypeOf(classifyUrl(url).targetId),url});
}
async function opencodeRequest(path,options={}){
  const r=await bfetch(path,{...options,headers:{'Content-Type':'application/json',...(options.headers||{})}});
  if(!r.ok){
    let code='cli-backend-'+r.status;
    try{const body=await r.json();if(typeof body?.error==='string')code=body.error;}catch{}
    throw Object.assign(new Error(code),{status:r.status});
  }
  return r.json();
}
async function opencodeStart(peer,prompt,attemptId){
  const start=(async()=>{
    const provider=cliProvider(peer);
    const body={attemptId,prompt,model:peer.model||CLI_MODELS[provider]};
    if(peer.id)body.workerId=peer.id;
    if(peer.projectDir)body.projectDir=peer.projectDir;
    const sessionId=peer.lastJob?.sessionId||peer.sessionId||null;
    if(sessionId)body.sessionId=sessionId;
    let job;
    try{job=await opencodeRequest('/'+provider+'/jobs',{method:'POST',body:JSON.stringify(body)});}
    catch(error){
      if(error?.status===400||error?.status===409)return {status:'failed',code:error.message};
      throw error;
    }
    if(job?.status==='running'||job?.status==='completed')return {status:'accepted',jobId:job.id};
    return {status:'failed',code:job?.error||job?.status||provider+'-start-failed'};
  })();
  opencodeStarts.set(attemptId,start);
  try{return await start;}finally{if(opencodeStarts.get(attemptId)===start)opencodeStarts.delete(attemptId);}
}
async function opencodeAwait(peer,jobId){
  const provider=cliProvider(peer);
  for(;;){
    if(!agentTasks.ownsActive(peer.id))return {status:'cancelled'};
    const job=await opencodeRequest('/'+provider+'/jobs/'+encodeURIComponent(jobId)+'?wait=25000',{cache:'no-store'});
    if(job?.status!=='running')return job;
    if(!agentTasks.ownsActive(peer.id))return {status:'cancelled'};
  }
}
async function opencodeCancel(peer){
  const provider=cliProvider(peer);
  const id=peer.phase==='sending'?(peer.attemptId||peer.jobId):(peer.jobId||peer.submittedUserTurnId||peer.attemptId);
  if(!id)return;
  const pending=opencodeStarts.get(id);
  if(pending)await pending.catch(()=>{});
  try{await bfetch('/'+provider+'/jobs/'+encodeURIComponent(id)+'/cancel',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});}catch{}
}
async function opencodeRecover(peer,attemptId){
  try{
    const r=await bfetch('/'+cliProvider(peer)+'/jobs/'+encodeURIComponent(attemptId),{cache:'no-store'});
    if(r.status===404||!r.ok)return null;
    return await r.json();
  }catch{return null;}
}
async function cleanupCliWorktrees(workers){
  const list=Array.isArray(workers)?workers:[];
  for(const provider of CLI_PROVIDERS){
    const keep=list.filter(p=>isOpenCodePeer(p)&&cliProvider(p)===provider&&p?.id).map(p=>p.id);
    try{await opencodeRequest('/'+provider+'/worktrees/cleanup',{method:'POST',body:JSON.stringify({keep})});}catch{}
  }
}
async function storeRelayReply(agentId,entry){
  // CLI workers are synthetic lanes with no registry agent or SQL outbox row. The complete
  // reply, session id, tokens and cost live in the backend's durable job receipt; the relay
  // checkpoint keeps the job id and metadata. Never queue it as a fake agent reply.
  if(entry?.openCode&&/^(?:opencode|kilo|claude):/.test(String(entry.conversationId||'')))return;
  await storeReply(agentId,entry);
}
function hasOpenTask(o,id){
  return Object.values(o.state.tasks).some(t=>t.id===t.rootId && (t.agentId===id||t.supervisorId===id) &&
    !['accepted','cancelled'].includes(o.rootStatus(t.id)));
}
async function relayConflict(id){
  const {runs}=await autoContinue.snapshot();
  return ['running','paused'].includes(runs[id]?.status)||engine.isBusy(id)||pendingOperatorSends.has(id)||hasOpenTask(await getOrch(),id);
}
const TASKS_KEY = 'agentLoop.tasks.v1';
const TASK_RUN_PREFIX = 'agentLoop.run.';
const taskStore = {
  load: async () => (await chrome.storage.local.get(TASKS_KEY))[TASKS_KEY] || null,
  save: async state => { await chrome.storage.local.set({ [TASKS_KEY]: state }); },
  loadRun: async taskId => (await chrome.storage.local.get(TASK_RUN_PREFIX + taskId))[TASK_RUN_PREFIX + taskId] || null,
  saveRun: async (taskId, run) => {
    await chrome.storage.local.set({ [TASK_RUN_PREFIX + taskId]: run });
    // Keep the legacy single-loop key in sync for rollback copies and older views.
    if (taskId === DEFAULT_TASK_ID) await chrome.storage.local.set({ [RELAY_KEY]: run });
  },
  removeRun: async taskId => {
    await chrome.storage.local.remove(TASK_RUN_PREFIX + taskId);
    if (taskId === DEFAULT_TASK_ID) await chrome.storage.local.remove(RELAY_KEY);
  },
  loadLegacy: async () => {
    const local = await chrome.storage.local.get([LEGACY_RELAY_KEY, RELAY_KEY, 'agentLoop.links']);
    const session = await chrome.storage.session.get(LEGACY_RELAY_KEY);
    const run = local[RELAY_KEY] || session[LEGACY_RELAY_KEY] || null;
    const links = local['agentLoop.links'] || null;
    return (run || links) ? { run, links } : null;
  },
  saveLegacyLinks: async links => {
    await chrome.storage.local.set({ 'agentLoop.links': links });
    await chrome.storage.session.remove(LEGACY_RELAY_KEY);
  },
};
function createTaskRelay({ taskId, load, save, log: taskLog }) {
  const relay = createRelay({
  load,
  save,
  agent:getAgent,
  check:async(r,peer,a)=>{
    if(await currentUpdateHold()||inlineUpdateAction)return 'update-pending';
    if(isCliProvider(a.targetId))return null;
    if(await relayConflict(peer.id))return 'agent-used-by-another-workflow';
    if(isLiveTarget(a.targetId)&&!(await getSettings()).liveEnabled)return 'live-disabled';
    const b=await resolveBinding(a,chromeAdapter);
    if(b.ok&&!sameConversation(b.canonicalUrl,peer.url))return 'binding-changed';
    return b.ok?null:b.code==='tab-loading'?null:b.code;
  },
  gate:async a=>{
    if(!isLiveTarget(a.targetId))return {};
    const waitMs=LIMITS.liveMinIntervalMs-(Date.now()-(a.lastLiveSubmitAt||0));
    return waitMs>0?{reason:'live-rate-limited',waitMs}:{};
  },
  newAttemptId:()=>crypto.randomUUID(),
  recoverVerified:async(peer,attemptId)=>{
    await engineRecovery;
    const a=await getAgent(peer.id);
    if(!a||a.review||a.conversationId!==peer.conversationId||a.targetId!==peer.targetId||a.lastAction?.type!=='submitted')return null;
    const entries=(await chrome.storage.local.get('log')).log||[];
    const receipt=entries.findLast(x=>x.event==='submission.verified'&&x.agentId===peer.id&&x.data?.relayAttemptId===attemptId);
    return receipt?.data?.submittedUserTurnId?receipt.data:null;
  },
  send:async(id,command,attemptId)=>{
    await storageGuard();
    if(!relay.owns(id)||!relay.canSend(id))return {status:'stopped',code:'operator'};
    const a=await getAgent(id);
    if(!a||a.review||await relayConflict(id))return {status:'rejected',code:'agent-used-by-another-workflow'};
    const adapter=adapterForTarget(a.targetId);
    if(!['unattendedSubmission','readResponse','agentCommunication'].every(c=>supports(adapter?.id,c)))return {status:'rejected',code:'capability-changed'};
    if(isLiveTarget(a.targetId)&&!(await getSettings()).liveEnabled)return {status:'rejected',code:'live-disabled'};
    if(await currentUpdateHold()||inlineUpdateAction)return {status:'rejected',code:'update-pending'};
    if(!relay.owns(id)||!relay.canSend(id))return {status:'stopped',code:'operator'};
    // Same engine, same verification and long-message bound; never flatten a reply.
    return engine.submit(id,command,{liveConfirmed:true,preparedMission:true,relayPaste:true,relayAttemptId:attemptId},chromeAdapter);
  },
  reconnect:async(peer,stillActive)=>{
    if(!stillActive()||engine.isBusy(peer.id))return false;
    const a=await getAgent(peer.id);
    if(!a||a.review||a.conversationId!==peer.conversationId||a.targetId!==peer.targetId||!sameConversation(a.conversationUrl,peer.url))return false;
    if(isLiveTarget(a.targetId)&&!(await getSettings()).liveEnabled)return false;
    if(!stillActive())return false;
    await restoreAgentTab(peer.id,{activate:false,stillActive});return stillActive();
  },
  sample:id=>readinessMonitor.sampleNow(id),
  capture:(id,afterUserTurnId)=>captureLastReply(id,afterUserTurnId),
  seenReply:async(peer,turnKey)=>(((await chrome.storage.local.get(REPLIES_KEY))[REPLIES_KEY]||{})[peer.id]||[])
    .some(r=>r.conversationId===peer.conversationId&&r.turnKey===turnKey),
  storeReply:storeRelayReply,
  cancelSend:id=>engine.stop(id),
  opencodeStart,
  opencodeAwait,
  opencodeCancel,
  opencodeRecover,
  log: (event, msg) => taskLog(event, msg),
  settleMs:4000,
  });
  return relay;
}
const agentTasks = createTaskManager({
  store: taskStore,
  relayFactory: createTaskRelay,
  log: (event, msg) => log(event, msg),
});
agentTasks.ready().then(async()=>{
  for(const snap of agentTasks.snapshots()){
    if(snap.status!=='running')continue;
    for(const peer of [snap.supervisor,...snap.workers]){
      if(isOpenCodePeer(peer))continue;
      const a=await getAgent(peer.id);
      const tab=a&&await chromeAdapter.getTab(a.tabId);
      if(a&&(!tab||!sameConversation(tab.pendingUrl||tab.url||'',peer.url)))await updateAgent(a.id,{connection:'tab-closed'});
    }
  }
  await readinessMonitor.sync();await agentTasks.kickAll();
}).catch(console.error);

async function assertRelayFree(id){
  await agentTasks.ready();
  if(relayPreparing.has(id)||agentTasks.owns(id))throw Error('Stop Agent Loop before using this conversation in another workflow.');
}
async function prepareRelayTeam(supervisor,workerUrls,existingSupervisor=null){
  if(!Array.isArray(workerUrls)||!workerUrls.length)throw Error('Enter at least one worker conversation link.');
  const supEntry=isCliEntry(supervisor)
    ?{opencode:true,descriptor:cliDescriptor(supervisor),supervisor:true}
    :{opencode:false,u:classifyUrl(typeof supervisor==='object'?String(supervisor?.url||''):String(supervisor||'')),supervisor:true};
  const entries=workerUrls.map(entry=>{
    if(isCliEntry(entry))return {opencode:true,descriptor:cliDescriptor(entry)};
    const raw=typeof entry==='object'?entry?.url:entry;
    return {opencode:false,u:classifyUrl(String(raw||''))};
  });
  if((!supEntry.opencode&&!supEntry.u.ok)||entries.some(e=>!e.opencode&&!e.u.ok))throw Error('Enter valid conversation links.');
  const urls=[...(supEntry.opencode?[]:[supEntry.u]),...entries.filter(e=>!e.opencode).map(e=>e.u)];
  if(urls.some((u,i)=>urls.slice(0,i).some(v=>sameConversation(v,u))))throw Error('Choose distinct conversations.');
  const family=u=>LIVE_CHAT_TYPES.includes(u.targetId)?'live-web':u.targetId;
  if(urls.length&&urls.some(u=>family(u)!==family(urls[0])))throw Error('All chats must use the same supported adapter.');
  if(!supEntry.opencode)for(const u of urls.slice(1))assertChatProjectPair(urls[0].canonicalUrl,u.canonicalUrl);
  if(urls.some(u=>isLiveTarget(u.targetId))&&!(await getSettings()).liveEnabled)throw Error('Enable Live sends in Settings first.');
  const registry=await getAgents(), peers=[];
  const allEntries=[supEntry,...entries];
  let chatCount=0;
  // Validate the team and existing ownership before registering anything.
  for(const entry of (existingSupervisor?allEntries.slice(1):allEntries)){
    if(entry.opencode)continue;
    const u=entry.u;
    const adapter=adapterForTarget(u.targetId);
    if(!['unattendedSubmission','readResponse','agentCommunication'].every(c=>supports(adapter?.id,c)))throw Error('Unsupported conversation adapter.');
    if(!(await chromeAdapter.hasPermission(u.canonicalUrl)))throw Error('Grant site access in Settings first.');
    const reg=registry.find(a=>sameConversation(a.conversationUrl,u));
    if(reg&&agentTasks.owns(reg.id))throw Error('Conversation already belongs to Agent Loop.');
    if(reg)relayPreparing.add(reg.id);
    if(reg&&(reg.review||await relayConflict(reg.id)))throw Error('A selected chat has an active task, Auto Continue run or needs review.');
    const tabs=await chromeAdapter.findTabsByCanonicalUrl(u.canonicalUrl);
    if(tabs.length>1)throw Error('Close duplicate tabs for the selected conversation.');
    const name=!existingSupervisor&&entry.supervisor?'Loop Supervisor':'Loop Worker';
    chatCount++;
    peers.push({entry,u,reg,tab:tabs[0]||null,name});
  }
  const built=new Map();
  for(const peer of peers){
    const {entry,u,reg,tab:found}=peer;
    let tab=found;
    if(!tab)tab=await chromeAdapter.openConversation(u.canonicalUrl);
    if(!tab||!sameConversation(tab.pendingUrl||tab.url||'',u))throw Error('Could not open the exact conversation.');
    if(tab.discarded||tab.frozen)throw Error('Open the discarded or frozen conversation first.');
    const actual=classifyUrl(tab.url||tab.pendingUrl||'');
    const loading=tab.status!=='complete'||!sameConversation(tab.url||'',u);
    let a=reg||await addAgent({name:peer.name,project:'Agent Loop',
      environment:'Test',url:u.canonicalUrl,tabId:tab.id,source:'agent-loop'});
    relayPreparing.add(a.id);
    if(await relayConflict(a.id))throw Error('A selected chat has an active task or submission.');
    a=await updateAgent(a.id,{tabId:tab.id,conversationUrl:sameConversation(actual,u)?actual.canonicalUrl:u.canonicalUrl,
      connection:loading?'tab-loading':'connected'});
    if(loading)await finishRecoveredTab(a);else await syncReadiness(a);
    // Same SQL outbox; enqueue the parent before any captured reply.
    a=await getAgent(a.id);
    if(!await enqueue('agent.upsert',agentPayload(a),'relay-agent:'+a.id+':'+crypto.randomUUID()))throw Error('agent-sync-queue-failed');
    built.set(entry,{id:a.id,conversationId:a.conversationId,targetId:a.targetId,url:a.conversationUrl});
  }
  const result=existingSupervisor?[existingSupervisor]:[];
  for(const entry of (existingSupervisor?entries:allEntries)){
    if(entry.opencode)result.push({...entry.descriptor});
    else result.push(built.get(entry));
  }
  for(const peer of result.slice(1))if(!isOpenCodePeer(peer)&&!isOpenCodePeer(result[0]))assertChatProjectPair(result[0].url,peer.url);
  if(!existingSupervisor)await cleanupCliWorktrees(result);
  return result;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.agents) return;
  const before = new Map((changes.agents.oldValue || []).map((a) => [a.id, a]));
  const after = new Map((changes.agents.newValue || []).map((a) => [a.id, a]));
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const x = before.get(id); const y = after.get(id);
    if (!x || !y || x.tabId !== y.tabId || x.conversationId !== y.conversationId || x.connection !== y.connection || !!x.review !== !!y.review) {
      autoContinue.onAgentChanged(id).catch(() => {});
      agentTasks.onAgentChanged(id).catch(() => {});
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
        if (a.tabId !== tabId) continue;
        if (a.connection === 'tab-loading') await finishRecoveredTab(a);
        else if (a.connection === 'connected') await readinessMonitor.attach(a);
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
const ORCH_LOGGED = /^(run\.|session\.|mission\.|supervisor\.|project\.(paused|resumed|added)|context\.restored|criteria\.|contract\.|conflict\.|comm\.|agent\.(added|retired|updated)|task\.(created|completed|failed|needs-review|cancelled|duplicate-rejected|blocked|awaiting-approval|awaiting-operator|accepted|operator-result|blocker-|cancel-requested|send-not-completed|continuation-limit))/;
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
  queueMicrotask(async () => {
    publishQueued = false;
    await chrome.storage.session.set({ orchestrator: orch ? workspaceStatus(orch) : null });
    // Any orchestration mutation may have prepared a packet unit for an Auto Pilot agent
    // (task created, result recorded, review queued, round dispatched). Kick is idempotent
    // and guarded; coalescing keeps it to one scan per event burst.
    void autoPilot.kick().catch(() => {});
  });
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
getOrch().then(() => recordDeployHealth()).then(() => runUpdateCheck('startup')).then(() => automaticUpdateTick()).catch(() => {});

// ---------- self-update from the stable installation folder (see lib/updater.js) ----------
async function isIdleForUpdate() {
  const o = await getOrch();
  const { runs } = await autoContinue.snapshot();
  const { inflight = {} } = await chrome.storage.local.get('inflight');
  await agentTasks.ready();
  return !agentTasks.active() && !o.inflight.size && updateIsIdle({ engineBusy: engine.anyBusy(), orch: o.state, runs, inflight });
}

// Serialize only the commands that can acquire a mission/Auto Continue agent.
let missionModeTail = Promise.resolve();
const missionModeCommands = new Set(['createTask','updateTask','acStart','acResume','bindProjectChat','prepareWorkflow','relayStart','relayAddWorkers','agentTaskStart','agentTaskAddWorkers','assignAgent','replaceConversation','removeAgent']);
function withMissionMode(fn) {
  const next = missionModeTail.then(fn);
  missionModeTail = next.catch(()=>{});
  return next;
}
function hasActiveMission(o, agentId) {
  return Object.values(o.state.tasks).some(r=>r.id===r.rootId && r.mission &&
    (r.agentId===agentId || r.supervisorId===agentId) && !['accepted','cancelled'].includes(o.rootStatus(r.id)));
}
async function requireIdleAutoContinue(ids) {
  const {runs}=await autoContinue.snapshot();
  for(const id of new Set(ids.filter(Boolean))) {
    await assertRelayFree(id);
    if(['running','paused'].includes(runs[id]?.status) || engine.isBusy(id)) throw new Error('Stop Auto Continue and finish any in-flight command before using this agent in a supervised mission.');
  }
}
async function requireNoMission(agentId) {
  await assertRelayFree(agentId);
  if(hasActiveMission(await getOrch(),agentId)) throw new Error('This agent has an active supervised mission. Complete or cancel it before starting Auto Continue.');
}
let inlineUpdateAction = false, pendingMutations = 0;
const updateReads = new Set(['relayStatus','agentTasksList','agentTaskGet','inlineUpdateStatus','inlineUpdateStart','inlineUpdateReload','automaticUpdateTick','deployStatus','checkUpdate','orchStatus','acStatus','autoPilotStatus','autoPilotReplies','isReadyForNextPrompt','refreshReadiness','executionQueue','agentHub','storageStats','historyStats','historyQuery']);
const runningVersion = () => chrome.runtime.getManifest().version;
async function currentUpdateHold() {
  return holdForVersion((await chrome.storage.local.get(HOLD_KEY))[HOLD_KEY], runningVersion());
}
async function inlineUpdateStatus() {
  let hold = await currentUpdateHold();
  let job = null;
  try { job = await extensionUpdateJob(); } catch { /* leave an uncertain hold intact */ }
  const matchingJob = hold && job?.id === hold.id;
  // Do not read a partially written deployment while the updater is active.
  if (hold && (!matchingJob || !['done','failed'].includes(job.state))) {
    return { hold: true, job: matchingJob ? job : null, deployment: null, idle: false };
  }
  const deployment = await runUpdateCheck('inline-status');
  // A completed no-op or failed job can release the lock only after verifying the current package.
  // Unknown/lost receipts never trigger another install.
  if (matchingJob && ['done','failed'].includes(job.state) && deployment.state === 'current') {
    const verified = await inspectDeployment({ ...chromeDeps(), verifyCurrent: true });
    if (verified.state === 'current' && verified.files) {
      await chrome.storage.local.remove(HOLD_KEY);
      hold = null;
    }
  }
  return { hold: !!hold, job, deployment, idle: !inlineUpdateAction && pendingMutations === 0 && await isIdleForUpdate() };
}
async function startInlineUpdate(command, automaticTarget = null) {
  if (!['install','rollback'].includes(command) || inlineUpdateAction || pendingMutations) throw Error('Update or another action is busy.');
  inlineUpdateAction = true;
  try {
    if (await currentUpdateHold()) throw Error('An earlier update must be checked before starting another.');
    if (pendingMutations || !await isIdleForUpdate()) throw Error('Stop active/paused agent runs and finish submissions first.');
    const disk = await inspectDeployment(chromeDeps());
    if (disk.state !== 'current') throw Error('Finish or repair the staged update first.');
    const id = crypto.randomUUID();
    const change = { [HOLD_KEY]: { id, version: runningVersion(), ...(automaticTarget ? { automaticTarget } : {}) } };
    if (automaticTarget) change[AUTO_ATTEMPT_KEY] = { target: automaticTarget, at: Date.now() };
    if (command === 'rollback') change[AUTO_UPDATE_KEY] = false;
    await chrome.storage.local.set(change);
    // The hold is persisted before the request. It survives worker suspension and lost replies.
    // A lost receipt is checked via GET, never replayed.
    return await extensionUpdateJob({ id, command, chromeIdle: true });
  } finally { inlineUpdateAction = false; }
}
async function reloadInlineUpdate() {
  if (inlineUpdateAction || pendingMutations) throw Error('Another action is busy.');
  inlineUpdateAction = true;
  try {
    const hold = await currentUpdateHold();
    if (hold) {
      const job = await extensionUpdateJob();
      if (job.id !== hold.id || job.state !== 'done') throw Error('Update job is not verified complete.');
    }
    const result = await runUpdateCheck('inline-reload');
    if (result.state !== 'reload-required' || !await isIdleForUpdate() || pendingMutations) throw Error('No verified idle update ready to reload.');
    // Record the explicit Apply intent before the old worker/window disappears.
    // The new worker consumes it only after deployment health succeeds.
    await chrome.storage.local.set({
      ...(!hold ? { [HOLD_KEY]: { id: 'external-staged', version: runningVersion() } } : {}),
      deployPending: { from: result.running, to: result.deployed, at: Date.now(), reopenWorkspace:true, reopenAt:Date.now() },
    });
    chrome.runtime.reload();
    return { requested: true };
  } finally { inlineUpdateAction = false; }
}

let automaticUpdate = null, lastAutomaticCheck = 0;
async function automaticUpdateTick({ui = false} = {}) {
  if(automaticUpdate || inlineUpdateAction || pendingMutations) return;
  // A visible UI checks drafts before requesting maintenance. Background events
  // may only update when no extension document is open. Multiple windows defer.
  automaticUpdate=(async()=>{
    const state=await chrome.storage.local.get([AUTO_UPDATE_KEY,AUTO_ATTEMPT_KEY]);
    if(state[AUTO_UPDATE_KEY]===false)return;
    const contexts=await chrome.runtime.getContexts({contextTypes:['TAB','POPUP','SIDE_PANEL']});
    if(contexts.length>(ui?1:0))return;
    if(!await isIdleForUpdate())return;
    const hold=await currentUpdateHold();
    if(hold){
      if(!hold.automaticTarget)return;
      const job=await extensionUpdateJob();
      if(job.id!==hold.id||!['done','failed'].includes(job.state))return;
      const local=await inlineUpdateStatus();
      if(job.state==='done'&&local.deployment?.state==='reload-required'&&local.idle){
        const notice=await getUpdateNotice();
        if(local.deployment.deployed===hold.automaticTarget &&
           notice?.extension?.installed===local.deployment.deployed &&
           notice.latest==='v'+local.deployment.deployed &&
           notice.extension.available===local.deployment.deployed &&
           autoUpdateTarget({latest:notice.latest,extension:{installed:runningVersion(),available:notice.extension.available,update:true}},runningVersion(),null)){
          const views=await chrome.runtime.getContexts({contextTypes:['TAB','POPUP','SIDE_PANEL']});
          if(views.length<=(ui?1:0))await reloadInlineUpdate();
        }
      }
      return; // no retry after uncertain or failed job
    }
    if(Date.now()-lastAutomaticCheck<60_000)return;
    const {backendToken}=await chrome.storage.local.get('backendToken');
    if(typeof backendToken!=='string'||backendToken.length<32)return;
    lastAutomaticCheck=Date.now();
    const notice=await getUpdateNotice();
    const target=autoUpdateTarget(notice,runningVersion(),state[AUTO_ATTEMPT_KEY]);
    if(!target)return;
    const views=await chrome.runtime.getContexts({contextTypes:['TAB','POPUP','SIDE_PANEL']});
    if(views.length>(ui?1:0))return;
    await startInlineUpdate('install',target);
  })().catch(()=>{}).finally(()=>{automaticUpdate=null;});
  return automaticUpdate;
}

let updateCheck = null;
let lastEventCheck = 0;
/** Cheap (reads two local files); throttled; event-driven — no timers or polling. */
function maybeCheckUpdate(trigger) {
  if (Date.now() - lastEventCheck < 5_000) return;
  lastEventCheck = Date.now();
  currentUpdateHold().then(hold => { if (!hold && !inlineUpdateAction) return runUpdateCheck(trigger); }).catch(() => {});
  void automaticUpdateTick();
}
function runUpdateCheck(trigger) {
  updateCheck ||= (async () => {
    try {
      await chrome.storage.session.set({ updateCheckStarted: { trigger, at: Date.now() } });
      const r = await checkReloadReadiness({ ...chromeDeps(), isIdle: isIdleForUpdate });
      if (r.state === 'reload-required') {
        const { deployPending } = await chrome.storage.local.get('deployPending');
        if (deployPending?.to !== r.deployed) {
          await chrome.storage.local.set({ deployPending: { from: r.running, to: r.deployed, at: Date.now() } });
          await log('update.staged', 'Update verified. Reload DRVO from the Chrome Extensions page when idle.', { audit: true });
        }
      }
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

/** After an operator reload: confirm the new version runs with its data (health record, audit). */
async function recordDeployHealth() {
  const { deployPending, [HOLD_KEY]: hold } = await chrome.storage.local.get(['deployPending', HOLD_KEY]);
  const running = chrome.runtime.getManifest().version;
  const deps = chromeDeps();
  const insp = await inspectDeployment({ ...deps, verifyCurrent: !!deployPending });
  const deployRec = await deps.read('deploy.json').then((b) => (b ? JSON.parse(new TextDecoder().decode(b)) : null)).catch(() => null);
  await chrome.storage.session.set({ deployInfo: { running, mode: deployRec ? 'stable-folder' : 'release-folder', deployedAt: deployRec?.deployedAt || null, previousVersion: deployRec?.previousVersion || null } });
  if (!deployPending) return;
  const { agents } = await chrome.storage.local.get('agents');
  const checks = {
    versionMatches: running === deployPending.to,
    filesCurrent: insp.state === 'current' && !!insp.files,
    storageReadable: agents === undefined || Array.isArray(agents),
    engineRestored: !!orch,
  };
  const ok = Object.values(checks).every(Boolean);
  await chrome.storage.local.set({ deployHealth: { version: running, from: deployPending.from, at: Date.now(), ok, checks } });
  await chrome.storage.local.remove('deployPending');
  await log(ok ? 'update.applied' : 'update.failed', `DRVO ${deployPending.from} → ${running}: ${ok ? 'health OK' : 'health check FAILED'} ${JSON.stringify(checks)}`, { audit: true, level: ok ? 'info' : 'warn' });
  // deployPending was consumed before opening. A future worker start cannot
  // repeat this side effect, and an unverified update never opens a new window.
  if (shouldReopenWorkspace({pending:deployPending,hold,running,healthy:ok})) {
    try { await openWorkspaceWindow(); }
    catch { await log('update.workspace-reopen-failed','Update applied; open Workspace from the DRVO toolbar.',{level:'warn'}); }
  }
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

// Use current registry URLs, not the orchestrator's potentially older conversation URL.
async function assertRegisteredChatPair(workerId, supervisorId) {
  if (!supervisorId) return;
  const worker=await getAgent(workerId), supervisor=await getAgent(supervisorId);
  if (worker?.targetId==='chatgpt' && supervisor?.targetId==='chatgpt') {
    // Refresh visible path when the exact conversation is open; otherwise use its saved binding.
    const wb=await resolveBinding(worker,chromeAdapter), sb=await resolveBinding(supervisor,chromeAdapter);
    assertChatProjectPair(wb.ok?wb.canonicalUrl:worker.conversationUrl,sb.ok?sb.canonicalUrl:supervisor.conversationUrl);
  }
}

const commitChecks=new Map(); // coalesce explicit reads only; no polling or automatic network calls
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
  async assignAgent({ agentId, projectId, role, expectedUnassigned = false, expectedChatProject = null }) {
    await assertRelayFree(agentId);
    const reg = await getAgent(agentId);
    if (!reg) throw new Error('agent-not-found');
    if (expectedUnassigned) {
      const o = await getOrch();
      const current = o.state.agents[agentId];
      if (current && current.session !== 'retired') throw new Error('Agent already assigned; reopen team setup.');
      if (!expectedChatProject || visibleChatProject(reg.conversationUrl) !== expectedChatProject) throw new Error('Chat project changed; reopen team setup.');
    }
    const a = await ensureOrchAgent(reg, { projectId, role });
    await audit('agent.assigned', `${reg.name} → ${(await getOrch()).state.projects[projectId].name} as ${role}`, { agentId, projectId });
    return a;
  },
  async setSupervisorMissionDefaults({agentId,mission,expectedVersion}) {
    const o=await getOrch();
    const result=o.setSupervisorMissionDefaults(agentId,mission,expectedVersion);
    await o.flush();
    return result;
  },
  async setAgentSupervisor({ agentId, supervisorId = null }) {
    const o = await getOrch();
    await assertRegisteredChatPair(agentId,supervisorId);
    const a = o.setAgentSupervisor(agentId, supervisorId);
    await o.flush();
    return a;
  },
  async replaceConversation({ agentId, tabId, reason = 'replacement' }) {
    await assertRelayFree(agentId);
    const tab = await chromeAdapter.getTab(tabId);
    if (!tab) throw new Error('tab-closed');
    const before = await getAgent(agentId);
    if (!before) throw new Error('agent-not-found');
    if (engine.isBusy(agentId)) throw new Error('agent-busy');
    if (before.review) throw new Error('needs-review'); // decide the unknown outcome in the old conversation first
    const o = await getOrch();
    const oa = o.state.agents[agentId];
    if (oa && (oa.session === 'retired' || Object.values(o.state.tasks).some((t) => t.agentId === agentId && t.status === 'sending'))) throw new Error('agent-busy');
    if (oa) o.assertMissionReplacementAllowed(agentId);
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
  async prepareWorkflow(input) {
    await storageGuard();
    const o=await getOrch();
    const spec=buildWorkflowSpec({...input,registry:await getAgents(),state:o.state});
    await assertRegisteredChatPair(spec.executorId,spec.supervisorId);
    await requireIdleAutoContinue([spec.executorId,spec.supervisorId]);
    // Revalidate after awaited checks; the stored pair is not inferred from the active tab.
    const latest=buildWorkflowSpec({...input,registry:await getAgents(),state:o.state});
    if(spec.executorId!==latest.executorId||spec.supervisorId!==latest.supervisorId)throw Error('Team changed. Reopen workflow setup.');
    for(const id of [latest.executorId,latest.supervisorId]){
      if(hasActiveMission(o,id))throw Error('This chat already has an active supervised mission. Complete or cancel it first.');
      if((await getAgent(id))?.review)throw Error('Resolve the existing unknown submission before preparing a workflow.');
    }
    // One serialized creation using the existing planning engine. No global resume,
    // auto-continue change, new chat or live send.
    const {automatic,...task}=latest;
    const id=newId('wf');
    const result=o.createTask({...task,id});
    if(!result.accepted)throw Error(result.reason);
    await o.flush();
    await audit('workflow.prepared','Supervisor-first workflow prepared; no live send',{taskId:id,projectId:task.projectId});
    return {id,automatic};
  },
  async createTask(spec) {
    const o = await getOrch();
    if (spec.mission && Object.values(spec.mission).some(v=>typeof v==='string'&&v.trim())) {
      const supervisorId = spec.supervisorId === undefined ? o.state.agents[spec.executorId]?.defaultSupervisorId : spec.supervisorId;
      await assertRegisteredChatPair(spec.executorId,supervisorId);
      await requireIdleAutoContinue([spec.executorId,supervisorId]);
    }
    const id = newId('t');
    const r = o.createTask({
      id, projectId: spec.projectId, title: String(spec.title || '').trim().slice(0, 120) || 'Untitled task',
      requirements: String(spec.requirements || '').slice(0, 8000), mission: spec.mission ?? null, executorId: spec.executorId, supervisorId: spec.supervisorId === undefined ? undefined : (spec.supervisorId || null),
      criteria: (spec.criteria || []).map(String).map((s) => s.trim()).filter(Boolean).slice(0, 30),
      subtasks: (spec.subtasks || []).slice(0, 20), plan: !!spec.plan, dependsOn: spec.dependsOn || [],
      writes: (spec.writes || []).map(String).filter(Boolean), needsContracts: (spec.needsContracts || []).map(String).filter(Boolean),
      requiresApproval: !!spec.requiresApproval,
    });
    if (!r.accepted) throw new Error(r.reason);
    await audit('task.created', `Task “${o.state.tasks[id].title}” created`, { taskId: id, projectId: spec.projectId });
    return { id };
  },
  async reviseMission({ taskId, mission, expectedVersion, reason }) {
    const o = await getOrch();
    const revised = o.reviseMission(taskId, mission, expectedVersion, reason);
    await o.flush();
    return revised;
  },
  async updateTask({ taskId, patch }) {
    const o=await getOrch(), r=o.state.tasks[taskId];
    if(r?.mission && (patch.executorId || patch.supervisorId !== undefined)) {
      const worker=patch.executorId || r.agentId, supervisor=patch.supervisorId === undefined ? r.supervisorId : patch.supervisorId;
      await assertRegisteredChatPair(worker,supervisor);
      await requireIdleAutoContinue([worker,supervisor]);
    }
    o.updateTask(taskId,patch);
  },
  async addBlocker({ taskId, text }) { return (await getOrch()).addBlocker(taskId, text); },
  async resolveBlocker({ taskId, blockerId, resolution }) { return (await getOrch()).resolveBlocker(taskId, blockerId, resolution); },
  async addRefs({ taskId, refs, tests }) { (await getOrch()).addRefs(taskId, refs, tests); },
  async verifyCriteria({ taskId, ids, note, ref }) { return (await getOrch()).verifyCriteria(taskId, ids, { note, ref }); },
  async reopenCriteria({ taskId, ids, note }) { return (await getOrch()).reopenCriteria(taskId, ids, { note }); },
  async requestReview({ taskId }) { return (await getOrch()).requestReview(taskId); },
  async setMissionPaused({ taskId, paused }) {
    const o=await getOrch();
    const changed=o.setMissionPaused(taskId,paused);
    if (changed && paused) {
      for (const u of Object.values(o.state.tasks)) if ((u.rootId===taskId||o.state.tasks[u.rootId]?.parentTaskId===taskId) && u.status==='sending') engine.stop(u.agentId);
    }
    await o.flush();
    return changed;
  },
  async cancelTask({ taskId }) {
    const o=await getOrch();
    const result=o.cancelTask(taskId);
    for(const id of result.inflight){
      const u=o.state.tasks[id];
      if(u?.status==='sending')engine.stop(u.agentId);
    }
    await o.flush();
    return result;
  },
  async orchApprove({ taskId }) {
    const ok = (await getOrch()).approve(taskId);
    if (ok) await log('orch.approved', `Operator approved ${taskId}`, { taskId });
    return ok;
  },
  async orchResolve({ taskId, decision }) { return (await getOrch()).resolveReview(taskId, decision); },
  async orchCancel({ taskId }) { return (await getOrch()).cancel(taskId); },
  async checkMissionCommit({ taskId }) {
    const o=await getOrch(), target=o.commitEvidenceTarget(taskId);
    const key=target.unitId;
    if(commitChecks.has(key))return commitChecks.get(key);
    const check=(async()=>{
      const params=new URLSearchParams({project:target.projectId,repo:target.repo,sha:target.sha});
      let response;
      try{response=await bfetch('/evidence/github/commit?'+params,{signal:AbortSignal.timeout(18000)});}
      catch{return {status:'unverified',reason:'local-backend-unavailable'};}
      if(!response.ok)return {status:'unverified',reason:'backend-http-'+response.status};
      const result=await response.json();
      if(result.status!=='commit-exists')return {status:'unverified',reason:String(result.reason||'unknown').slice(0,100)};
      const recorded=o.recordCommitEvidence(target,result);
      await o.flush();
      return recorded;
    })();
    commitChecks.set(key,check);
    try{return await check;}finally{commitChecks.delete(key);}
  },
  async supervisorInboxPacket({ supervisorId, raw }) {
    const o = await getOrch();
    const result = o.supervisorInboxPacket(supervisorId, raw);
    await o.flush({required:true});
    return result;
  },
  async operatorPacket({ unitId, raw }) {
    const o = await getOrch();
    const status = o.operatorPacket(unitId, raw);
    await o.flush({required:true});
    void autoPilot.kick().catch(() => {});
    return status;
  },
  async operatorResult({ unitId, result }) {
    const o=await getOrch();
    const status=o.operatorResult(unitId,result||{});
    await o.flush({required:true});
    void autoPilot.kick().catch(() => {});
    return status;
  },
  /** The operator sent the prepared text themselves (outside DRVO); recorded as such. */
  async operatorSentManually({ unitId, agentId }) {
    const o = await getOrch();
    const u = o.state.tasks[unitId];
    if (!u) throw new Error('unknown-task');
    if (u.agentId !== agentId) throw new Error('wrong-task-association');
    // Manual acknowledgement must never claim an in-flight engine send.
    if (u.status !== 'awaiting-operator') throw new Error('not-awaiting-send');
    const root = o.state.tasks[u.rootId];
    if (root?.mission && ['work','review','plan'].includes(u.kind)) {
      await assertRegisteredChatPair(root.agentId, root.supervisorId);
    }
    // Recheck after asynchronous binding resolution. Another view may have claimed the step.
    if (o.state.tasks[unitId] !== u || u.agentId !== agentId || u.status !== 'awaiting-operator') throw new Error('not-awaiting-send');
    const st = o.operatorSent(unitId, { agentId, outcome: 'verified', commandHash: null, code: 'manual' });
    await o.flush();
    await log('task.sent-manually', `Operator states ${unitId} was sent manually`, { agentId, taskId: o.state.tasks[unitId]?.rootId });
    void autoPilot.kick().catch(() => {});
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
  async inlineUpdateStatus() { return inlineUpdateStatus(); },
  async inlineUpdateStart({ command }) { return startInlineUpdate(command); },
  async inlineUpdateReload() { return reloadInlineUpdate(); },
  async automaticUpdateTick() { return automaticUpdateTick({ui:true}); },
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

// Operator-only recovery. The existing command policy and Auto Continue engine remain unchanged.
const recoverConversation = createConversationRecovery(chromeAdapter);
async function restoreAgentTab(agentId,{activate=true,stillActive=()=>true}={}) {
  const a = await getAgent(agentId);
  if (!a) throw Error('agent-not-found');
  if (engine.isBusy(agentId)) throw Error('agent-busy');
  const result = await recoverConversation(a, async b => {
    if(!stillActive())throw Error('relay-stopped');
    const updated = await updateAgent(agentId, current => {
      if (current.conversationId !== a.conversationId || current.targetId !== a.targetId) throw Error('binding-changed');
      return { tabId: b.tabId, connection: b.connection, conversationUrl: b.conversationUrl };
    });
    if (!updated) throw Error('agent-not-found');
    syncAvailability(updated);
    await syncReadiness(updated);
    await log('binding.restored', b.opened ? 'Saved conversation reopened' : 'Saved conversation focused', { agentId });
  },{activate,stillActive});
  // The completion event can occur during the registry write. Recheck once, without polling.
  const latest = await getAgent(agentId);
  if (latest?.tabId === result.tabId && latest.connection === 'tab-loading') await finishRecoveredTab(latest);
  return { ...result, connection: (await getAgent(agentId))?.connection || 'unknown' };
}
async function finishRecoveredTab(a) {
  const b = await resolveBinding(a, chromeAdapter);
  if (!b.ok || b.tab.id !== a.tabId || b.tab.status !== 'complete' || b.tab.frozen ||
      (b.tab.pendingUrl && !sameConversation(b.tab.pendingUrl, a.conversationUrl))) return;
  const updated = await updateAgent(a.id, current => {
    if (current.tabId !== a.tabId || current.conversationId !== a.conversationId || current.connection !== 'tab-loading') return {};
    return { connection: 'connected', conversationUrl: b.canonicalUrl };
  });
  if (updated) { syncAvailability(updated); await syncReadiness(updated); }
}

// ---------- messages from the side panel ----------
/**
 * The ONE guarded path for sending a prepared orchestration unit through the command engine.
 * Used by the operator 'send' handler AND by Auto Pilot's internal sendUnit — identical checks:
 * association, awaiting-operator status, mission integrity, beginOperatorSend claim, engine
 * submit, operatorSent recording. `source` only changes attribution in Auto Continue's view.
 */
async function dispatchUnitSend({ agentId, unitId, command, preparedText, liveConfirmed, source = 'operator' }) {
  await assertRelayFree(agentId);
  const o = await getOrch();
  const u = o.state.tasks[unitId];
  if (!u) throw new Error('unknown-task');
  if (u.agentId !== agentId) { await log('command.rejected', `Instruction ${unitId} belongs to another agent`, { agentId, level: 'warn' }); throw new Error('wrong-task-association'); }
  if (u.status !== 'awaiting-operator') throw new Error('not-awaiting-send');
  const missionRoot=o.state.tasks[u.rootId];
  const structuredMission = missionRoot?.mission && ['work','review','plan'].includes(u.kind);
  if (structuredMission) await assertRegisteredChatPair(missionRoot.agentId,missionRoot.supervisorId);
  if (u.evidenceRefreshRequired && preparedText!==u.prepared) throw new Error('mission-reload-updated-instruction');
  if (structuredMission && (!u.prepared || preparedText !== u.prepared || command !== u.prepared)) throw new Error('mission-instruction-modified');
  if (o.state.tasks[unitId]!==u || u.agentId!==agentId || u.status!=='awaiting-operator') throw Error('not-awaiting-send');
  if (structuredMission && (u.prepared!==command || u.prepared!==preparedText))throw Error('mission-instruction-modified');
  await o.beginOperatorSend(unitId, agentId); // existing global/project/agent/mission gate
  let r;
  try {
    r = o.missionHold(unitId)
      ? {status:'stopped',code:'mission-paused-or-cancelled-before-submit'}
      : await engine.submit(agentId, command, { liveConfirmed, preparedMission: !!structuredMission, singleLineMission: !!structuredMission && source === 'autopilot' }, chromeAdapter);
  } catch (e) {
    r = { status: 'unknown', code: 'script-error', message: String(e?.message || e) };
  }
  o.operatorSent(unitId, { agentId, outcome: r.status, commandHash: textHash(command), code: r.code || null });
  await log(`task.send.${r.status}`, `${unitId}: ${r.status}${r.code ? ` (${r.code})` : ''}`, { agentId, taskId: u.rootId, projectId: u.projectId, level: r.status === 'verified' ? 'info' : 'warn', audit: true });
  if (r.status === 'unknown') syncAvailability(await getAgent(agentId));
  if (r.status === 'verified') void readinessMonitor.sampleNow(agentId).catch(() => {});
  await autoContinue.onSubmission(agentId, r, { command, source }).catch(() => {});
  runUpdateCheck('after-send');
  return { ...r, unitStatus: o.state.tasks[unitId]?.status };
}

const handlers = {
  async relayStatus({taskId}={}){await agentTasks.ready();return agentTasks.snapshotFor(taskId||DEFAULT_TASK_ID);},
  async relayStart({supervisorUrl,supervisor,workerUrl,workerUrls,taskId}={}){
    const id=taskId||DEFAULT_TASK_ID;
    await agentTasks.ready();if(agentTasks.activeTask(id))throw Error('Agent Loop is already running.');
    await storageGuard();
    const rawWorkers=workerUrls??[workerUrl];
    const workers=rawWorkers.map(entry=>isCliEntry(entry)?normalizeWorker(entry):{type:chatTypeOf(entry?.type||classifyUrl(String(typeof entry==='object'?entry?.url||'':entry||'')).targetId),url:typeof entry==='object'?String(entry?.url||''):String(entry||'')});
    const supInput=supervisorTeamInput(supervisor,supervisorUrl);
    const sup=supervisorLink(supervisor,supervisorUrl);
    try{
      await agentTasks.ensureTask(id,{name:'Agent Loop',business:'DRVO Tech',priority:'normal'});
      const links={supervisorUrl:isCliEntry(sup)?'':sup.url,supervisor:sup,workers};
      await agentTasks.assertAvailable(id,links);
      const [preparedSupervisor,...prepared]=await prepareRelayTeam(supInput,rawWorkers);
      return await agentTasks.start(id,{supervisor:preparedSupervisor,workers:prepared,links});
    }finally{relayPreparing.clear();}
  },
  async relayAddWorkers({workerUrls,taskId}={}){
    const id=taskId||DEFAULT_TASK_ID;
    await agentTasks.ready();const current=agentTasks.snapshotFor(id);
    if(!agentTasks.activeTask(id)||!current)throw Error('Agent Loop is not running.');
    await storageGuard();
    const rawWorkers=Array.isArray(workerUrls)?workerUrls:[workerUrls];
    const links=agentTasks.linksFor(id)||{};
    const added=rawWorkers.map(entry=>isCliEntry(entry)?normalizeWorker(entry):{type:chatTypeOf(entry?.type||classifyUrl(String(typeof entry==='object'?entry?.url||'':entry||'')).targetId),url:typeof entry==='object'?String(entry?.url||''):String(entry||'')});
    const supLinks=links.supervisor||supervisorLinkEntry(current.supervisor);
    const nextLinks={supervisorUrl:links.supervisorUrl||'',supervisor:supLinks,workers:[...(links.workers||[]),...added].map(worker=>({...worker}))};
    try{
      await agentTasks.assertAvailable(id,nextLinks);
      const [, ...workers]=await prepareRelayTeam(supervisorLinkEntry(current.supervisor),rawWorkers,current.supervisor);
      return await agentTasks.addWorkers(id,workers,nextLinks);
    }finally{relayPreparing.clear();}
  },
  async relaySupervisorMessage({text,taskId}={}){
    await storageGuard();return agentTasks.supervisorMessage(taskId||DEFAULT_TASK_ID,text);
  },
  async relayStop({taskId,reason}={}){await agentTasks.ready();return agentTasks.stop(taskId||DEFAULT_TASK_ID,reason);},
  // ----- Multi-task Agent Loops -----
  async agentTasksList({includeArchived=false}={}){await agentTasks.ready();return agentTasks.list({includeArchived});},
  async agentTaskGet({taskId}){await agentTasks.ready();return agentTasks.get(taskId);},
  async agentTaskCreate(input={}){await storageGuard();return agentTasks.create(input);},
  async agentTaskUpdate({taskId,patch={}}){return agentTasks.update(taskId,patch);},
  async agentTaskDuplicate({taskId}){return agentTasks.duplicate(taskId);},
  async agentTaskArchive({taskId}){return agentTasks.archive(taskId);},
  async agentTaskStart({taskId,supervisorUrl,supervisor,workers}={}){
    await agentTasks.ready();const task=agentTasks.get(taskId);if(!task)throw Error('Agent task not found.');
    if(agentTasks.activeTask(taskId))throw Error('Agent Loop is already running.');
    await storageGuard();
    const rawWorkers=Array.isArray(workers)?workers:task.links.workers;
    const rawSupervisor=supervisor!==undefined&&supervisor!==null?supervisor:task.links.supervisor;
    const supUrl=supervisorUrl||task.links.supervisorUrl;
    const supInput=supervisorTeamInput(rawSupervisor,supUrl);
    const sup=supervisorLink(rawSupervisor,supUrl);
    const links={supervisorUrl:isCliEntry(sup)?'':sup.url,supervisor:sup,workers:rawWorkers.map(entry=>isCliEntry(entry)?normalizeWorker(entry):{type:chatTypeOf(entry?.type||classifyUrl(String(entry?.url||'')).targetId),url:String(entry?.url||'')})};
    try{
      await agentTasks.assertAvailable(taskId,links);
      const [preparedSupervisor,...prepared]=await prepareRelayTeam(supInput,rawWorkers);
      return await agentTasks.start(taskId,{supervisor:preparedSupervisor,workers:prepared,links});
    }finally{relayPreparing.clear();}
  },
  async agentTaskPause({taskId}){return agentTasks.pause(taskId);},
  async agentTaskResume({taskId}){return agentTasks.resume(taskId);},
  async agentTaskStop({taskId,reason}={}){return agentTasks.stop(taskId,reason);},
  async agentTaskAddWorkers({taskId,workers}={}){
    await agentTasks.ready();const current=agentTasks.snapshotFor(taskId);const task=agentTasks.get(taskId);
    if(!agentTasks.activeTask(taskId)||!current||!task)throw Error('Agent Loop is not running.');
    await storageGuard();
    const rawWorkers=Array.isArray(workers)?workers:[workers];
    const added=rawWorkers.map(entry=>isCliEntry(entry)?normalizeWorker(entry):{type:chatTypeOf(entry?.type||classifyUrl(String(entry?.url||'')).targetId),url:String(entry?.url||'')});
    const supLinks=task.links.supervisor||supervisorLinkEntry(current.supervisor);
    const nextLinks={supervisorUrl:task.links.supervisorUrl||'',supervisor:supLinks,workers:[...task.links.workers,...added]};
    try{
      await agentTasks.assertAvailable(taskId,nextLinks);
      const [, ...prepared]=await prepareRelayTeam(supervisorLinkEntry(current.supervisor),rawWorkers,current.supervisor);
      return await agentTasks.addWorkers(taskId,prepared,nextLinks);
    }finally{relayPreparing.clear();}
  },
  async agentTaskMessage({taskId,text}){await storageGuard();return agentTasks.supervisorMessage(taskId,text);},
  async opencodePickDirectory({start,provider}={}){
    const base=isCliProvider(provider)?'/'+provider:'/opencode';
    return opencodeRequest(base+'/pick-directory',{method:'POST',body:JSON.stringify(typeof start==='string'&&start.trim()?{start:start.trim()}:{})});
  },
  async bindProjectChat({projectId,role,name,tabId,expectedUrl}) {
    const verify=async()=>{
      const tab=await chromeAdapter.getTab(tabId);
      const actual=classifyUrl(tab?.url||'');
      if(!actual.ok||actual.canonicalUrl!==expectedUrl||tab.discarded||tab.status==='loading'||(tab.pendingUrl&&tab.pendingUrl!==tab.url))throw Error('Selected conversation changed or is loading. Refresh open chats.');
      return tab;
    };
    await verify();
    const o=await getOrch(),registry=await getAgents();
    const spec=validateProjectChatBinding({registry,projects:o.state.projects,agents:o.state.agents,projectId,role,url:expectedUrl});
    // Recheck the visible path of an open supervisor before adding a worker. A saved path
    // alone cannot authorize a conflicting currently-open conversation.
    if(spec.supervisorId){
      const sv=registry.find(a=>a.id===spec.supervisorId);
      const binding=await resolveBinding(sv,chromeAdapter);
      if(binding.ok&&visibleChatProject(binding.canonicalUrl)!==visibleChatProject(expectedUrl))throw Error('Supervisor chat project changed. Reopen the saved chat and refresh.');
    }
    let reg=registry.find(a=>a.id===spec.registeredId);
    if(reg){
      await assertRelayFree(reg.id);
      const runs=(await autoContinue.snapshot()).runs;
      if(reg.review||engine.isBusy(reg.id)||['running','paused'].includes(runs[reg.id]?.status))throw Error('Resolve the active run or review before changing team links.');
    }
    await verify();
    if(!reg)reg=await addAgent({name,project:o.state.projects[projectId].name,environment:'Test',url:expectedUrl,tabId});
    const check=validateProjectChatBinding({registry:await getAgents(),projects:o.state.projects,agents:o.state.agents,projectId,role,url:expectedUrl});
    if(check.registeredId!==reg.id)throw Error('Registration changed. Refresh open chats.');
    if(!check.alreadyAssigned)await ensureOrchAgent(reg,{projectId,role});
    if(check.supervisorId){
      await assertRegisteredChatPair(reg.id,check.supervisorId);
      if(o.state.agents[reg.id].defaultSupervisorId!==check.supervisorId)o.setAgentSupervisor(reg.id,check.supervisorId);
    }
    await o.flush();
    await audit('agent.assigned','Connected project chat as '+role,{agentId:reg.id,projectId});
    await syncReadiness({...reg,connection:'connected'});
    return {agentId:reg.id,projectId,role};
  },
  async addAgent({ tabId, name, project, environment, projectId = null, role = null }) {
    if (projectId!==null || role!==null) {
      if (!projectId || !['executor','supervisor'].includes(role)) throw new Error('invalid-role');
      if (!(await getOrch()).state.projects[projectId]) throw new Error('unknown-project');
    }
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
    await assertRelayFree(agentId);
    engine.stop(agentId);
    const o = await getOrch();
    if (o.state.agents[agentId]) o.retireAgent(agentId, 'removed');
    await readinessMonitor.detach(agentId);
    await removeAgent(agentId);
    const s = await getSettings();
    if (s.selectedAgentId === agentId) await patchSettings({ selectedAgentId: null });
    await log('agent.removed', 'Agent removed', { agentId });
  },
  async editAgentGroup({ agentId, group }) {
    return setAgentWorkspaceGroup(agentId, group);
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
    return restoreAgentTab(agentId);
  },
  async executionQueue({ agentId }) { return (await fetchQueue(agentId)) || []; },
  async agentHub({ agentId }) { return await fetchHub(agentId); },
  async send({ agentId, command, liveConfirmed, unitId = null, executionRequestId = null, preparedText = null }) {
    pendingOperatorSends.set(agentId,(pendingOperatorSends.get(agentId)||0)+1);
    try{
    await assertRelayFree(agentId);
    await storageGuard();
    // The operator may enable auto-confirm for live sends (Settings); the tick then becomes
    // optional. Live toggle, 30 s interval, draft/review/binding guards are unchanged.
    if (liveConfirmed !== true && (await getSettings()).liveAutoConfirm === true) liveConfirmed = true;
    const o = await getOrch();
    if (!unitId) {
      // A prepared task instruction must be sent as its task step (association + single-send record).
      const h = textHash(String(command || ''));
      const prepared = Object.values(o.state.tasks).find((t) => t.agentId === agentId && t.prepared && ['awaiting-operator', 'sending'].includes(t.status) && textHash(t.prepared) === h);
      if (prepared) throw new Error('task-step-not-associated');
      const r = await engine.submit(agentId, command, { liveConfirmed }, chromeAdapter);
      // A verified send starts generation: take one fresh sample now so readiness listeners
      // (Auto Pilot) observe NOT_READY response-in-progress instead of missing the window.
      if (r.status === 'verified') void readinessMonitor.sampleNow(agentId).catch(() => {});
      await autoContinue.onSubmission(agentId, r, { command, source: 'operator' }).catch(() => {});
      if (executionRequestId && r.status === 'verified') {
        const ag = await getAgent(agentId);
        await reportExecutionSent(executionRequestId, agentId, ag?.conversationId).catch(() => {});
      }
      return r;
    }
    // Task-associated send: claim the step (persisted 'sending') BEFORE the engine runs, so it cannot be
    // re-gated, reassigned, cancelled or prepared again while the submission is in progress.
    const r = await dispatchUnitSend({ agentId, unitId, command, preparedText, liveConfirmed, source: 'operator' });
    void autoPilot.kick().catch(() => {});
    return r;
    }finally{
      const n=pendingOperatorSends.get(agentId)-1;
      if(n)pendingOperatorSends.set(agentId,n);else pendingOperatorSends.delete(agentId);
    }
  },
  async stop({ agentId }) {
    await agentTasks.ready();if(agentTasks.owns(agentId))return agentTasks.stopAgent(agentId);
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
    if ('liveAutoConfirm' in patch) allowed.liveAutoConfirm = !!patch.liveAutoConfirm;
    if ('armDelayMs' in patch) allowed.armDelayMs = Math.min(10_000, Math.max(500, Number(patch.armDelayMs) || 1500));
    const s = await patchSettings(allowed);
    if ('liveEnabled' in allowed) {
      await log('settings.changed', `Live ChatGPT submissions ${allowed.liveEnabled ? 'ENABLED' : 'disabled'}`, { level: allowed.liveEnabled ? 'warn' : 'info' });
      if(!allowed.liveEnabled)await agentTasks.stopAll('live-disabled');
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
  async acStart({ agentId }) {
    await requireNoMission(agentId);
    const a = await getAgent(agentId);
    if (!a) throw Error('agent-not-found');
    if (a.review) throw Error('needs-review');
    const { config, runs } = await autoContinue.snapshot();
    if (!config[agentId]?.enabled) throw Error('autocontinue-disabled');
    if (['running','paused'].includes(runs[agentId]?.status)) throw Error('autocontinue-already-running');
    const b = await resolveBinding(a, chromeAdapter);
    if (a.connection !== 'connected' || !b.ok || b.tab.id !== a.tabId || b.tab.frozen ||
        (b.tab.pendingUrl && !sameConversation(b.tab.pendingUrl, a.conversationUrl))) {
      // Navigation is not a send authorization. After recovery the operator starts the run
      // explicitly; this avoids delayed sends after redirects, sign-in or a stopped action.
      return { recovered: true, ...(await restoreAgentTab(agentId)) };
    }
    return autoContinue.start(agentId);
  },
  async acPause({ agentId }) { return autoContinue.pause(agentId); },
  async acResume({ agentId }) { await requireNoMission(agentId); return autoContinue.resume(agentId); },
  async acStop({ agentId }) {
    engine.stop(agentId); // also cancels a continuation still in its armed window
    return autoContinue.stop(agentId, 'operator');
  },
  // ----- Auto Pilot -----
  async autoPilotStatus() { return autoPilot.snapshot(); },
  async autoPilotConfig({ agentId, patch }) {
    if (!(await getAgent(agentId))) throw new Error('agent-not-found');
    return autoPilot.setConfig(agentId, patch || {});
  },
  async autoPilotReplies({ agentId }) {
    const all = (await chrome.storage.local.get(REPLIES_KEY))[REPLIES_KEY] || {};
    return all[agentId] || [];
  },
  async clearLog() { await clearLog(); },
  async openWorkspace() {
    await openWorkspaceWindow();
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
  const mutating = !updateReads.has(msg.type);
  if (mutating) pendingMutations++;
  Promise.resolve()
    .then(async () => {
      if (mutating && (inlineUpdateAction || await currentUpdateHold())) throw Error('Update pending. Finish the update before starting another action.');
      return missionModeCommands.has(msg.type) ? withMissionMode(()=>h(msg)) : h(msg);
    })
    .then((data) => sendResponse({ ok: true, data }), (e) => sendResponse({ ok: false, error: String(e?.message || e) }))
    .finally(() => { if (mutating) pendingMutations--; });
  return true;
});
