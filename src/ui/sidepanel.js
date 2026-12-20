// UI Controller — renders state from storage; all writes go through the service worker.
import { usesPlanPacket } from '../orchestrator/mission-plan.js';
import { classifyUrl, sameConversation, ERRORS, DEFAULT_SETTINGS, isLiveTarget } from '../lib/policy.js';
import { chatProjectRelation, chatProjectLabel } from '../lib/chat-project.js';
import { AC_DEFAULTS, AC_LIMITS, STOP_TEXT } from '../lib/auto-continue.js';
import { AUTOPILOT_DEFAULTS, AUTOPILOT_LIMITS } from '../lib/auto-pilot.js';
import { supports, adapterForTarget } from '../adapters/capabilities.js';

import { assessWorkerEvidence } from '../orchestrator/supervision-packet.js';
import { initWorkspaceUI } from './workspace-ui.js';
import { getUpdateNotice, updateNoticeLabel } from '../lib/update-notice.js';
import { AUTO_UPDATE_KEY } from '../lib/inline-update.js';
import { workspaceAgentGroups, workspaceGroupOptions, workspaceGroupLabel } from '../lib/workspace-groups.js';

const $ = (id) => document.getElementById(id);
const LIVE_ORIGINS = ['https://chatgpt.com/*', 'https://freebuff.com/*'];
const GEMINI_ORIGINS = ['https://gemini.google.com/*'];
const targetLabel = (targetId) => targetId === 'chatgpt' ? 'ChatGPT' : targetId === 'freebuff' ? 'Freebuff' : targetId === 'gemini' ? 'Gemini' : 'Local mock';
$('version').textContent = `v${chrome.runtime.getManifest().version}`; // shown at once; deploy details follow
const isWorkspace = new URLSearchParams(location.search).get('view') === 'workspace';
if (isWorkspace) { document.body.classList.add('workspace'); document.title = 'DRVO Agent Control — Workspace'; }
function navigateWorkspace(screen){
  if(!isWorkspace)return;
  document.body.dataset.workspaceScreen=screen;
  for(const a of document.querySelectorAll('.workspace-nav a[data-screen]')){
    if((a.dataset.screen===screen||(screen==='project'&&a.dataset.screen==='projects'))&&(screen!=='advanced'||a.id==='workspace-advanced'))a.setAttribute('aria-current','page');else a.removeAttribute('aria-current');
  }
  window.scrollTo(0,0);
}
if(isWorkspace){
  navigateWorkspace('projects');
  for(const a of document.querySelectorAll('.workspace-nav a[data-screen]'))a.addEventListener('click',()=>{navigateWorkspace(a.dataset.screen);if(a.id==='workspace-advanced')$('advanced-workspace').open=true;});
}
const state = { agents: [], settings: { ...DEFAULT_SETTINGS }, log: [], runtime: {}, pendingTab: null, livePerm: false, geminiPerm: false, orch: null, taskRef: null, ac: { config: {}, runs: {} }, autopilot: { config: {}, runtime: {} } };

function el(tag, attrs, ...kids) {
  attrs = attrs || {};
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(n.dataset, v);
    else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null) n.append(c);
  return n;
}

async function call(type, payload = {}) {
  const r = await chrome.runtime.sendMessage({ type, ...payload });
  if (!r) throw new Error('No response from controller');
  if (!r.ok) throw new Error(r.error);
  return r.data;
}

function setStatus(text, kind = '') { const s = $('status'); s.textContent = text; s.className = `status ${kind}`; }
const selected = () => state.agents.find((a) => a.id === state.settings.selectedAgentId) || null;

const CONN = {
  connected: ['Connected', 'connected'], 'tab-closed': ['Tab closed', 'bad'], 'url-changed': ['Conversation changed', 'bad'],
  ambiguous: ['Duplicate tabs', 'warn'], unknown: ['Not open', 'warn'],
  'tab-loading': ['Loading', 'warn'], 'tab-discarded': ['Tab asleep', 'warn'],
};
const READINESS = { READY: ['Ready', 'ready'], NOT_READY: ['Not Ready', 'not-ready'], UNKNOWN: ['Unknown', 'unknown'] };
let readiness = new Map();

function applyReadinessMap(map) {
  readiness = new Map(Object.entries(map || {}).map(([id, v]) => [id, v?.status || v]));
}

async function refreshReadiness() {
  await call('refreshReadiness').catch(() => {});
}

// ---------- render ----------
let agentsDeferred = false;
let agentsSig = '';
function renderAgents() {
  const list = $('agent-list');
  // Rebuild only when something shown in the list changed (log writes and other updates do not
  // re-create the buttons under the operator's pointer), and never under the operator's cursor.
  const missions=supervisionCards(state.orch);
  const dashboards=supervisorDashboards(state.orch, missions);
  const sig = JSON.stringify([state.agents, [...readiness], state.ac, state.autopilot, state.settings.selectedAgentId,
    state.orch ? Object.entries(state.orch.agents || {}).map(([id, x]) => [id, x.name, x.role, x.projectId, x.session, x.defaultSupervisorId, x.missionDefaults?.version, state.orch.agentStates?.[id]]) : null, projectLabels(), missions, dashboards, state.orch?.supervisorQueues]);
  if (sig === agentsSig && list.childElementCount) return;
  if (list.contains(document.activeElement) && document.activeElement.matches('input:not([type=checkbox]), textarea')) { agentsDeferred = true; return; }
  agentsDeferred = false;
  agentsSig = sig;
  const target = list;
  const list2 = document.createElement('ul');
  renderAgentItems(list2, missions, dashboards);
  morphChildren(target, list2);
}

/**
 * Update the existing list in place: unchanged elements (and the buttons under the pointer) stay in
 * the DOM; only changed text, attributes or sub-trees are replaced. Handlers attached by el() only
 * carry agent ids and read the current state when they run, so a kept element never acts on stale data.
 */
function morph(a, b) {
  if (a.isEqualNode(b)) return;
  if (a.nodeType !== b.nodeType || a.nodeName !== b.nodeName || (a.nodeType === 1 && (a.dataset.testid !== b.dataset.testid || a.dataset.agentId !== b.dataset.agentId))) { a.replaceWith(b); return; }
  if (a.nodeType !== 1) { a.textContent = b.textContent; return; }
  for (const { name } of [...a.attributes]) if (!b.hasAttribute(name)) a.removeAttribute(name);
  for (const { name, value } of [...b.attributes]) if (a.getAttribute(name) !== value) a.setAttribute(name, value);
  if (a.tagName === 'INPUT') {
    if (a.type === 'checkbox') a.checked = b.hasAttribute('checked');
    else if (document.activeElement !== a) a.value = b.getAttribute('value') ?? '';
  }
  if (a.tagName === 'TEXTAREA') { if (document.activeElement !== a && a.value !== b.textContent) a.value = b.textContent; return; }
  morphChildren(a, b);
}
function morphChildren(a, b) {
  const x = [...a.childNodes]; const y = [...b.childNodes];
  if (x.length !== y.length) { a.replaceChildren(...y); return; }
  x.forEach((n, i) => morph(n, y[i]));
}

function renderAgentItems(list, missions, dashboards) {
  $('agents-empty').hidden = state.agents.length > 0;
  // Presentation groups only; case-insensitive names, Default last.
  for (const group of workspaceAgentGroups(state.agents, projectLabels())) {
    list.append(el('li', { class: 'group-h', 'data-testid': 'project-group', dataset: { groupKey: group.key } }, group.name));
    for (const a of group.agents) {
    const [label, cls] = a.review ? ['Needs review', 'warn'] : (CONN[a.connection] || CONN.unknown);
    const isSel = a.id === state.settings.selectedAgentId;
    const [promptLabel, promptClass] = READINESS[readiness.get(a.id)] || READINESS.UNKNOWN;
    const reason = blockReason(a);
    const last = a.lastAction ? `${a.lastAction.type}${a.lastAction.detail ? ` (${a.lastAction.detail})` : ''} · ${new Date(a.lastAction.at).toLocaleTimeString()}` : null;
    list.append(el('li', {
      class: `agent${isSel ? ' sel' : ''}`, dataset: { agentId: a.id, testid: 'agent' },
      onclick: (e) => { if (state.settings.selectedAgentId !== a.id && !e.target.closest('button,input,select,textarea,label,a,summary')) call('selectAgent', { agentId: a.id }).catch(showErr); },
    },
      el('div', { class: 'row', style: 'margin:0;justify-content:space-between' },
        el('span', { class: 'name' }, a.name, isSel ? el('span', { class: 'sel-badge', 'data-testid': 'selected-badge' }, 'Selected') : null, el('span', { class: `env ${a.environment || 'Test'}` }, a.environment || 'Test')),
        el('span', { class: `st ${cls}`, 'data-testid': 'conn' }, label)),
      a.connection === 'connected' ? el('span', {
        class: `prompt-readiness ${promptClass}`, 'data-testid': 'prompt-readiness',
        title: promptClass === 'unknown' ? 'Inspect the bound conversation directly. Status updates automatically when the page UI changes.' : 'Automatic read-only check. Never authorizes a send.',
      }, promptLabel) : null,
      a.review ? el('div', { class: 'review small', 'data-testid': 'agent-review' }, a.review.reason) : null,
      el('div', { class: 'meta' }, `${workspaceGroupLabel(a)} · ${targetLabel(a.targetId)}${state.orch?.agents[a.id] && state.orch.agents[a.id].session !== 'retired' ? ` · ${state.orch.agents[a.id].role} · ${state.orch.agentStates?.[a.id] || ''}` : ''} · ${a.conversationUrl}`),
      supervisorSummary(a.id),
      renderSupervisionCard(a.id, missions, dashboards[a.id]),
      reason ? el('div', { class: 'block-reason', 'data-testid': 'block-reason' }, reason) : null,
      last ? el('div', { class: 'last-action', 'data-testid': 'last-action' }, `Last action: ${last}`) : null,
      autoContinueBox(a),
      autoPilotBox(a),
      el('div', { class: 'row', style: 'margin:0' },
        el('button', { class: 'ghost', 'data-testid': 'select', disabled: isSel, onclick: () => call('selectAgent', { agentId: a.id }).catch(showErr) }, isSel ? 'Selected' : 'Select'),
        el('button', { class: 'ghost', 'data-testid': 'show-conversation', title: 'Open or focus the saved conversation. No message is sent.', onclick: () => call('focusAgentTab', { agentId: a.id }).catch(showErr) }, 'Show conversation'),
        el('button', { class: 'ghost', 'data-testid': 'configure-supervisor', onclick: () => configureSupervisor(a.id) }, 'Supervisor'),
        el('button', { class: 'ghost', 'data-testid': 'edit-agent-group', onclick: () => editAgentGroup(a.id) }, 'Edit'),
        el('button', { class: 'ghost', 'data-testid': 'remove', onclick: () => removeAgent(a) }, 'Remove'))));
    }
  }
}

function registryPeer(id) { return state.agents.find(a=>a.id===id); }
function peerRelation(left,right) {
  return chatProjectRelation(registryPeer(left)?.conversationUrl,registryPeer(right)?.conversationUrl);
}
function peerChatButton(id,label,testid) {
  return el('button',{class:'ghost','data-testid':testid,'data-peer-id':id,
    title:'Open the existing conversation. No message is sent.',
    onclick:e=>call('focusAgentTab',{agentId:e.currentTarget.dataset.peerId}).catch(showErr)},label);
}
function supervisorSummary(agentId) {
  const a = state.orch?.agents?.[agentId];
  if (!a || a.session === 'retired') return null;
  if (a.role === 'supervisor') {
    const workers = Object.values(state.orch.agents).filter(w=>w.defaultSupervisorId===agentId&&w.session!=='retired');
    return el('div', {class:'meta','data-testid':'supervisor-summary'},
      'Supervisor · ' + workers.length + ' linked worker(s)',
      el('div',{class:'row'},el('button',{class:'ghost','data-testid':'supervisor-mission-defaults','data-peer-id':agentId,onclick:e=>supervisorDefaultsDialog(e.currentTarget.dataset.peerId)},a.missionDefaults?'Edit mission defaults v'+a.missionDefaults.version:'Set mission defaults')),
      ...workers.slice(0,5).map(w=>el('div',{class:'row'},
        peerChatButton(w.id,'Open '+w.name,'open-worker-chat'),
        el('span',{class:'small muted'},chatProjectLabel(peerRelation(agentId,w.id))))),
      workers.length>5?el('div',{class:'small muted'},'More linked workers in Supervisor settings'):null);
  }
  const supervisor = state.orch.agents[a.defaultSupervisorId];
  return el('div', {class:'meta','data-testid':'supervisor-summary'},
    'Default supervisor: ' + (supervisor ? supervisor.name + (supervisor.session === 'retired' ? ' (retired — change required)' : '') : a.defaultSupervisorId ? 'Unavailable — change required' : 'None'),
    supervisor?.session!=='retired'&&registryPeer(supervisor?.id)?el('div',{class:'row'},
      peerChatButton(supervisor.id,'Open supervisor chat','open-supervisor-chat'),
      el('span',{class:'small muted'},chatProjectLabel(peerRelation(agentId,supervisor.id)))):null);
}

// Derive the compact primary Agents view from the existing orchestration snapshot.
function supervisionCards(o) {
  if (!o) return [];
  const tasks=Object.values(o.tasks || {});
  const reports=new Map();
  for (const t of tasks) if (t.kind==='work' && (!reports.has(t.rootId)||t.round>reports.get(t.rootId).round)) reports.set(t.rootId,t);
  return tasks.filter(r => r.id === r.rootId && r.kind === 'work' && r.mission && !r.cancelled && o.rootStatus?.[r.id] !== 'accepted').map(r => {
    const next = o.nextActions?.[r.id] || {};
    const u = o.tasks[next.unitId];
    const p = o.progress?.tasks?.[r.id] || {};
    const report=reports.get(r.id)?.workerReport;
    const assessment=assessWorkerEvidence(report,r.tests || []);
    const failed=assessment.failed;
    const repo=report?.refs?.repos || [], commits=report?.refs?.commits || [];
    const canCheckCommit=repo.length===1&&commits.length===1&&/^[a-f0-9]{40}$/.test(commits[0]);
    const commitEvidence=report?.commitEvidence || null;
    return { canCheckCommit, commitEvidence, evidenceStatus:report?(failed.length?'Reported failing tests: '+failed.join(', '):(assessment.status==='no-structured-evidence'?'No structured evidence supplied':'Worker evidence reported; external verification not established')):'No worker report yet', id:r.id, worker:r.agentId, supervisor:r.supervisorId, title:r.title, objective:r.mission.objective,
      version:r.mission.version, paused:!!r.missionPaused, status:o.rootStatus?.[r.id] || r.status, verified:p.verified || 0, total:p.items || 0,
      decision:r.lastSupervisorDecision?.action || null, notes:r.lastSupervisorDecision?.notes || '',
      next:next.text || '', unitId:u?.id || null, nextAgent:u?.agentId || null, unitStatus:u?.status || null,
      blockerId:next.blockerId || null, rereview:!!next.rereview };
  });
}

// Presentation only: use the exact orchestration project, never a workspace display group.
function supervisorDashboards(o, missions) {
  const out=Object.create(null);
  if (!o) return out;
  for (const a of Object.values(o.agents || {})) {
    if (a.role==='supervisor' && a.session!=='retired') out[a.id]={projectId:a.projectId, workers:[], active:0, accepted:0, blocked:0, verified:0, total:0};
  }
  const workerRows=new Map();
  const addWorker=(supervisorId, workerId)=>{
    const d=out[supervisorId], w=o.agents[workerId];
    if (!d || !w || w.role!=='executor' || w.projectId!==d.projectId) return null;
    const key=JSON.stringify([supervisorId,workerId]);
    if (!workerRows.has(key)) {
      const row={id:w.id,name:w.name||w.id,state:o.agentStates?.[w.id]||'unknown',active:0,blocked:0,accepted:0,mission:null};
      workerRows.set(key,row);d.workers.push(row);
    }
    return workerRows.get(key);
  };
  for (const w of Object.values(o.agents || {})) if (w.session!=='retired' && w.defaultSupervisorId) addWorker(w.defaultSupervisorId,w.id);
  const byId=new Map(missions.map(m=>[m.id,m]));
  for (const root of Object.values(o.tasks || {})) {
    const d=out[root.supervisorId];
    if (!d || root.projectId!==d.projectId || root.kind!=='work' || root.id!==root.rootId || !root.mission || root.cancelled) continue;
    const progress=o.progress?.tasks?.[root.id]||{};
    d.verified+=progress.verified||0;d.total+=progress.items||0;
    const row=addWorker(root.supervisorId,root.agentId);
    if (o.rootStatus?.[root.id]==='accepted') {d.accepted++;if(row)row.accepted++;continue;}
    d.active++;if(row)row.active++;
    const m=byId.get(root.id);
    const held=['blocked','needs-review','paused','awaiting-approval','rework-limit'].includes(m?.status);
    if(held){d.blocked++;if(row)row.blocked++;}
    if(row && m && (!row.mission || (held && !row.mission.held))) row.mission={id:m.id,title:m.title,status:m.status,next:m.next,decision:m.decision,held};
  }
  for(const d of Object.values(out)) d.workers.sort((a,b)=>b.blocked-a.blocked||b.active-a.active||a.name.localeCompare(b.name));
  return out;
}
function renderSupervisorDashboard(d) {
  if(!d)return null;
  return el('div',{class:'taskstep','data-testid':'supervisor-dashboard'},
    el('strong',null,'Team overview'),
    el('div',{class:'small','data-testid':'supervisor-team-counts'},d.workers.length+' workers · '+d.active+' active · '+d.accepted+' accepted · '+d.blocked+' held'),
    el('div',{class:'small muted','data-testid':'supervisor-team-progress'},d.verified+' / '+d.total+' criteria verified (supervisor-reviewed; not independent evidence)'),
    el('progress',{value:d.verified,max:Math.max(1,d.total),'aria-label':'Team verified acceptance criteria'}),
    ...d.workers.slice(0,8).map(w=>el('div',{class:'taskstep','data-testid':'supervisor-worker-row','data-worker-id':w.id},
      el('div',{class:'row'},el('strong',null,w.name),registryPeer(w.id)?peerChatButton(w.id,'Open chat','supervisor-team-open'):null),
      el('div',{class:'small muted'},w.state+' · '+w.active+' active · '+w.blocked+' held'),
      w.mission?el('div',{class:'small',dir:'auto'},w.mission.title+' · '+w.mission.status,
        el('div',null,w.mission.next),w.mission.decision?el('div',null,'Last decision: '+w.mission.decision):null):null)),
    d.workers.length>8?el('div',{class:'small muted'},(d.workers.length-8)+' more workers in Agents / Projects & tasks'):null);
}

function renderSupervisionCard(agentId, allMissions, dashboard) {
  const o = state.orch;
  const a = o?.agents?.[agentId];
  if (!a || a.session === 'retired') return null;
  const missions = allMissions.filter(r=>r.worker===agentId || r.supervisor===agentId);
  const queue=o.supervisorQueues?.[agentId];
  const ordered=queue?.current ? [...missions].sort((x,y)=>Number(y.id===queue.current.rootId)-Number(x.id===queue.current.rootId)) : missions;
  const active = ordered.slice(0,3);
  const nodes = active.map(r=>el('div',{class:'taskstep','data-testid':'supervision-mission','data-mission-id':r.id},
    el('div',null,el('strong',null,r.title),' · v'+r.version),
    el('div',{class:'small',dir:'auto'},r.objective),
    el('div',{class:'small muted','data-testid':'mission-progress'},r.verified+' / '+r.total+' criteria verified · '+r.status),
    el('progress',{value:r.verified,max:Math.max(1,r.total),'aria-label':'Verified acceptance criteria'}),
    el('div',{class:'small muted','data-testid':'mission-evidence-status'},r.evidenceStatus),
    r.commitEvidence ? el('div',{class:'small','data-testid':'mission-commit-verified'},'GitHub confirmed commit exists: '+r.commitEvidence.repo+' @ '+r.commitEvidence.sha.slice(0,12)+' (not CI or deployment verification)') : null,
    r.commitEvidence?.ci ? el('div',{class:'small','data-testid':'mission-ci-evidence'},
      r.commitEvidence.ci.status==='runs-observed' ? 'GitHub Actions: '+r.commitEvidence.ci.runs.length+' of '+r.commitEvidence.ci.total+' observed run(s) · checked '+r.commitEvidence.checkedAt : 'GitHub Actions: '+r.commitEvidence.ci.status,
      ...r.commitEvidence.ci.runs.map(run=>el('div',{class:'small'},run.name+' #'+run.id+': '+run.status+(run.conclusion?' / '+run.conclusion:'')))) : null,
    r.decision ? el('div',{class:'small','data-testid':'mission-decision'},'Supervisor: '+r.decision+' — '+r.notes) : null,
    el('div',{class:'small','data-testid':'mission-next'},r.next),
    el('div',{class:'row'},
      r.canCheckCommit ? el('button',{'data-testid':'mission-check-commit','data-root-id':r.id,onclick:e=>checkMissionCommit(e.currentTarget.dataset.rootId)},r.commitEvidence?'Refresh GitHub evidence':'Check GitHub evidence') : null,
      r.nextAgent && registryPeer(r.nextAgent) && ['awaiting-operator','awaiting-response'].includes(r.unitStatus) ? peerChatButton(r.nextAgent,'Open '+(o.agents[r.nextAgent]?.name||'assigned')+' chat','mission-open-chat') : null,
      r.unitStatus==='awaiting-operator' ? el('button',{class:'primary','data-testid':'mission-load','data-unit-id':r.unitId,onclick:e=>loadInstruction(e.currentTarget.dataset.unitId).catch(showErr)},'Load next instruction') : null,
      r.unitStatus==='awaiting-response' ? el('button',{class:'primary','data-testid':'mission-import','data-unit-id':r.unitId,onclick:e=>importSupervisionPacket(e.currentTarget.dataset.unitId)},'Import response') : null,
      el('button',{'data-testid':'mission-pause-toggle','data-root-id':r.id,'data-paused':String(r.paused),onclick:e=>call('setMissionPaused',{taskId:e.currentTarget.dataset.rootId,paused:e.currentTarget.dataset.paused!=='true'}).then(()=>setStatus('Mission state updated. No message sent.','ok')).catch(showErr)},r.paused?'Resume mission':'Pause mission'),
      r.blockerId ? el('button',{'data-testid':'mission-resolve','data-root-id':r.id,'data-blocker-id':r.blockerId,onclick:e=>missionActionDialog(e.currentTarget.dataset.rootId,'resolve',e.currentTarget.dataset.blockerId)},'Resolve hold') : null,
      el('button',{class:'ghost','data-testid':'mission-cancel','data-root-id':r.id,onclick:e=>missionActionDialog(e.currentTarget.dataset.rootId,'cancel')},'Cancel mission'),
      r.rereview ? el('button',{'data-testid':'mission-review','data-root-id':r.id,onclick:e=>call('requestReview',{taskId:e.currentTarget.dataset.rootId}).then(ok=>setStatus(ok?'Review requested.':'Review not available.',ok?'ok':'warn')).catch(showErr)},'Request review') : null)));
  const sv = o.agents[a.defaultSupervisorId];
  const canCreate = a.role==='executor' && sv?.role==='supervisor' && sv.projectId===a.projectId && sv.session!=='retired';
  if (!missions.length && !canCreate && a.role!=='supervisor') return null;
  return el('div',{class:'ac','data-testid':'supervision-control'},
    el('div',null,el('strong',null,'Supervised Execution'),el('div',{class:'muted small'},'Operator-mediated · no automatic conversation reads or sends')),
    a.role==='supervisor' ? el('div',{class:'row'},el('button',{class:'primary','data-testid':'supervisor-inbox','data-peer-id':agentId,onclick:e=>openSupervisorInbox(e.currentTarget.dataset.peerId)},'Supervisor Inbox')) : null,
    a.role==='supervisor' ? renderSupervisorDashboard(dashboard) : null,
    a.role==='supervisor' ? renderReviewQueue(queue, o.agents) : null,
    ...nodes, missions.length>active.length ? el('div',{class:'small muted'},(missions.length-active.length)+' more active missions in Projects & tasks') : null,
    canCreate ? el('div',{class:'row'},el('button',{class:'ghost','data-testid':'new-mission',onclick:()=>createMissionDialog(agentId)},'New mission')) : null);
}

async function checkMissionCommit(taskId) {
  try {
    setStatus('Checking exact reported commit via the paired local backend…','warn');
    const r=await call('checkMissionCommit',{taskId});
    setStatus(r.status==='commit-exists'?'GitHub confirms the commit exists. Observed workflow runs are shown separately; deployment remains unverified.':'Commit unverified: '+r.reason,r.status==='commit-exists'?'ok':'warn');
  } catch(err){showErr(err);}
}

function renderReviewQueue(queue, agents) {
  const q=queue || {current:null,waiting:[],held:[]};
  const item=(r,label)=>el('div',{class:'small','data-testid':'supervisor-queue-item','data-review-id':r.unitId},
    el('strong',null,label+' · '),agents[r.workerId]?.name || r.workerId,' — '+r.title+' · round '+r.round+' · '+r.status,
    r.reason ? el('div',{class:'muted small'},r.reason) : null);
  return el('div',{class:'taskstep','data-testid':'supervisor-review-queue'},
    el('strong',null,'Review queue'),
    el('div',{class:'small','data-testid':'supervisor-queue-count'},(q.current?1:0)+' current · '+q.waiting.length+' waiting · '+q.held.length+' held'),
    q.current ? item(q.current,'Current') : el('div',{class:'small muted'},'No outstanding review'),
    ...q.waiting.slice(0,5).map((r,i)=>item(r,'#'+(i+1))),
    ...q.held.slice(0,3).map(r=>item(r,'Held')),
    q.waiting.length>5 || q.held.length>3 ? el('div',{class:'small muted'},'Additional reviews in Projects & tasks') : null);
}

function missionActionDialog(rootId, action, blockerId=null) {
  const root=state.orch?.tasks?.[rootId], dlg=$('dlg'), save=$('dlg-ok');
  if (!root || root.cancelled || dlg.open) return;
  const reason=el('textarea',{rows:3,maxlength:300,'data-testid':'mission-resolution'});
  $('dlg-body').replaceChildren(el('h3',null,action==='resolve'?'Resolve mission hold':'Cancel mission'),
    el('p',null,root.title),
    el('p',{class:'small muted'},action==='resolve'?'Record your decision. Request a fresh supervisor review if needed.':'Unsent steps will be cancelled; already sent work cannot be recalled.'),
    action==='resolve'?el('label',null,'Resolution (required)',reason):null);
  save.disabled=false;save.textContent=action==='resolve'?'Resolve':'Confirm cancel';
  dlg.onclose=async()=>{
    if(dlg.returnValue!=='ok')return;
    try{
      if(action==='resolve'){
        if(!reason.value.trim())return setStatus('Enter a resolution.','warn');
        const ok=await call('resolveBlocker',{taskId:rootId,blockerId,resolution:reason.value.trim()});
        setStatus(ok?'Hold resolved.':'Hold no longer active.',ok?'ok':'warn');
      }else{
        const r=await call('cancelTask',{taskId:rootId});
        setStatus('Mission cancelled. '+r.inflight.length+' sent/in-flight step(s) may still finish.','ok');
      }
    }catch(err){showErr(err);}
  };
  dlg.returnValue='';dlg.showModal();
}

const missionFields=[
  ['objective','Objective',500],['scope','In scope',500],
  ['outOfScope','Out of scope',500],['instructions','Owner instructions & priorities',500],
  ['authority','Supervisor authority',500]
];
function supervisorDefaultsDialog(agentId) {
  const a=state.orch?.agents?.[agentId],dlg=$('dlg'),save=$('dlg-ok');
  if(!a||a.role!=='supervisor'||a.session==='retired'||dlg.open)return;
  const defaults=a.missionDefaults||{}, inputs={};
  $('dlg-body').replaceChildren(el('h3',null,'Supervisor mission defaults'),
    el('p',null,a.name+' · '+(state.orch.projects[a.projectId]?.name||'Project')),
    el('p',{class:'small muted'},'Owner-authored template for future missions only. Existing missions are unchanged. Review and customize the fields when creating a mission.'),
    ...missionFields.map(([key,label,max])=>{
      const input=el('textarea',{rows:3,maxlength:max,dir:'auto','data-testid':'supervisor-default-'+key},defaults[key]||'');
      inputs[key]=input;return el('label',null,label,input);
    }));
  save.disabled=false;save.textContent='Save defaults';
  dlg.onclose=async()=>{
    if(dlg.returnValue!=='ok')return;
    const mission=Object.fromEntries(Object.entries(inputs).map(([k,n])=>[k,n.value.trim()]));
    try{
      await call('setSupervisorMissionDefaults',{agentId,mission,expectedVersion:defaults.version||0});
      setStatus('Supervisor defaults saved for new missions. Existing missions unchanged.','ok');
    }catch(err){showErr(err);}
  };
  dlg.returnValue='';dlg.showModal();
}
function createMissionDialog(agentId) {
  const a=state.orch?.agents?.[agentId];
  const sup=a && state.orch.agents[a.defaultSupervisorId];
  if (!a || !sup || sup.session==='retired') return setStatus('Assign a valid supervisor first.','warn');
  const dlg=$('dlg'), save=$('dlg-ok');
  if (dlg.open) return;
  const fields=[
    ['title','Mission title',120],...missionFields,
    ['criteria','Acceptance criteria (one per line)',3000],
    ['writes','Shared resource IDs (one per line, exact matching)',1200]];
  const inputs={};
  const defaults=sup.missionDefaults?.projectId===a.projectId?sup.missionDefaults:{};
  const candidates=Object.values(state.orch.tasks||{}).filter(t=>t.id===t.rootId && ['work','group'].includes(t.kind) && t.projectId===a.projectId && !t.cancelled);
  const dependencies=el('select',{multiple:true,size:Math.min(5,Math.max(2,candidates.length)),'data-testid':'mission-dependencies'},
    ...candidates.map(t=>el('option',{value:t.id},t.title+' · '+(state.orch.rootStatus?.[t.id]||t.status))));
  $('dlg-body').replaceChildren(el('h3',null,'New supervised mission'),el('p',{class:'small muted'},a.name+' → '+sup.name+'. Creates a task only; does not send any message.'),
    defaults.version?el('p',{class:'small muted'},'Loaded supervisor defaults v'+defaults.version+'. Review before creating.'):null,
    ...fields.map(([key,label,max])=>{const input=el('textarea',{rows:key==='criteria'?4:2,maxlength:max,dir:'auto','data-testid':'mission-field-'+key},defaults[key]||'');inputs[key]=input;return el('label',null,label,input);}),
    el('label',null,'Wait for accepted missions (optional)',dependencies),
    el('p',{class:'small muted'},'Select same-project prerequisites. Use identical resource IDs for overlapping writes, including across projects if they share infrastructure. DRVO coordinates registered work only.'));
  save.disabled=false;save.textContent='Create mission';
  dlg.onclose=async()=>{
    if(dlg.returnValue!=='ok')return;
    const v=Object.fromEntries(Object.entries(inputs).map(([k,n])=>[k,n.value.trim()]));
    const criteria=v.criteria.split('\n').map(s=>s.trim()).filter(Boolean);
    if(!v.title||!v.objective||!v.scope||!criteria.length||criteria.length>30||criteria.some(s=>s.length>200))return setStatus('Title, objective, scope and 1–30 criteria of at most 200 characters are required.','warn');
    const writes=[...new Set(v.writes.split('\n').map(s=>s.trim()).filter(Boolean))];
    if(writes.length>12||writes.some(s=>s.length>100))return setStatus('Use at most 12 resource IDs of up to 100 characters.','warn');
    const dependsOn=[...dependencies.selectedOptions].map(o=>o.value);
    try{await call('createTask',{projectId:a.projectId,executorId:agentId,supervisorId:sup.id,title:v.title,criteria,dependsOn,writes,mission:{objective:v.objective,scope:v.scope,outOfScope:v.outOfScope,instructions:v.instructions,authority:v.authority}});setStatus('Mission created. No message sent.','ok');}catch(err){showErr(err);}
  };
  dlg.returnValue='';dlg.showModal();
}

function configureSupervisor(agentId) {
  const snapshot = state.orch;
  if (!snapshot) return setStatus('Agent management is still loading.', 'warn');
  const a = snapshot.agents[agentId];
  const dlg = $('dlg');
  const body = $('dlg-body');
  const save = $('dlg-ok');
  save.disabled = false;
  save.textContent = 'Save';
  const select = (id, values, current) => {
    const node = el('select', { 'data-testid': id }, ...values.map(([value, label]) => el('option', { value }, label)));
    if (current != null && values.some(([value]) => value === current)) node.value = current;
    return node;
  };
  let action;
  body.replaceChildren(el('h3', null, 'Supervisor settings'));
  if (!a || a.session === 'retired') {
    const projects = Object.values(snapshot.projects).filter((p) => !p.mock);
    if(ws?.openSetupForAgent(agentId))return;
    if (!projects.length) {
      body.append(el('p', { class: 'small muted' }, 'Open Workspace → Dashboard to set up a team from existing chats.'));
      save.disabled = true;
    } else {
      const project = select('supervisor-project', projects.map((p) => [p.id, p.name]));
      const role = select('supervisor-role', [['executor', 'Worker'], ['supervisor', 'Supervisor']]);
      body.append(el('label', null, 'Project', project), el('label', null, 'Role', role));
      action = () => call('assignAgent', { agentId, projectId: project.value, role: role.value });
    }
  } else if (a.role === 'executor') {
    const candidates = Object.values(snapshot.agents).filter((s) => s.id !== agentId && s.projectId === a.projectId && s.role === 'supervisor' && s.session !== 'retired' && !['different-project','same-chat'].includes(peerRelation(agentId,s.id)));
    const options = [['', 'None'], ...candidates.map((s) => [s.id, s.name+' — '+chatProjectLabel(peerRelation(agentId,s.id))])];
    if (a.defaultSupervisorId && !options.some(([id]) => id === a.defaultSupervisorId)) options.push([a.defaultSupervisorId, 'Current supervisor unavailable — select a replacement or None']);
    const picker = select('supervisor-picker', options, a.defaultSupervisorId || '');
    body.append(el('p', { class: 'small muted' }, 'Default for new tasks. Existing assignments are unchanged. Live review remains operator-mediated.'), el('label', null, 'Supervisor', picker));
    action = () => {
      if (picker.value && !candidates.some((s) => s.id === picker.value)) throw new Error('Select an available supervisor or None.');
      return call('setAgentSupervisor', { agentId, supervisorId: picker.value || null });
    };
  } else {
    const workers = Object.values(snapshot.agents).filter((w) => w.defaultSupervisorId === agentId && w.session !== 'retired');
    body.append(el('p', null, 'Linked workers: ' + (workers.map((w) => w.name).join(', ') || 'None')),
      ...workers.map(w=>el('div',{class:'row'},peerChatButton(w.id,'Open '+w.name,'settings-open-worker'),el('span',{class:'small muted'},chatProjectLabel(peerRelation(agentId,w.id))))));
    const eligible=Object.values(snapshot.agents).filter(w=>w.role==='executor'&&w.session!=='retired'&&w.projectId===a.projectId&&!w.defaultSupervisorId&&!['different-project','same-chat'].includes(peerRelation(agentId,w.id)));
    if(eligible.length){
      const picker=select('supervisor-link-worker',[['','Choose worker'],...eligible.map(w=>[w.id,w.name+' — '+chatProjectLabel(peerRelation(agentId,w.id))])]);
      body.append(el('label',null,'Link an unassigned worker',picker),el('p',{class:'small muted'},'Applies to new missions only. Existing assignments are unchanged. Verify project membership in ChatGPT if the URL does not confirm it.'));
      action=()=>{if(!eligible.some(w=>w.id===picker.value))throw Error('Select a worker.');return call('setAgentSupervisor',{agentId:picker.value,supervisorId:agentId});};
    }else{body.append(el('p',{class:'small muted'},'No unassigned eligible workers. Existing supervisor links can be changed from each worker card.'));save.disabled=true;}
  }
  dlg.onclose = async () => {
    save.disabled = false;
    if (dlg.returnValue !== 'ok' || !action) return;
    try { await action(); setStatus('Supervisor settings saved.', 'ok'); } catch (err) { showErr(err); }
  };
  dlg.returnValue = '';
  dlg.showModal();
}

/** Why this agent cannot start right now, in operator terms. Null when nothing blocks it. */
function blockReason(a) {
  if (a.review) return 'Resolve the review warning before any new command.';
  if (a.connection !== 'connected') {
    const [l] = CONN[a.connection] || CONN.unknown;
    return `Not connected (${l}). Press Show conversation to reopen or reconnect the saved tab.`;
  }
  const run = state.ac.runs[a.id];
  if (run && !['running', 'paused'].includes(run.status) && run.stopReason && !['operator', 'disabled', 'cycle-limit'].includes(run.stopReason)) {
    return `Auto ${run.mode === 'continue' ? 'Continue' : 'Prepare'} stopped: ${STOP_TEXT[run.stopReason] || run.stopReason}`;
  }
  return null;
}
$('agent-list').addEventListener('focusout', () => setTimeout(() => { if (agentsDeferred) renderAgents(); }, 0));

// ---------- Auto Continue (per agent) ----------
const AC_PHASE = {
  'waiting-cycle': (r) => (r.mode === 'continue' ? 'Waiting for a verified instruction' : (r.cycles === 0 ? 'Send the initial prompt to start' : 'Waiting for the next response')),
  'rolling-over': () => 'Conversation is full — starting a new chat with the last replies',
  'waiting-send': (r) => r.waitReason === 'live-disabled' ? 'Enable Live sends to proceed' :
    r.waitReason === 'live-rate-limited' ? 'Waiting for the 30-second send interval' : 'Waiting for Ready to send',
  'in-cycle': (r) => (r.generationSeen ? 'Response in progress' : 'Waiting for the response to start'),
  settling: () => 'Confirming Ready…',
  submitting: () => 'Submitting the prompt…',
  'awaiting-approval': () => 'Awaiting approval',
};

function acRunText(cfg, run) {
  if (!run) return cfg.enabled ? 'Enabled — not started (press Start)' : 'Not started';
  if (run.status === 'running') return `Running · ${(AC_PHASE[run.phase] || (() => run.phase))(run)}`;
  if (run.status === 'paused') return 'Paused — press Resume to continue';
  if (run.status === 'completed') return `Completed · ${STOP_TEXT[run.stopReason] || run.stopReason}`;
  return `Stopped · ${STOP_TEXT[run.stopReason] || run.stopReason || ''}`;
}

function autoContinueBox(a) {
  const cfg = { ...AC_DEFAULTS, ...(state.ac.config[a.id] || {}) };
  const run = state.ac.runs[a.id] || null;
  const active = run && ['running', 'paused'].includes(run.status);
  const unattended = supports(adapterForTarget(a.targetId)?.id, 'unattendedSubmission');
  const setCfg = (patch) => call('acConfig', { agentId: a.id, patch }).catch(showErr);
  const toggle = el('label', { class: 'check ac-toggle' },
    el('input', { type: 'checkbox', 'data-testid': 'ac-enabled', checked: cfg.enabled, onchange: (e) => setCfg({ enabled: e.target.checked }) }),
    unattended ? 'Auto Continue' : 'Auto Prepare');
  if (!cfg.enabled) return el('div', { class: 'ac off', 'data-testid': 'ac' }, toggle);
  const [rl] = READINESS[readiness.get(a.id)] || READINESS.UNKNOWN;
  const awaiting = run?.status === 'running' && run.phase === 'awaiting-approval';
  const missionActive = supervisionCards(state.orch).some(r=>r.worker===a.id || r.supervisor===a.id);
  const startWhy = missionActive ? 'Complete or cancel the supervised mission before starting Auto Continue' : a.review ? 'Resolve the review warning first'
    : a.connection !== 'connected' ? 'Open the saved conversation first; press Start again after it reconnects'
    : active ? 'Already running or paused'
    : `Start this agent's run (max ${cfg.maxCycles} cycles)`;
  return el('div', { class: `ac${awaiting ? ' awaiting' : ''}`, 'data-testid': 'ac' },
    toggle,
    missionActive ? el('div',{class:'small muted','data-testid':'mission-ac-hold'},'Standalone Auto Continue is unavailable while a supervised mission is active.') : null,
    el('div', { class: 'muted small', 'data-testid': 'ac-mode' }, unattended
      ? 'Auto Continue — starts with Start and sends once per verified cycle, up to your limit.'
      : 'Auto Prepare — stages the prompt and waits for your approval before each send.'),
    el('label', null, 'Continuation prompt',
      el('textarea', { rows: '2', dir: 'auto', maxlength: String(AC_LIMITS.promptMax), 'data-testid': 'ac-prompt', disabled: active, onchange: (e) => setCfg({ prompt: e.target.value }) }, cfg.prompt)),
    el('label', null, 'Maximum execution cycles',
      el('input', { type: 'number', min: String(AC_LIMITS.cyclesMin), max: String(AC_LIMITS.cyclesMax), value: String(cfg.maxCycles), 'data-testid': 'ac-max', disabled: active, onchange: (e) => setCfg({ maxCycles: Number(e.target.value) }) })),
    el('div', { class: 'small ac-line' },
      el('span', null, 'Cycles ', el('strong', { 'data-testid': 'ac-cycles' }, `${run?.cycles ?? 0} / ${active ? run.maxCycles : cfg.maxCycles}`)),
      el('span', null, ' · Status ', el('strong', { 'data-testid': 'ac-readiness' }, a.connection === 'connected' ? rl : 'Unknown'))),
    el('div', { class: `small ac-state ${run?.status || 'idle'}`, 'data-testid': 'ac-state' }, acRunText(cfg, run)),
    awaiting ? el('div', { class: 'review', 'data-testid': 'ac-awaiting' },
      el('div', null, 'Continuation prompt prepared. Nothing was sent.'),
      el('div', { class: 'small' }, 'Load it, tick Confirm and press Send to approve this one send.'),
      el('div', { class: 'row' }, el('button', { class: 'primary', 'data-testid': 'ac-load', onclick: () => loadContinuation(a.id) }, 'Load prompt'))) : null,
    el('div', { class: 'row', style: 'margin:0' },
      el('button', { class: 'primary', 'data-testid': 'ac-start', disabled: missionActive || active || a.connection === 'ambiguous' || !!a.review, title: startWhy, onclick: () => call('acStart', { agentId: a.id }).then(r => { if (r?.recovered) setStatus('Saved conversation opened. Press Start again once connected; nothing was sent.', 'warn'); }).catch(showErr) }, 'Start'),
      run?.status === 'paused'
        ? el('button', { 'data-testid': 'ac-resume', disabled: missionActive, onclick: () => call('acResume', { agentId: a.id }).catch(showErr) }, 'Resume')
        : el('button', { 'data-testid': 'ac-pause', disabled: run?.status !== 'running', onclick: () => call('acPause', { agentId: a.id }).catch(showErr) }, 'Pause'),
      el('button', { class: 'danger', 'data-testid': 'ac-stop', disabled: !active, onclick: () => call('acStop', { agentId: a.id }).catch(showErr) }, 'Stop')));
}

// ---------- Auto Pilot (per agent): orchestrator-driven mission loop ----------
const AUTOPILOT_ERROR = {
  'capture-failed': 'Reply capture failed',
  'reply-storage-failed': 'Reply storage failed — result not processed',
  'packet-capture-truncated': 'Reply exceeded the capture safety limit — incomplete data not accepted',
  'step-budget': 'Auto Pilot step budget reached — re-enable to continue',
  'rate-cap': 'Hourly Auto Pilot send cap reached',
  'uncertain-submission': 'An Auto Pilot send has an uncertain outcome — not retried',
  'packet-invalid-json': 'Reply was not a valid supervision packet',
  'packet-identity-mismatch': 'Reply packet does not match the pending unit',
  'orchestration-paused': 'Orchestration is paused',
};

function autoPilotBox(a, {prefix='autopilot', compact=false}={}) {
  const cfg = { ...AUTOPILOT_DEFAULTS, ...(state.autopilot.config[a.id] || {}) };
  const rt = state.autopilot.runtime[a.id] || {};
  const setCfg = (patch) => call('autoPilotConfig', { agentId: a.id, patch }).catch(showErr);
  const toggle = el('label', { class: 'check ac-toggle' },
    el('input', { type: 'checkbox', 'data-testid': prefix+'-enabled', checked: cfg.enabled, onchange: (e) => setCfg({ enabled: e.target.checked }) }),
    'Auto Pilot');
  if (!cfg.enabled) return el('div', { class: 'ac off', 'data-testid': prefix }, toggle);
  const lengthError = /^packet-invalid-text-length:([^:]+):(\d+):(\d+)$/.exec(rt.lastError || '');
  const errorText = lengthError ? `${lengthError[1]}: ${lengthError[2]} characters (limit ${lengthError[3]}); required fields cannot be empty.` : AUTOPILOT_ERROR[rt.lastError] || rt.lastError;
  const packetInfo = rt.lastPacket ? ` · packet accepted (${rt.lastPacket.status === 'failed' ? 'work incomplete' : rt.lastPacket.status}) ${new Date(rt.lastPacket.at).toLocaleTimeString()}` : '';
  const rejected = rt.awaitingReply && /^packet-/.test(rt.lastError || '');
  const status = rt.lastReplyAt
    ? `Last reply ${new Date(rt.lastReplyAt).toLocaleTimeString()}${rejected ? ' · reply received, validation failed' : rt.awaitingReply ? ' · awaiting reply' : ''}${packetInfo}`
    : 'No reply captured yet';
  return el('div', { class: 'ac', 'data-testid': prefix },
    toggle,
    el('div', { class: 'muted small' }, 'Auto Pilot — sends prepared mission instructions and feeds replies back to the orchestrator as supervision packets. The supervisor decides every next step.'),
    el('label', null, 'Maximum auto steps',
      el('input', { type: 'number', min: String(AUTOPILOT_LIMITS.stepsMin), max: String(AUTOPILOT_LIMITS.stepsMax), value: String(cfg.maxSteps), 'data-testid': prefix+'-maxsteps', onchange: (e) => setCfg({ maxSteps: Number(e.target.value) }) })),
    el('div', { class: 'small ac-line' }, el('span', null, 'Status ', el('strong', { 'data-testid': prefix+'-status' }, `${status} · ${rt.stepsUsed || 0}/${cfg.maxSteps} auto sends`))),
    !compact && rt.lastReplyPreview ? el('div', { class: 'small muted', 'data-testid': prefix+'-preview', dir: 'auto' }, rt.lastReplyPreview) : null,
    rt.lastError ? el('div', { class: 'review small', 'data-testid': prefix+'-error' }, errorText) : null);
}

async function loadContinuation(agentId) {
  const a = state.agents.find((x) => x.id === agentId);
  const run = state.ac.runs[agentId];
  if (!a || run?.phase !== 'awaiting-approval') return setStatus('No continuation is awaiting approval for this agent.', 'warn');
  if (state.settings.selectedAgentId !== a.id) await call('selectAgent', { agentId: a.id }).catch(showErr);
  state.settings.selectedAgentId = a.id;
  state.taskRef = null;
  $('cmd').value = run.staged?.prompt || run.prompt;
  $('live-confirm').checked = false;
  setStatus(`Continuation for ${a.name} loaded. Review it, tick Confirm and press Send — one send per approval.`, 'ok');
  renderAll();
  if(isWorkspace&&document.body.dataset.workspaceScreen!=='advanced')navigateWorkspace('agents');
  $('cmd').scrollIntoView({ block: 'center' });
}

const projectLabels = () => Object.values(state.orch?.projects || {}).filter(p => !p.mock).map(p => p.name);
let editingAgentId = null;
function editAgentGroup(agentId) {
  const agent = state.agents.find(a => a.id === agentId);
  if (!agent) return;
  const dlg = $('agent-group-dialog');
  if (dlg.open) return;
  editingAgentId = agentId;
  $('agent-group-title').textContent = 'Edit project group — ' + agent.name;
  $('agent-group-input').value = workspaceGroupLabel(agent);
  $('agent-group-options').replaceChildren(...workspaceGroupOptions(state.agents, projectLabels()).map(name => el('option', { value: name })));
  $('agent-group-error').textContent = '';
  dlg.showModal();
  $('agent-group-input').focus();
  $('agent-group-input').select();
}
$('agent-group-form').addEventListener('submit', async e => {
  e.preventDefault();
  if (!editingAgentId || $('agent-group-save').disabled) return;
  const id = editingAgentId;
  $('agent-group-save').disabled = true;
  $('agent-group-cancel').disabled = true;
  try {
    await call('editAgentGroup', { agentId: id, group: $('agent-group-input').value });
    $('agent-group-dialog').close();
    setStatus('Project group updated.', 'ok');
  } catch (err) { $('agent-group-error').textContent = ERRORS[err.message] || err.message; }
  finally { $('agent-group-save').disabled = false; $('agent-group-cancel').disabled = false; }
});
$('agent-group-cancel').addEventListener('click', () => $('agent-group-dialog').close());
$('agent-group-dialog').addEventListener('cancel', e => { if ($('agent-group-save').disabled) e.preventDefault(); });
$('agent-group-dialog').addEventListener('close', () => { editingAgentId = null; });

async function removeAgent(a) {
  const btn = document.querySelector(`[data-agent-id="${a.id}"] [data-testid=remove]`);
  if (btn && btn.dataset.armed !== '1') { btn.dataset.armed = '1'; btn.textContent = 'Confirm remove'; return; }
  await call('removeAgent', { agentId: a.id }).catch(showErr);
}

async function renderTabs() {
  const list = $('tab-list');
  if (!$('add-box').open) return;
  const tabs = await chrome.tabs.query({});
  const registered = state.agents.map(a=>a.conversationUrl);
  list.replaceChildren();
  const candidates = tabs.map((t) => ({ t, c: classifyUrl(t.url || '') })).filter((x) => x.c.ok);
  if (!candidates.length) list.append(el('li', { class: 'muted small' }, 'No conversation tabs open (ChatGPT, Freebuff, Gemini or the local mock).'));
  for (const { t, c } of candidates) {
    const taken = registered.some(url=>sameConversation(c,url));
    list.append(el('li', { class: 'tabitem', 'data-testid': 'tab-item', dataset: { tabId: String(t.id) } },
      el('div', null, t.title || c.canonicalUrl),
      el('div', { class: 'meta' }, `${targetLabel(c.targetId)} · tab ${t.id} · ${c.canonicalUrl}`),
      el('div', { class: 'row', style: 'margin:0' },
        el('button', { class: 'ghost', disabled: taken, 'data-testid': 'use-tab', onclick: () => startAdd(t, c) }, taken ? 'Already an agent' : 'Add as agent'))));
  }
}

function startAdd(tab, c) {
  state.pendingTab = tab.id;
  $('add-target').textContent = `Binding to ${c.canonicalUrl} (tab ${tab.id})`;
  $('add-form').hidden = false;
  const projects=Object.values(state.orch?.projects||{}).filter(p=>!p.mock);
  $('add-orch-project').replaceChildren(el('option',{value:''},'Not assigned yet'),...projects.map(p=>el('option',{value:p.id},p.name)));
  $('add-role').value='executor';
  $('add-role').disabled=true;
  $('add-name').focus();
}

function renderWorkspace() {
  const ws = $('ws');
  const a = selected();
  ws.replaceChildren();
  if (!a) { ws.append(el('p', { class: 'muted' }, 'Select an agent.')); return; }
  const [label, cls] = CONN[a.connection] || CONN.unknown;
  ws.append(
    el('div', null, el('strong', null, a.name), ' — ', a.project, ' · ', a.environment || 'Test'),
    el('div', { class: 'meta muted small' }, `Conversation ${a.conversationId}`),
    el('div', { class: 'meta muted small' }, a.tabId == null ? 'No tab yet · ' : `Tab ${a.tabId} · `, el('span', { class: `st ${cls}` }, label)),
    el('div', { class: 'muted small' }, `Last action: ${a.lastAction ? `${a.lastAction.type}${a.lastAction.detail ? ` (${a.lastAction.detail})` : ''} at ${new Date(a.lastAction.at).toLocaleTimeString()}` : '—'}`),
    el('div', { class: 'row' }, el('button', { class: 'ghost', 'data-testid': 'focus-tab', onclick: () => call('focusAgentTab', { agentId: a.id }).catch(showErr) }, 'Show conversation tab')),
    el('p', { class: 'muted small' }, 'The real Chrome tab stays in the main browser area; this panel sits beside it.'));
  if (a.review) {
    ws.append(el('div', { class: 'review', 'data-testid': 'review' },
      el('div', null, a.review.reason),
      el('div', { class: 'small' }, 'Look at the conversation yourself. The controller will not resend.'),
      el('div', { class: 'row' }, el('button', { 'data-testid': 'ack', onclick: () => call('acknowledgeReview', { agentId: a.id }).catch(showErr) }, 'I checked — allow new commands'))));
  }
}

// ---------- task association (Phase 02) ----------
function stepFor(agentId) {
  const o = state.orch;
  if (!o || !agentId) return null;
  const units = Object.values(o.tasks).filter((t) => t.agentId === agentId && (t.status === 'awaiting-operator' || (t.status === 'awaiting-response' && !o.agents[agentId]?.adapterId?.startsWith('mock'))));
  return units.sort((x, y) => x.seq - y.seq)[0] || null;
}

function rootTitle(u) {
  const r = state.orch?.tasks[u.rootId];
  const g = r?.parentTaskId ? state.orch.tasks[r.parentTaskId] : null;
  return g ? `${g.title} › ${r.title}` : (r?.title || u.title);
}

/** Load a prepared instruction into the controller and associate the next send with its task step. */
async function loadInstruction(unitId) {
  const u = state.orch?.tasks[unitId];
  if (!u || u.status !== 'awaiting-operator' || !u.prepared) {
    setStatus('This step is no longer waiting for a send.', 'warn');
    return false;
  }
  // Only replace the exact tracked instruction for this same step (including a stale version).
  // Never replace an unrelated or edited controller draft.
  const hasOtherDraft = () => !!$('cmd').value.trim() &&
    !(state.taskRef?.unitId === unitId && state.taskRef.agentId === u.agentId && $('cmd').value === state.taskRef.text);
  if (hasOtherDraft()) {
    setStatus('Existing controller draft was preserved. Clear or detach it before loading this step.', 'warn');
    return false;
  }
  const agentId = u.agentId;
  if (state.settings.selectedAgentId !== agentId) await call('selectAgent', { agentId });
  if (hasOtherDraft()) {
    setStatus('Existing controller draft was preserved. No instruction loaded.', 'warn');
    return false;
  }
  const current = state.orch?.tasks[unitId];
  if (!current || current.status !== 'awaiting-operator' || current.agentId !== agentId || current.prepared !== u.prepared) {
    setStatus('This step changed. Reload it from the mission card.', 'warn');
    return false;
  }
  state.settings.selectedAgentId = agentId;
  state.taskRef = { unitId, agentId, text: u.prepared };
  $('cmd').value = u.prepared || '';
  $('live-confirm').checked = false;
  setStatus(`Instruction for “${rootTitle(u)}” loaded. Review it, confirm, then Send.`, 'ok');
  if(isWorkspace&&document.body.dataset.workspaceScreen!=='advanced')navigateWorkspace('agents');
  renderAll();
  return true;
}

const packetDialog=$('supervision-import-dialog');
const packetField=$('supervision-import-text');
const packetError=$('supervision-import-error');
const packetSubmit=$('supervision-import-submit');
const packetCancel=$('supervision-import-cancel');
const packetNext=$('supervision-import-next');
const packetSource=$('supervision-open-source');
let packetUnitId=null, packetSupervisorId=null, packetBusy=false;

function openSupervisorInbox(supervisorId) {
  const sv=state.orch?.agents?.[supervisorId];
  if(!sv||sv.role!=='supervisor'||sv.session==='retired'||packetDialog.open||packetBusy)return;
  packetSupervisorId=supervisorId;packetUnitId=null;
  packetField.value='';packetError.textContent='';
  $('supervision-import-title').textContent='Supervisor Inbox';
  $('supervision-import-note').textContent='Paste one copied supervisor plan, worker report or supervisor decision for '+sv.name+'. DRVO identifies the exact assigned mission and round. Import only accepts a pending response; no automatic reading or sending.';
  packetSource.disabled=true;
  packetDialog.showModal();
}

function importSupervisionPacket(unitId) {
  const u=state.orch?.tasks?.[unitId];
  const root=u&&state.orch.tasks[u.rootId];
  if(!u||u.status!=='awaiting-response'||!root?.mission||!(['work','review'].includes(u.kind)||usesPlanPacket(u,root)))return setStatus('No supervision response is awaiting import.','warn');
  if(packetDialog.open||packetBusy)return;
  packetSupervisorId=null;packetUnitId=unitId;
  packetField.value='';packetError.textContent='';
  $('supervision-import-title').textContent=u.kind==='plan'?'Import supervisor plan':u.kind==='review'?'Import supervisor decision':'Import worker result';
  $('supervision-import-note').textContent='Paste the response JSON (a single code fence is also accepted) from '+(state.orch.agents[u.agentId]?.name||u.agentId)+' for '+root.title+'. No automatic send.';
  packetSource.disabled=!registryPeer(u.agentId);
  packetDialog.showModal();
}
packetSource.addEventListener('click',()=>{
  const u=state.orch?.tasks?.[packetUnitId];
  if(!u||u.status!=='awaiting-response'||!registryPeer(u.agentId))return setStatus('Source conversation is no longer available.','warn');
  call('focusAgentTab',{agentId:u.agentId}).catch(showErr);
});
async function loadNextAfterImport(rootId) {
  // Refresh authoritative state after the import, not a possibly stale UI snapshot.
  let snapshot=await call('orchStatus');
  let next=snapshot.tasks?.[snapshot.nextActions?.[rootId]?.unitId];
  // A workflow plan can advance to a child root. Keep that route in the
  // workflow card, rather than pulling the operator back into Command Controller.
  const importedRoot=snapshot.tasks?.[rootId];
  const workflow=importedRoot?.kind==='group'?importedRoot:snapshot.tasks?.[importedRoot?.parentTaskId];
  if(workflow?.kind==='group'&&workflow.id.startsWith('wf-')){
    state.orch=snapshot;
    renderAll();
    setStatus('Response recorded. Review the next step on the workflow card. No message sent.','ok');
    return null;
  }
  if(!next||next.rootId!==rootId){
    setStatus('Response recorded. '+(snapshot.nextActions?.[rootId]?.text||'No next instruction is ready.'),'ok');
    return null;
  }
  if($('cmd').value.trim()){
    setStatus('Response recorded. Check the mission card for the next step. Existing controller draft was preserved.','warn');
    return null;
  }
  // A closed destination cannot prepare a step until Chrome reconnects it. Only recover
  // an otherwise eligible queued unit, never bypass a pause, dependency or review hold.
  let opened=false;
  const agent=snapshot.agents?.[next.agentId], root=snapshot.tasks[rootId];
  if(next.status==='queued' && agent?.session==='active' && !agent.availability?.ok &&
    ['tab-closed','tab-loading','tab-discarded','unknown'].includes(agent.availability?.reason) &&
    !['paused','stopped'].includes(snapshot.run) && !root.missionPaused && !root.cancelled &&
    !snapshot.projects?.[next.projectId]?.paused && !next.waitingOn?.length && !next.waitingOnResource &&
    (!next.requiresApproval||next.approvedToRun) &&
    !Object.values(snapshot.tasks).some(t=>t.agentId===next.agentId&&['awaiting-operator','awaiting-response','sending','dispatching','needs-review'].includes(t.status))) {
    const expected=next.id;
    await call('focusAgentTab',{agentId:next.agentId});
    opened=true;
    snapshot=await call('orchStatus');
    next=snapshot.tasks?.[snapshot.nextActions?.[rootId]?.unitId];
    if(next?.id!==expected || next.status!=='awaiting-operator'||!next.prepared){
      setStatus('Response recorded. Next chat opened. Load the instruction from the mission card once it is ready. Nothing sent.','ok');
      return null;
    }
  }
  if(next.status!=='awaiting-operator'||!next.prepared){
    setStatus('Response recorded. '+(snapshot.nextActions?.[rootId]?.text||'No next instruction is ready.'),'ok');
    return null;
  }
  state.orch=snapshot;
  if (!await loadInstruction(next.id)) return null;
  return opened ? null : next.agentId;
}
$('supervision-import-form').addEventListener('submit',async e=>{
  e.preventDefault();
  if(packetBusy||(!packetUnitId&&!packetSupervisorId)||!packetDialog.open)return;
  const loadNext=e.submitter===packetNext;
  let rootId=state.orch?.tasks?.[packetUnitId]?.rootId;
  packetBusy=true;packetSubmit.disabled=true;packetCancel.disabled=true;packetNext.disabled=true;packetSource.disabled=true;packetError.textContent='';
  try{
    if(packetSupervisorId){
      const result=await call('supervisorInboxPacket',{supervisorId:packetSupervisorId,raw:packetField.value});
      rootId=result.rootId;
      setStatus('Response routed to '+(state.orch?.tasks?.[rootId]?.title||rootId)+'. No message sent.','ok');
    }else{
      await call('operatorPacket',{unitId:packetUnitId,raw:packetField.value});
      setStatus('Response packet recorded.','ok');
    }
    let nextAgentId=null;
    if(loadNext&&rootId){
      try{nextAgentId=await loadNextAfterImport(rootId);}catch(err){setStatus('Response recorded. Next instruction could not be loaded: '+(err?.message||err),'warn');}
    }
    if(nextAgentId && state.taskRef?.agentId===nextAgentId && state.settings.selectedAgentId===nextAgentId){
      try{await call('focusAgentTab',{agentId:nextAgentId});}
      catch(err){setStatus('Response recorded and instruction loaded. Could not open next chat: '+(err?.message||err),'warn');}
    }
    packetDialog.close();
  }catch(err){
    packetError.textContent=String(err?.message||err);
    showErr(err);
  }finally{packetBusy=false;packetSubmit.disabled=false;packetCancel.disabled=false;packetNext.disabled=false;packetSource.disabled=!registryPeer(state.orch?.tasks?.[packetUnitId]?.agentId);}
});
packetCancel.addEventListener('click',()=>{if(!packetBusy)packetDialog.close();});
packetDialog.addEventListener('cancel',e=>{if(packetBusy)e.preventDefault();});
packetDialog.addEventListener('close',()=>{
  if(packetDialog.open)return;
  packetUnitId=null;packetSupervisorId=null;packetField.value='';packetError.textContent='';
});

function renderTaskStep() {
  const a = selected();
  const box = $('task-step');
  if (state.taskRef && (!a || state.taskRef.agentId !== a.id || state.orch?.tasks[state.taskRef.unitId]?.status !== 'awaiting-operator')) {
    // the step is no longer waiting for this send: never leave its text behind for an untracked send
    if ($('cmd').value === state.taskRef.text) { $('cmd').value = ''; $('live-confirm').checked = false; }
    state.taskRef = null;
  }
  const u = a ? stepFor(a.id) : null;
  box.replaceChildren();
  if (state.taskRef) {
    const t = state.orch.tasks[state.taskRef.unitId];
    const structured=!!(state.orch.tasks[t.rootId]?.mission && ['work','review','plan'].includes(t.kind));
    const stale=(t.evidenceRefreshRequired || structured) && state.taskRef.text!==t.prepared;
    if(stale){
      $('live-confirm').checked=false;
      box.append(el('div',{class:'warn-text small','data-testid':'mission-stale-instruction'},'The prepared instruction has changed. Reload it before sending.'),el('button',{'data-testid':'reload-mission-instruction',onclick:()=>loadInstruction(t.id)},'Reload instruction'));
    }
    box.append(el('div', null, el('strong', null, 'Task step: '), `${t.kind} · ${rootTitle(t)}`),
      el('div', { class: 'muted small' }, structured ? `Step ${t.id}. Mission instructions are locked to preserve the owner scope and evidence. Detach to enter a separate command.` : `Step ${t.id}. You may edit the text; the sent version is fingerprinted and recorded with the task.`),
      el('div', { class: 'row' }, el('button', { class: 'ghost', 'data-testid': 'detach-task', onclick: () => { if (structured || $('cmd').value === state.taskRef.text) $('cmd').value = ''; $('live-confirm').checked = false; state.taskRef = null; renderAll(); } }, 'Detach from task')));
  } else if (u && u.status === 'awaiting-operator') {
    box.append(el('div', null, el('strong', null, 'Prepared: '), `${u.kind} · ${rootTitle(u)}`),
      el('div', { class: 'row' }, el('button', { class: 'primary', 'data-testid': 'load-step', onclick: () => loadInstruction(u.id) }, 'Load instruction')));
  } else if (u) {
    if (state.orch?.tasks?.[u.rootId]?.mission && (['work','review'].includes(u.kind)||usesPlanPacket(u,state.orch.tasks[u.rootId]))) {
      box.append(el('div', { class: 'row' }, el('button', { class: 'primary', 'data-testid': 'import-supervision-packet', onclick: () => importSupervisionPacket(u.id) }, u.kind === 'plan' ? 'Import supervisor plan' : u.kind === 'review' ? 'Import supervisor decision' : 'Import worker result')));
    }
    box.append(el('div', null, el('strong', null, 'Waiting for you: '), `record the ${u.kind === 'review' ? 'review verdict' : 'result'} of “${rootTitle(u)}” in the workspace.`));
  }
  box.hidden = !box.childNodes.length;
}

function renderController() {
  const a = selected();
  const rt = a ? state.runtime[a.id] : null;
  const phase = rt?.phase || 'idle';
  $('phase').textContent = phase === 'armed' ? 'armed — Stop to cancel' : phase;
  $('phase').className = `pill${phase !== 'idle' ? ' busy' : ''}`;
  const live = isLiveTarget(a?.targetId);
  $('live-confirm-row').hidden = !live;
  const loaded=state.taskRef && state.orch?.tasks[state.taskRef.unitId];
  const structured=!!(loaded && state.orch?.tasks[loaded.rootId]?.mission && ['work','review','plan'].includes(loaded.kind));
  const stale=loaded && (loaded.evidenceRefreshRequired || structured) && state.taskRef.text!==loaded.prepared;
  $('cmd').readOnly = structured;
  $('btn-testmsg').disabled = structured;
  $('btn-send').disabled = !!stale || (structured && $('cmd').value!==loaded.prepared) || !a || phase !== 'idle' || !!a.review || !$('cmd').value.trim() || (live && (!state.settings.liveEnabled || (state.settings.liveAutoConfirm !== true && !$('live-confirm').checked)));
  $('btn-stop').disabled = !a || phase === 'idle' || phase === 'submitting';
  const cmd = $('cmd').value.trim();
  $('preview').hidden = !(a && cmd);
  if (a && cmd) $('preview').textContent = `→ ${a.name} (${a.conversationId}${live ? `, LIVE ${targetLabel(a.targetId)}` : ', local mock'})${state.taskRef ? ` · task step ${state.taskRef.unitId}` : ''}:\n${cmd}`;
}

function renderSyncWarning() {
  const fault=state.syncQueueFault;
  const status=state.syncStatus;
  const blocked=status?.state==='blocked' && status.blockedEvent;
  const node=$('sync-warning');
  node.hidden=!(fault||blocked);
  node.textContent=fault?'Database sync requires attention: a record could not be queued ('+fault.reason+'). Existing queued data was preserved.':
    blocked?'Database sync is blocked. Pending records are preserved; no confirmed data was discarded.': '';
}
function renderSettings() {
  renderSyncWarning();
  $('live-enabled').checked = !!state.settings.liveEnabled;
  $('live-enabled').disabled = !state.livePerm && !state.settings.liveEnabled;
  $('perm-state').textContent = `${state.livePerm ? 'ChatGPT & Freebuff site access: granted' : 'ChatGPT & Freebuff site access: not granted'} · Gemini: ${state.geminiPerm ? 'granted' : 'not granted'}`;
  $('btn-grant').hidden = state.livePerm && state.geminiPerm;
  // Global live-send status is prominent in the header in BOTH views (workspace renderHeader mirrors this).
  const on = !!state.settings.liveEnabled;
  const autoConfirm = state.settings.liveAutoConfirm === true;
  $('live-autoconfirm').checked = autoConfirm;
  $('live-badge').textContent = on ? (autoConfirm ? 'Live sends ON · auto-confirm' : 'Live sends ON · manual sends require confirmation') : 'Live sends OFF';
  $('live-badge').className = `pill ${on ? 'warnp' : ''}`;
}

function renderLog() {
  const names = Object.fromEntries(state.agents.map((a) => [a.id, a.name]));
  const ol = $('log');
  ol.replaceChildren(...state.log.slice().reverse().map((e) =>
    el('li', { class: e.level, 'data-event': e.event },
      el('span', { class: 't' }, new Date(e.t).toLocaleTimeString(), ' '),
      `${e.event}${e.agentId ? ` [${names[e.agentId] || e.agentId.slice(0, 6)}]` : ''}: ${e.msg}`)));
}

// ---------- installation / update status ----------
let updateNoticeChecking = false, updateNoticeCheckedAt = 0, updateNoticeGeneration = 0;
function renderApprovedUpdateNotice(notice) {
  const button = $('approved-update-button');
  const result = updateNoticeLabel(notice, chrome.runtime.getManifest().version);
  button.textContent = result.label;
  button.title = result.title;
  button.classList.toggle('update-available', result.available);
}
async function refreshApprovedUpdateNotice() {
  if (document.hidden || updateNoticeChecking || Date.now() - updateNoticeCheckedAt < 60_000) return;
  updateNoticeChecking = true; updateNoticeCheckedAt = Date.now();
  const generation = ++updateNoticeGeneration;
  try {
    const notice = await getUpdateNotice();
    if (generation === updateNoticeGeneration) renderApprovedUpdateNotice(notice);
    if (!document.hidden && !document.querySelector('dialog[open]') && !automaticDraftPresent()) {
      void call('automaticUpdateTick').catch(()=>{});
    }
  } finally { updateNoticeChecking = false; }
}
const updateDialog = $('inline-update-dialog');
let inlineBusy = false, inlineRefresh = false, inlineTimer = null;
const updateText = text => { $('inline-update-status').textContent = text; };
function disableInlineActions() {
  for (const id of ['install','rollback','reload']) $('inline-update-'+id).disabled = true;
}
function updateDraftPresent() {
  return !!$('cmd').value.trim();
}
function automaticDraftPresent(){
  if(updateDraftPresent()||document.activeElement?.matches('input,textarea,select,[contenteditable=true]'))return true;
  return [...document.querySelectorAll('textarea,input[type=text],input[type=url],input[type=number],input:not([type])')]
    .some(el=>el.value!==el.defaultValue && !!el.value.trim());
}
const automaticCheckbox=$('inline-update-automatic');
chrome.storage.local.get(AUTO_UPDATE_KEY).then(s=>{automaticCheckbox.checked=s[AUTO_UPDATE_KEY]!==false;});
chrome.storage.onChanged.addListener((changes,area)=>{
  if(area==='local'&&changes[AUTO_UPDATE_KEY])automaticCheckbox.checked=changes[AUTO_UPDATE_KEY].newValue!==false;
});
automaticCheckbox.addEventListener('change',()=>chrome.storage.local.set({[AUTO_UPDATE_KEY]:automaticCheckbox.checked}).catch(()=>{}));
async function renderInlineUpdate(force = false) {
  if (!updateDialog.open || inlineBusy || inlineRefresh) return;
  inlineRefresh = true;
  disableInlineActions();
  try {
    const local = await call('inlineUpdateStatus');
    const generation = ++updateNoticeGeneration;
    const notice = local.hold && !local.deployment ? null : await getUpdateNotice({refresh: force === true && !local.hold});
    if (generation === updateNoticeGeneration && !(local.hold && !local.deployment)) {
      renderApprovedUpdateNotice(notice);
      updateNoticeCheckedAt = Date.now();
    }
    if (!updateDialog.open) return;
    const running = chrome.runtime.getManifest().version;
    $('inline-update-running').textContent = 'v'+running;
    $('inline-update-latest').textContent = notice?.latest || 'Unavailable';
    const notes = $('inline-update-notes');
    notes.hidden = !/^v\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(notice?.latest || '');
    if (!notes.hidden) notes.href = 'https://github.com/tarek-saad-dev/DRVO-Agent-Control/releases/tag/'+notice.latest;
    const staged = local.deployment?.state === 'reload-required';
    const job = local.job;
    if (local.hold && (!job || !['done','failed'].includes(job.state))) {
      updateText(job?.state === 'running' ? 'Downloading and verifying the signed package…' : 'Update outcome unknown. Check again; no automatic retry.');
    } else if (staged && (!local.hold || job?.state === 'done')) {
      updateText('Verified package ready. Restart & Apply when idle.');
      $('inline-update-reload').disabled = !local.idle || updateDraftPresent();
    } else if (local.hold) {
      updateText('Update needs recovery. Do not reinstall or start agents; use the advanced local Update Center.');
    } else if (job?.state === 'failed') {
      updateText(job.error || 'Update failed. No automatic retry.');
    } else if (!local.idle || updateDraftPresent()) {
      updateText('Finish agent runs and save or clear the command draft before updating.');
    } else {
      updateText(!notice ? 'Update service unavailable. Check local backend and pairing.' : notice.extension?.update ? 'Signed update available.' : 'You are up to date.');
    }
    if (!local.hold && !staged && local.deployment?.state === 'current' && local.idle && !updateDraftPresent()) {
      $('inline-update-install').disabled = !notice?.extension?.update || !/^v\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(notice.latest || '');
      $('inline-update-rollback').disabled = notice?.extension?.rollback !== true;
    }
    if (local.hold && job?.state === 'running' && updateDialog.open) {
      clearTimeout(inlineTimer);
      inlineTimer = setTimeout(renderInlineUpdate, 2000);
    }
  } catch(e) { updateText(e.message); }
  finally { inlineRefresh = false; }
}
function openInlineUpdate(event) {
  event?.preventDefault();
  if (!updateDialog.open) updateDialog.showModal();
  renderInlineUpdate(true);
}
async function performInlineUpdate(command) {
  if (inlineBusy || updateDraftPresent()) return;
  if (command === 'rollback' && !confirm('Return to the previous verified extension package?')) return;
  inlineBusy = true; disableInlineActions();
  updateText(command === 'reload' ? 'Restarting DRVO and reopening Workspace…' : 'Starting verified local update…');
  try {
    await call(command === 'reload' ? 'inlineUpdateReload' : 'inlineUpdateStart', { command });
  } catch(e) { updateText(e.message); }
  finally { inlineBusy = false; if(command !== 'reload') renderInlineUpdate(); else $('inline-update-refresh').disabled = false; }
}
$('approved-update-button').addEventListener('click', openInlineUpdate);
$('update-banner').addEventListener('click', openInlineUpdate);
$('inline-update-nav').addEventListener('click', openInlineUpdate);
$('inline-update-close').addEventListener('click', () => updateDialog.close());
updateDialog.addEventListener('close', () => clearTimeout(inlineTimer));
$('inline-update-refresh').addEventListener('click', () => renderInlineUpdate(true));
$('inline-update-install').addEventListener('click', () => performInlineUpdate('install'));
$('inline-update-rollback').addEventListener('click', () => performInlineUpdate('rollback'));
$('inline-update-reload').addEventListener('click', () => performInlineUpdate('reload'));
document.addEventListener('visibilitychange', refreshApprovedUpdateNotice);
setInterval(refreshApprovedUpdateNotice, 60_000);
refreshApprovedUpdateNotice();

async function renderDeploy() {
  $('version').textContent = `v${chrome.runtime.getManifest().version}`;
  try {
    const d = await call('deployStatus');
    const u = d.updateState;
    const h = d.deployHealth;
    const mode = d.deployInfo?.mode === 'stable-folder' ? 'stable installation folder' : 'release folder';
    $('deploy-info').textContent = `Installed v${d.running} from the ${mode}${d.deployInfo?.previousVersion ? ` · rollback target v${d.deployInfo.previousVersion}` : ''}${h ? ` · last update ${h.from} → ${h.version}: ${h.ok ? 'health OK' : 'health check FAILED'}` : ''}`;
    const show = u && ['reload-required', 'deferred', 'incomplete', 'refused'].includes(u.state);
    $('update-banner').hidden = !show;
    $('update-banner').style.cursor = show ? 'pointer' : '';
    if (show) $('update-banner').textContent = u.state === 'reload-required'
      ? `DRVO ${u.deployed} is verified and ready. Automatic updates apply when idle; manual updates use Update Center.`
      : u.state === 'deferred'
      ? `DRVO ${u.deployed} is staged. Click here — it applies automatically once no send is in progress.`
      : `Deployed files (v${u.deployed}) were not applied: ${u.reason}. The running version v${u.running} stays active.`;
  } catch { /* service worker starting */ }
}

function renderAll() { renderAgents(); renderWorkspace(); renderTaskStep(); renderController(); renderSettings(); renderLog(); renderTabs(); ws?.render(); }
let ws = null;

function showErr(e) { setStatus(ERRORS[e.message] || e.message, 'err'); }

// ---------- execution requests prepared in the Memory Center (the human still reviews, confirms and sends) ----------
async function refreshExecQueue() {
  const a = selected();
  const box = $('exec-queue');
  box.replaceChildren();
  const list = a ? await call('executionQueue', { agentId: a.id }).catch(() => []) : [];
  box.hidden = !list.length;
  for (const q of list) {
    const b = el('button', { class: 'ghost' }, 'Load');
    b.addEventListener('click', () => {
      state.execRef = { requestId: q.requestId, agentId: a.id, text: q.prompt };
      $('cmd').value = q.prompt; $('live-confirm').checked = false;
      setStatus(`Task “${q.title}” loaded from the Memory Center. Review it, confirm, then Send.`, 'ok');
      renderController();
    });
    box.appendChild(el('div', { class: 'row' }, el('span', { class: 'small' }, `Prepared task: ${q.title}`), b));
  }
}
// Agent hub (read-only summary from the local backend): inbox, tasks, review/info requests, decisions, next action.
async function refreshHub() {
  const a = selected();
  const box = $('agent-hub');
  box.replaceChildren();
  const hub = a ? await call('agentHub', { agentId: a.id }).catch(() => null) : null;
  if (!hub) { box.hidden = true; return; }
  const rows = [
    ['Inbox', (hub.inbox || []).length], ['Tasks', (hub.taskQueue || []).length], ['Reviews', (hub.reviewRequests || []).length],
    ['Questions', (hub.informationRequests || []).length], ['Decisions', (hub.pendingDecisions || []).length],
  ].filter(([, n]) => n > 0);
  box.hidden = !rows.length && !hub.nextAction;
  if (rows.length) box.appendChild(el('div', { class: 'small' }, rows.map(([k, n]) => `${k}: ${n}`).join(' · ')));
  if (hub.currentContext?.currentTask) box.appendChild(el('div', { class: 'small' }, `Current task: ${hub.currentContext.currentTask}`));
  if (hub.nextAction) box.appendChild(el('div', { class: 'small' }, `Next: ${hub.nextAction}`));
}
setInterval(() => { refreshExecQueue(); refreshHub(); }, 15000);
setTimeout(refreshHub, 1800);
setTimeout(refreshExecQueue, 1500);

// ---------- actions ----------
$('btn-send').addEventListener('click', async () => {
  const a = selected();
  if (!a) return;
  const command = $('cmd').value;
  const liveConfirmed = $('live-confirm').checked;
  $('btn-send').disabled = true;
  setStatus('Validating…');
  try {
    const unitId = state.taskRef?.agentId === a.id ? state.taskRef.unitId : null;
    const ex = state.execRef && state.execRef.agentId === a.id && state.execRef.text === command ? state.execRef.requestId : null;
    const r = await call('send', { agentId: a.id, command, liveConfirmed, unitId, executionRequestId: ex, preparedText: unitId ? state.taskRef.text : null });
    const kind = r.status === 'verified' ? 'ok' : r.status === 'stopped' || r.status === 'rejected' ? 'warn' : 'err';
    setStatus(r.status === 'verified' ? `Submitted once and verified.${unitId ? ' Recorded with the task — record the result when the agent has answered.' : ''}` : r.message, kind);
    if (r.status === 'verified') { $('cmd').value = ''; state.taskRef = null; state.execRef = null; refreshExecQueue(); }
  } catch (e) { showErr(e); }
  $('live-confirm').checked = false; // confirmation is single-use
  renderController();
});

$('btn-stop').addEventListener('click', async () => {
  const a = selected();
  if (!a) return;
  const r = await call('stop', { agentId: a.id }).catch(showErr);
  if (r && !r.stopped) setStatus(r.reason === 'already-submitting' ? 'Too late to stop: the single submission is already in progress.' : 'Nothing to stop.', 'warn');
});

$('cmd').addEventListener('input', () => { $('live-confirm').checked = false; renderController(); });
$('btn-testmsg').addEventListener('click', () => { $('cmd').value = 'Respond with DRVO_CONTROL_TEST_OK only.'; $('live-confirm').checked = false; renderController(); });
$('live-confirm').addEventListener('change', renderController);
$('btn-refresh').addEventListener('click', async () => {
  try { await call('revalidate'); await refreshReadiness(); } catch (error) { showErr(error); }
});
$('btn-workspace').addEventListener('click', () => call('openWorkspace').catch(showErr));
$('btn-clear-log').addEventListener('click', () => call('clearLog').catch(showErr));
$('add-box').addEventListener('toggle', renderTabs);
$('add-cancel').addEventListener('click', () => { $('add-form').hidden = true; state.pendingTab = null; });
$('add-orch-project').addEventListener('change',()=>{$('add-role').disabled=!$('add-orch-project').value;});
$('add-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  try {
    const projectId=$('add-orch-project').value||null;
    await call('addAgent', { tabId: state.pendingTab, name: $('add-name').value, project: $('add-project').value, environment: $('add-env').value, projectId, role:projectId?$('add-role').value:null });
    $('add-form').reset(); $('add-form').hidden = true; state.pendingTab = null;
    setStatus('Agent registered.', 'ok');
  } catch (e) { showErr(e); }
});
$('live-enabled').addEventListener('change', (e) => {
  // Optimistic: other storage updates re-render meanwhile and must not undo the operator's click.
  const want = e.target.checked;
  state.settings.liveEnabled = want;
  call('setSettings', { patch: { liveEnabled: want } }).catch(async (err) => {
    showErr(err);
    const { settings = {} } = await chrome.storage.local.get('settings');
    state.settings = { ...DEFAULT_SETTINGS, ...settings };
    renderAll();
  });
});
$('live-autoconfirm').addEventListener('change', (e) => {
  const want = e.target.checked;
  state.settings.liveAutoConfirm = want;
  call('setSettings', { patch: { liveAutoConfirm: want } }).catch(async (err) => {
    showErr(err);
    const { settings = {} } = await chrome.storage.local.get('settings');
    state.settings = { ...DEFAULT_SETTINGS, ...settings };
    renderAll();
  });
});
$('btn-grant').addEventListener('click', async () => {
  // Must run in the page on a user gesture; Chrome shows its own permission prompt.
  try {
    const ok = await chrome.permissions.request({ origins: LIVE_ORIGINS });
    // Gemini is an optional origin so an update never disables the extension.
    if (ok) await chrome.permissions.request({ origins: GEMINI_ORIGINS }).catch(() => false);
    setStatus(ok ? 'ChatGPT & Freebuff site access granted. Gemini access follows its prompt.' : 'Permission denied by user.', ok ? 'ok' : 'warn');
  } catch (e) { showErr(e); }
  await refreshPerm();
});

async function refreshPerm() {
  state.livePerm = await chrome.permissions.contains({ origins: LIVE_ORIGINS });
  state.geminiPerm = await chrome.permissions.contains({ origins: GEMINI_ORIGINS });
  renderSettings();
}

// ---------- state wiring (event-driven) ----------
async function load() {
  const { agents = [], settings = {}, log = [], autoContinue = {}, autoPilot = {}, syncQueueFault = null } = await chrome.storage.local.get(['agents', 'settings', 'log', 'autoContinue', 'autoPilot','syncQueueFault']);
  const { runtime = {}, orchestrator = null, promptReadiness = {}, autoContinueRuns = {}, autoPilotState = {}, syncStatus = null } = await chrome.storage.session.get(['runtime', 'orchestrator', 'promptReadiness', 'autoContinueRuns', 'autoPilotState','syncStatus']);
  state.syncQueueFault=syncQueueFault;
  state.syncStatus=syncStatus;
  Object.assign(state, { agents, settings: { ...DEFAULT_SETTINGS, ...settings }, log, runtime, orch: orchestrator, ac: { config: autoContinue, runs: autoContinueRuns }, autopilot: { config: autoPilot, runtime: autoPilotState.agents || {} } });
  applyReadinessMap(promptReadiness);
  await refreshPerm();
  renderAll();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if(area==='local'&&changes.syncQueueFault)state.syncQueueFault=changes.syncQueueFault.newValue||null;
  if(area==='session'&&changes.syncStatus)state.syncStatus=changes.syncStatus.newValue||null;
  // Sync telemetry is not a reason to rebuild all agent/mission cards.
  if(Object.keys(changes).every(k=>['syncQueueFault','syncStatus','syncOutbox'].includes(k))){renderSyncWarning();return;}
  if (area === 'local') {
    if (changes.agents) state.agents = changes.agents.newValue || [];
    if (changes.settings) {
      const next = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) };
      // A live confirmation applies to one agent + one command only.
      if (next.selectedAgentId !== state.settings.selectedAgentId) {
        $('live-confirm').checked = false;
        // Keep the association until renderTaskStep clears its exact text. Dropping it
        // here would leave a prepared instruction available as an unrelated command.
      }
      state.settings = next;
    }
    if (changes.log) state.log = changes.log.newValue || [];
    if (changes.autoContinue) state.ac.config = changes.autoContinue.newValue || {};
    if (changes.autoPilot) state.autopilot.config = changes.autoPilot.newValue || {};
  }
  if (area === 'session' && changes.autoContinueRuns) state.ac.runs = changes.autoContinueRuns.newValue || {};
  if (area === 'session' && changes.autoPilotState) state.autopilot.runtime = changes.autoPilotState.newValue?.agents || {};
  if (area === 'session' && changes.runtime) state.runtime = changes.runtime.newValue || {};
  if (area === 'session' && changes.orchestrator) state.orch = changes.orchestrator.newValue || null;
  if (area === 'session' && changes.promptReadiness) applyReadinessMap(changes.promptReadiness.newValue);
  if ((area === 'session' && (changes.updateState || changes.deployInfo)) || (area === 'local' && changes.deployHealth)) renderDeploy();
  renderAll();
});
chrome.permissions.onAdded.addListener(refreshPerm);
chrome.permissions.onRemoved.addListener(refreshPerm);
for (const ev of [chrome.tabs.onCreated, chrome.tabs.onRemoved, chrome.tabs.onUpdated]) ev.addListener(() => renderTabs());

load().then(async () => {
  call('revalidate').catch(() => {});
  try { state.orch = await call('orchStatus'); } catch { /* engine loading */ }
  call('checkUpdate').catch(() => {}).finally(renderDeploy);
  renderDeploy();
  if (isWorkspace) ws = initWorkspaceUI({ call, el, state, showErr, setStatus, loadInstruction, importSupervisionPacket, openSupervisorInbox, createMissionDialog, navigateWorkspace, renderProjectAutoPilot:a=>autoPilotBox(a,{prefix:'project-autopilot',compact:true}) });
  renderAll();
});
