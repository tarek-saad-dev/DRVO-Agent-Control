// Orchestration engine — one engine for every adapter, independent of the execution transport.
//
// Pure module: no chrome.* or DOM access, so it runs in Node tests and in the extension.
//
// Automatic dispatch happens ONLY for agents whose adapter declares `autonomousExecution`
// (the local mock adapters) and only through transports that declare `simulated === true`.
// Agents on the Chrome ChatGPT adapter are never dispatched by the engine: their next unit is
// PREPARED (status awaiting-operator) and the operator sends it through the Phase 01 submission
// engine with per-send confirmation; results and reviews are entered by the operator.
// LIVE_ORCHESTRATION_ENABLED stays false: no unattended live loops, no reading of ChatGPT output.
//
// Model (schema 2)
//   project   { id, name, mock, paused, decisions[], contracts{name:{...}} }
//   agent     persistent identity { id, name, role, projectId, adapterId, session,
//             conversation:{key,url,since}, conversations[] (replaced ones), availability }
//   root task (a unit of work) { id === rootId, kind work|group, requirements, criteria[],
//             dependsOn[], writes[], needsContracts[], blockers[], refs, tests[], commands[] }
//             kind 'group' = a major task whose checklist is its subtasks (children roots).
//   unit      a dispatchable step of a root: work (round 0 / rework N), review, plan, comm, context
//   criterion { id, text, state open|claimed|under-review|verified|rework, evidence[] }
//   PROGRESS  counts VERIFIED acceptance criteria only (supervisor review or operator verification
//             with evidence). Messages, turns, time and executor claims never count.

import { parseSupervisionPacket, supervisionPacketUnitId, validateSupervisorAction, HOLD_ACTIONS, assessWorkerEvidence } from './supervision-packet.js';
import { usesPlanPacket } from './mission-plan.js';
import { REPORT_LIMITS as L, MISSION_INSTRUCTION_MAX } from '../lib/mission-limits.js';
import { ADAPTERS, supports } from '../adapters/capabilities.js';
import { parseMockResponse, buildInstruction, buildHandover, emptyRefs, textHash, normalizeMission, validateMissionPlan } from './work-model.js';

export const LIVE_ORCHESTRATION_ENABLED = false;
export const SCHEMA = 2;

export const DEFAULT_LIMITS = {
  maxConcurrent: 2,
  maxDispatches: 50,
  maxAttemptsPerTask: 3,      // only for failures that happened BEFORE anything was sent
  maxConsecutiveFailures: 3,  // per-session circuit breaker → session paused
  maxReworkRounds: 2,
  retryBackoffMs: 50,
  deadlineMs: null,
  stopOnNeedsReview: false,   // an unknown outcome pauses only that agent; independent agents continue
  autoRecoverContext: false,  // allowed only when the transport can create replacements (mock)
  maxContinuations: 1,
  compactAfterUnits: 400,     // above this, finished steps of accepted/cancelled tasks are folded into their root        // automatic continuation rounds for partially completed work
  contextEntries: 20,
  commsPerProject: 300,
  checkpointsPerAgent: 2,    // stored structured checkpoints per agent (the latest is always kept)
};

const TERMINAL = new Set(['completed', 'failed', 'needs-review', 'cancelled']);
const GATED = new Set(['queued', 'awaiting-approval', 'blocked', 'awaiting-operator']);
const ACTIVE_UNIT = new Set(['dispatching', 'awaiting-response', 'awaiting-operator', 'sending']);
const ROLES = ['executor', 'supervisor'];

export class Orchestrator {
  constructor({ transport, store = null, limits = {}, now = Date.now, onEvent = () => {} } = {}) {
    if (!transport || transport.simulated !== true) {
      throw new Error('Orchestrator accepts only simulated transports (live orchestration is disabled).');
    }
    if (LIVE_ORCHESTRATION_ENABLED !== false) throw new Error('Live orchestration must stay disabled in this build.');
    this.transport = transport;
    this.store = store;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.now = now;
    this.onEvent = onEvent;
    this.state = emptyState();
    this.inflight = new Map();
    this.saving = Promise.resolve();
    this.checkpointFailed = false;
    this.idleWaiters = [];
    this.retryTimer = null;
    this.recovering = new Set();
  }

  // ======================= setup =======================
  addProject({ id, name = id, mock = true }) {
    if (!id) throw new Error('project id required');
    if (!this.state.projects[id]) this.state.projects[id] = newProject(id, name, mock, this.now());
    this.#emit('project.added', { projectId: id });
    return this.#checkpoint();
  }

  updateProject(id, { name } = {}) {
    const p = this.#project(id);
    if (name) p.name = String(name).slice(0, 80);
    this.#emit('project.updated', { projectId: id });
    return this.#checkpoint();
  }

  addAgent({ id, name = id, role = 'executor', projectId = null, adapterId = 'mock-virtual', conversation = null }) {
    if (this.state.agents[id]) throw new Error(`agent ${id} already exists`);
    if (!ROLES.includes(role)) throw new Error(`role must be ${ROLES.join('|')}`);
    if (!ADAPTERS[adapterId]) throw new Error(`unknown adapter ${adapterId}`);
    if (projectId && !this.state.projects[projectId]) this.state.projects[projectId] = newProject(projectId, projectId, true, this.now());
    this.state.agents[id] = {
      id, name, role, projectId, adapterId, session: 'active', consecutiveFailures: 0, pausedReason: null, replacedBy: null,
      conversation: { key: conversation?.key || id, url: conversation?.url || null, since: this.now() },
      conversations: [], availability: { ok: true, reason: null }, createdAt: this.now(),
    };
    if (role === 'supervisor' && !projectId) this.state.supervisorId = id; // legacy global supervisor
    this.state.contexts[id] = this.state.contexts[id] || { entries: [], restoredFrom: null, checkpoints: [] };
    this.#emit('agent.added', { agentId: id, role, projectId, adapterId });
    return this.#checkpoint();
  }

  /** Owner-authored template for new missions only. Never modifies a running mission. */
  setSupervisorMissionDefaults(agentId, input, expectedVersion) {
    const a=this.#agent(agentId);
    if(a.role!=='supervisor'||a.session==='retired'||!a.projectId)throw new Error('invalid-supervisor');
    const old=a.missionDefaults;
    const version=old?.version||0;
    if(expectedVersion!==version)throw new Error('supervisor-defaults-version-conflict');
    const mission=normalizeMission(input);
    if(!mission)throw new Error('mission-objective-and-scope-required');
    a.missionDefaults={...mission,version:version+1,projectId:a.projectId};
    this.#emit('supervisor.defaults-updated',{agentId,projectId:a.projectId,version:a.missionDefaults.version,audit:true});
    this.#checkpoint();
    return {...a.missionDefaults};
  }

  /** Persistent default for NEW tasks only; existing task assignments are unchanged. */
  setAgentSupervisor(workerId, supervisorId = null) {
    const worker = this.#agent(workerId);
    if (worker.role !== 'executor' || worker.session === 'retired') throw new Error('invalid-worker');
    if (supervisorId !== null) this.#validateAgentSupervisor(worker, supervisorId);
    if ((worker.defaultSupervisorId || null) === supervisorId) return worker;
    worker.defaultSupervisorId = supervisorId;
    this.#emit('agent.supervisor-assigned', { agentId: workerId, projectId: worker.projectId, supervisorId, audit: true });
    this.#checkpoint();
    return worker;
  }

  #validateAgentSupervisor(worker, supervisorId) {
    if (worker.role !== 'executor' || worker.session === 'retired') throw new Error('invalid-worker');
    const supervisor = this.#agent(supervisorId);
    if (worker.id === supervisor.id) throw new Error('supervisor-must-differ');
    if (!worker.projectId || supervisor.projectId !== worker.projectId) throw new Error('cross-project-assignment');
    if (supervisor.role !== 'supervisor' || supervisor.session === 'retired') throw new Error('invalid-supervisor');
    const identity = (a) => {
      const url = a.conversation?.url;
      if (!url) return null;
      try {
        const parsed = new URL(url);
        const parts = parsed.pathname.split('/').filter(Boolean);
        const match = parts.length >= 2 && parts[parts.length - 2] === 'c' ? parts[parts.length - 1] : null;
        return match && ['chatgpt.com', 'chat.openai.com'].includes(parsed.hostname) ? 'chatgpt:' + match : parsed.origin + (parsed.pathname.endsWith('/') ? parsed.pathname.slice(0, -1) : parsed.pathname);
      } catch { return url; }
    };
    const left = identity(worker), right = identity(supervisor);
    if ((left && left === right) || worker.conversation?.key === supervisor.conversation?.key) throw new Error('supervisor-conversation-must-differ');
    return supervisor;
  }

  /** Change an agent's role / project / name. Refused while it has work assigned or in flight. */
  updateAgent(id, { name, role, projectId } = {}) {
    const a = this.#agent(id);
    const assigned = Object.values(this.state.tasks).some((t) => !TERMINAL.has(t.status) && t.kind !== 'group' && (t.agentId === id || t.supervisorId === id));
    if ((role && role !== a.role) || (projectId !== undefined && projectId !== a.projectId)) {
      if (assigned || this.inflight.has(id)) throw new Error('agent-has-assigned-work');
      if (a.defaultSupervisorId || Object.values(this.state.agents).some((w) => w.defaultSupervisorId === id && w.session !== 'retired')) throw new Error('agent-has-supervisor-link');
      if (role && !ROLES.includes(role)) throw new Error('invalid-role');
      if (projectId !== undefined && projectId && !this.state.projects[projectId]) throw new Error('unknown-project');
      // Defaults belong to their original project and supervisory role.
      if ((role && role!==a.role)||(projectId!==undefined&&projectId!==a.projectId)) delete a.missionDefaults;
      if (role) a.role = role;
      if (projectId !== undefined) { if (projectId && !this.state.projects[projectId]) throw new Error('unknown-project'); a.projectId = projectId; }
    }
    if (name) a.name = String(name).slice(0, 60);
    this.#emit('agent.updated', { agentId: id, role: a.role, projectId: a.projectId });
    this.#checkpoint();
    return a;
  }

  /** Remove an agent identity. Its unfinished units are blocked until reassigned. */
  retireAgent(id, reason = 'removed') {
    const a = this.state.agents[id];
    if (!a) return false;
    if (this.inflight.has(id) || this.#sending(id)) throw new Error('agent-busy');
    a.session = 'retired';
    // Keep historical task assignments. A retired supervisor must never silently become no supervisor.
    // Its default links remain visible and fail closed for new tasks until explicitly changed.
    a.pausedReason = reason;
    this.#emit('agent.retired', { agentId: id, reason });
    this.#checkpoint();
    this.#pump();
    return true;
  }

  /** Live availability reported by the adapter layer (tab closed, signed out, …). */
  setAvailability(id, ok, reason = null) {
    const a = this.state.agents[id];
    if (!a) return;
    if (a.availability.ok === !!ok && a.availability.reason === reason) return;
    a.availability = { ok: !!ok, reason: ok ? null : reason };
    this.#emit('agent.availability', { agentId: id, ok: !!ok, reason });
    this.#checkpoint();
    // Reconnected operator-mediated chats can now prepare their queued instructions.
    // The existing scheduler still enforces holds, dependencies and single outstanding steps.
    if (ok && !this.#autonomous(a)) this.#pump();
  }

  // ======================= tasks =======================
  /** Low-level: queue one unit (root work task when rootId is omitted). Idempotent on id. */
  enqueue(agentId, { id, command, title = null, checklist = [], parentId = null, round = 0, kind = 'work', rootId = null,
    dependsOn = [], supervisorId = undefined, requiresApproval = false, projectId = null, requirements = null, mission = null,
    writes = [], needsContracts = [], parentTaskId = null, reviewCriteria = null, commBody = null, commId = null, first = false } = {}) {
    const agent = this.state.agents[agentId];
    if (!agent) throw new Error(`unknown agent ${agentId}`);
    if (!id || typeof id !== 'string') throw new Error('task id (idempotency key) required');
    if (this.state.tasks[id]) {
      this.#emit('task.duplicate-rejected', { taskId: id, agentId });
      return { accepted: false, reason: 'duplicate-id' };
    }
    const pid = projectId || agent.projectId || null;
    if (pid && agent.projectId && agent.projectId !== pid) throw new Error('cross-project-assignment');
    for (const d of dependsOn) {
      const dt = this.state.tasks[d];
      if (dt && pid && dt.projectId && dt.projectId !== pid) throw new Error('cross-project-dependency');
    }
    const sup = supervisorId === undefined ? (kind === 'work' && !rootId ? this.state.supervisorId : null) : supervisorId;
    if (sup && !this.state.agents[sup]) throw new Error(`unknown supervisor ${sup}`);
    if (sup && pid && this.state.agents[sup].projectId && this.state.agents[sup].projectId !== pid) throw new Error('cross-project-assignment');
    const isRoot = !rootId || rootId === id;
    const t = {
      id, rootId: rootId || id, kind, parentId, round, agentId, projectId: pid,
      title: title || String(command || '').split('\n')[0].slice(0, 80),
      command, supervisorId: sup && sup !== agentId ? sup : null,
      dependsOn: [...dependsOn], requiresApproval: !!requiresApproval, approvedToRun: false,
      checklist: checklist.map((text, i) => ({ id: `${id}:${i + 1}`, text, done: false })),
      status: 'queued', blockedReason: null, waitingOn: [], attempts: 0, seq: ++this.state.seq,
      history: [], response: null, approved: null, notBefore: 0, prepared: null, createdAt: this.now(),
    };
    if (reviewCriteria) t.reviewCriteria = reviewCriteria;
    if (commBody) { t.commBody = commBody; t.commId = commId; }
    if (isRoot && kind === 'work') {
      Object.assign(t, rootFields({ requirements, mission, writes, needsContracts, parentTaskId }));
      t.criteria = checklist.map((text, i) => ({ id: `${id}:c${i + 1}`, text, state: 'open', evidence: [], updatedAt: this.now() }));
    }
    this.state.tasks[id] = t;
    if (first) this.state.order.unshift(id); else this.state.order.push(id);
    this.#emit('task.queued', { taskId: id, agentId, projectId: pid });
    this.#checkpoint();
    this.#pump();
    return { accepted: true };
  }

  /**
   * Create a major task.
   *   criteria   acceptance criteria (if no subtasks)
   *   subtasks   [{ key, title, criteria[], after[] (sibling keys), writes[], needsContracts[] }]
   *   plan       true → a planning unit produces the subtasks (planner = supervisor, else executor)
   */
  createTask({ id, projectId, title, requirements = '', mission = null, executorId, supervisorId = undefined, criteria = [], subtasks = [], plan = false,
    dependsOn = [], writes = [], needsContracts = [], requiresApproval = false }) {
    if (!id) throw new Error('task id required');
    if (this.state.tasks[id]) return { accepted: false, reason: 'duplicate-id' };
    const p = this.#project(projectId);
    const ex = this.#agent(executorId);
    if (ex.projectId !== p.id) throw new Error('cross-project-assignment');
    if (supervisorId === undefined) {
      supervisorId = ex.defaultSupervisorId || null;
      if (supervisorId) this.#validateAgentSupervisor(ex, supervisorId);
    }
    if (supervisorId) {
      const sv = this.#agent(supervisorId);
      if (sv.projectId !== p.id) throw new Error('cross-project-assignment');
      if (supervisorId === executorId) throw new Error('supervisor-must-differ');
    }
    mission = normalizeMission(mission);
    if (mission) {
      if (!supervisorId) throw new Error('mission-supervisor-required');
      this.#validateAgentSupervisor(ex, supervisorId);
      const ensureDistinct = (values) => {
        if (new Set(values).size !== values.length) throw new Error('mission-duplicate-criteria');
      };
      ensureDistinct(criteria);
      if(subtasks.length)subtasks=validateMissionPlan(subtasks);
    }
    for (const d of dependsOn) if (!this.state.tasks[d]) throw new Error(`unknown dependency ${d}`);
    for (const d of dependsOn) if (this.state.tasks[d].projectId !== p.id) throw new Error('cross-project-dependency');
    if (!subtasks.length && !plan) {
      if (!criteria.length) throw new Error('acceptance-criteria-required');
      return this.enqueue(executorId, { id, title, command: title, requirements, mission, checklist: criteria, supervisorId, dependsOn, writes, needsContracts, requiresApproval, projectId: p.id });
    }
    // group (major task with subtasks)
    const g = {
      id, rootId: id, kind: 'group', parentId: null, round: 0, agentId: executorId, projectId: p.id, title, command: title,
      supervisorId, dependsOn: [...dependsOn], requiresApproval: false, approvedToRun: true, checklist: [],
      status: 'queued', blockedReason: null, waitingOn: [], attempts: 0, seq: ++this.state.seq, history: [], response: null,
      approved: null, notBefore: 0, prepared: null, createdAt: this.now(), children: [], childRequiresApproval: !!requiresApproval,
      ...rootFields({ requirements, mission, writes, needsContracts }), criteria: [],
    };
    this.state.tasks[id] = g;
    this.state.order.push(id);
    this.#emit('task.created', { taskId: id, projectId: p.id, subtasks: subtasks.length, plan });
    if (subtasks.length) this.#addSubtasks(g, subtasks);
    else {
      const planner = supervisorId || executorId;
      this.enqueue(planner, { id: `${id}#plan`, kind: 'plan', rootId: id, projectId: p.id, supervisorId: null, title: `Plan: ${title}`, command: `PLAN ${title}`, checklist: [] });
    }
    this.#checkpoint();
    this.#pump();
    return { accepted: true };
  }

  #addSubtasks(g, subtasks) {
    const keyToId = Object.fromEntries(subtasks.map((s) => [s.key, `${g.id}/${s.key}`]));
    for (const s of subtasks) {
      const sid = keyToId[s.key];
      if (this.state.tasks[sid]) continue;
      const deps = [...g.dependsOn, ...(s.after || []).map((k) => keyToId[k]).filter(Boolean)]; // sibling keys only
      this.enqueue(g.agentId, {
        id: sid, title: s.title, command: s.title, requirements: g.requirements, mission: g.mission, checklist: s.criteria?.length ? s.criteria : [s.title],
        supervisorId: g.supervisorId, dependsOn: deps, writes: [...(g.writes || []), ...(s.writes || [])],
        needsContracts: [...(g.needsContracts || []), ...(s.needsContracts || [])], requiresApproval: g.childRequiresApproval,
        projectId: g.projectId, parentTaskId: g.id,
      });
      g.children.push(sid);
    }
    this.#emit('task.subtasks', { taskId: g.id, count: g.children.length });
  }

  /** Explicit owner revision, before any instruction has been prepared or dispatched. */
  reviseMission(rootId, input, expectedVersion, reason) {
    const root = this.#rootTask(rootId);
    if (!root.mission) throw new Error('mission-not-found');
    if (root.kind !== 'work' || root.parentTaskId) throw new Error('mission-revision-standalone-only');
    if (root.mission.version !== expectedVersion) throw new Error('mission-version-conflict');
    const why = typeof reason === 'string' ? reason.trim() : '';
    if (!why || why.length > 300) throw new Error('mission-revision-reason-required');
    const units = Object.values(this.state.tasks).filter((u) => u.rootId === rootId);
    if (root.cancelled || units.some((u) => !['queued', 'blocked', 'awaiting-approval'].includes(u.status) || u.prepared || u.attempts || u.history.some((h) => ['awaiting-operator', 'sending', 'dispatching', 'awaiting-response', 'needs-review', 'completed', 'failed'].includes(h.status))) ||
        root.criteria.some((c) => c.state !== 'open' || c.evidence.length) || root.commands.length) {
      throw new Error('mission-revision-after-work-started');
    }
    this.#validateAgentSupervisor(this.#agent(root.agentId), root.supervisorId);
    const next = normalizeMission(input);
    if (!next) throw new Error('mission-objective-and-scope-required');
    if (Object.keys(next).filter((k) => k !== 'version').every((k) => next[k] === root.mission[k])) return { ...root.mission };
    const history = root.missionHistory || [];
    if (history.length >= 10) throw new Error('mission-revision-limit');
    history.push({ mission: { ...root.mission }, supersededAt: this.now(), reason: why });
    root.missionHistory = history;
    root.mission = { ...next, version: expectedVersion + 1 };
    this.#emit('mission.revised', { taskId: rootId, projectId: root.projectId, version: root.mission.version, audit: true });
    this.#checkpoint();
    this.#pump();
    return { ...root.mission };
  }

  /** Edit a root task. Criteria edits never touch evidence of kept criteria. */
  updateTask(rootId, patch = {}) {
    const r = this.#rootTask(rootId);
    if (Object.prototype.hasOwnProperty.call(patch, 'mission')) throw new Error('mission-contract-immutable');
    // The scope and completion criteria form one contract. Generic edits must not
    // silently change the work a supervisor is being asked to review.
    if (r.mission && ((patch.title && patch.title !== r.title) ||
      (patch.requirements !== undefined && patch.requirements !== r.requirements) ||
      patch.addCriteria?.length || patch.removeCriteria?.length)) throw new Error('mission-contract-immutable');
    if (r.mission && (patch.executorId || patch.supervisorId !== undefined)) {
      const affectedRoots = new Set([r.id, ...(r.children || [])]);
      if (Object.values(this.state.tasks).some(u=>affectedRoots.has(u.rootId) && ['sending','dispatching','awaiting-response','needs-review'].includes(u.status))) throw new Error('mission-assignment-in-flight');
      if (r.kind === 'group') throw new Error('mission-group-reassignment-unsupported');
      const worker = this.#agent(patch.executorId || r.agentId);
      const supervisorId = patch.supervisorId === undefined ? r.supervisorId : patch.supervisorId;
      if (!supervisorId) throw new Error('mission-supervisor-required');
      this.#validateAgentSupervisor(worker, supervisorId);
    }
    if (patch.title) r.title = String(patch.title).slice(0, 120);
    if (patch.requirements !== undefined) r.requirements = String(patch.requirements).slice(0, 8000);
    if (patch.requiresApproval !== undefined && r.kind === 'work') r.requiresApproval = !!patch.requiresApproval;
    if (Array.isArray(patch.writes)) r.writes = patch.writes.map(String);
    if (Array.isArray(patch.needsContracts)) r.needsContracts = patch.needsContracts.map(String);
    if (Array.isArray(patch.dependsOn)) {
      for (const d of patch.dependsOn) {
        if (!this.state.tasks[d] || this.state.tasks[d].projectId !== r.projectId) throw new Error(`invalid dependency ${d}`);
        if (d === rootId || this.#dependsTransitively(d, rootId)) throw new Error('dependency-cycle');
      }
      r.dependsOn = [...patch.dependsOn];
    }
    if (Array.isArray(patch.addCriteria) && r.kind === 'work') {
      for (const text of patch.addCriteria) {
        const n = r.criteria.length + 1;
        r.criteria.push({ id: `${rootId}:c${n}`, text: String(text).slice(0, 200), state: 'open', evidence: [], updatedAt: this.now() });
      }
      // new criteria must be worked on: if the root was done, queue a continuation round
      const latest = this.#latestWork(rootId);
      if (latest && TERMINAL.has(latest.status)) this.#queueRound(r, latest, r.criteria.filter((c) => c.state === 'open').map((c) => c.id), 'New acceptance criteria added');
    }
    if (Array.isArray(patch.removeCriteria) && r.kind === 'work') {
      r.criteria = r.criteria.filter((c) => !patch.removeCriteria.includes(c.id) || c.state === 'verified');
    }
    if (patch.executorId || patch.supervisorId !== undefined) this.#reassign(r, patch);
    this.#emit('task.updated', { taskId: rootId, projectId: r.projectId });
    this.#checkpoint();
    this.#pump();
    return r;
  }

  #reassign(r, { executorId, supervisorId }) {
    const units = Object.values(this.state.tasks).filter((t) => t.rootId === r.id && t.kind !== 'group');
    if (units.some((u) => u.status === 'sending' || u.status === 'dispatching' || (this.inflight.has(u.agentId) && ACTIVE_UNIT.has(u.status)))) throw new Error('task-in-flight');
    if (executorId) {
      const ex = this.#agent(executorId);
      if (ex.projectId !== r.projectId) throw new Error('cross-project-assignment');
      for (const u of units) if (u.kind === 'work' && GATED.has(u.status)) { u.agentId = executorId; u.prepared = null; if (u.status === 'awaiting-operator') this.#set(u, 'queued', { reassigned: true }); }
      r.agentId = executorId;
    }
    if (supervisorId !== undefined) {
      if (supervisorId) { const sv = this.#agent(supervisorId); if (sv.projectId !== r.projectId) throw new Error('cross-project-assignment'); }
      for (const u of units) if (u.kind === 'work') u.supervisorId = supervisorId || null;
      for (const u of units) if (u.kind === 'review' && GATED.has(u.status) && supervisorId) { u.agentId = supervisorId; u.prepared = null; if (u.status === 'awaiting-operator') this.#set(u, 'queued', { reassigned: true }); }
      r.supervisorId = supervisorId || null;
      if (r.kind === 'group') for (const c of r.children) this.#reassign(this.state.tasks[c], { supervisorId });
    }
  }

  addBlocker(rootId, text) {
    const r = this.#rootTask(rootId);
    const b = { id: `${rootId}:b${(r.blockers.length + 1)}`, text: String(text).slice(0, 300), at: this.now(), resolvedAt: null, resolution: null };
    r.blockers.push(b);
    this.#emit('task.blocker-added', { taskId: rootId, blocker: b.text, audit: true });
    this.#checkpoint();
    this.#pump();
    return b;
  }

  resolveBlocker(rootId, blockerId, resolution = '') {
    const r = this.#rootTask(rootId);
    const b = r.blockers.find((x) => x.id === blockerId && !x.resolvedAt);
    if (!b) return false;
    b.resolvedAt = this.now();
    b.resolution = String(resolution).slice(0, 300);
    this.#emit('task.blocker-resolved', { taskId: rootId, blocker: b.text, audit: true });
    this.#checkpoint();
    this.#pump();
    return true;
  }

  addRefs(rootId, refs = {}, tests = []) {
    const r = this.#rootTask(rootId);
    mergeRefs(r.refs, refs);
    for (const t of tests) r.tests.push({ name: String(t.name).slice(0, 120), result: t.result === 'PASS' ? 'PASS' : 'FAIL', note: t.note || null, at: this.now(), source: t.source || 'operator' });
    this.#emit('task.refs', { taskId: rootId });
    this.#checkpoint();
  }

  /** Operator verification of criteria. Evidence is mandatory. */
  verifyCriteria(rootId, ids, { note, ref = null, by = 'operator' } = {}) {
    if (!note || !String(note).trim()) throw new Error('evidence-required');
    if (!Array.isArray(ids)) throw new Error('ids must be an array');
    const r = this.#rootTask(rootId);
    if (r.mission && assessWorkerEvidence(this.#latestWork(r.id)?.workerReport,r.tests).failed.length) throw new Error('mission-reported-tests-failed');
    if (r.mission && r.criteria.some(c=>ids.includes(c.id) && !['claimed','under-review','verified'].includes(c.state))) throw new Error('mission-criterion-not-claimed');
    let n = 0;
    for (const c of r.criteria) {
      if (!ids.includes(c.id) || c.state === 'verified') continue;
      this.#setCriterion(c, 'verified', { kind: 'operator', by, source: 'operator-recorded', note: String(note).slice(0, 1000), ref });
      n += 1;
    }
    this.#emit('criteria.verified', { taskId: rootId, count: n, by, audit: true });
    this.#afterAcceptanceChange(r);
    return n;
  }

  /** Return criteria to rework (operator or supervisor). Evidence of earlier verification is kept. */
  reopenCriteria(rootId, ids, { note = 'reopened', by = 'operator', queueRework = true } = {}) {
    if (!Array.isArray(ids)) throw new Error('ids must be an array');
    const r = this.#rootTask(rootId);
    if (r.mission && Object.values(this.state.tasks).some(u=>u.rootId===rootId && !TERMINAL.has(u.status))) throw new Error('mission-review-or-work-pending');
    if (r.mission && r.blockers.some(b=>!b.resolvedAt)) throw new Error('mission-hold-active');
    const affected = r.criteria.filter((c) => ids.includes(c.id));
    for (const c of affected) this.#setCriterion(c, 'rework', { kind: 'reopen', by, source: by === 'operator' ? 'operator-recorded' : 'simulated', note: String(note).slice(0, 1000) });
    this.#emit('criteria.reopened', { taskId: rootId, count: affected.length, by, audit: true });
    const latest = this.#latestWork(rootId);
    if (queueRework && affected.length && latest && TERMINAL.has(latest.status)) this.#queueRound(r, latest, affected.map((c) => c.id), note);
    this.#afterAcceptanceChange(r);
    return affected.length;
  }

  /** Ask the supervisor to (re)review the latest work of a root. */
  requestReview(rootId) {
    const r = this.#rootTask(rootId);
    const latest = this.#latestWork(rootId);
    if (!r.supervisorId || !latest || (latest.status !== 'completed' && !(r.mission && latest.status === 'failed' && latest.workerReport))) return false;
    if (r.mission && (r.cancelled || r.blockers.some(b=>!b.resolvedAt))) return false;
    const pending = Object.values(this.state.tasks).some((t) => t.kind === 'review' && t.rootId === rootId && !TERMINAL.has(t.status));
    if (pending) return false;
    const ids = r.criteria.filter((c) => r.mission ? ['claimed','under-review'].includes(c.state) : c.state !== 'verified' && c.state !== 'open').map((c) => c.id);
    if (!ids.length && !r.mission) return false;
    this.#requestReview(latest, ids, `#rereview${this.now().toString(36)}`);
    return true;
  }

  // ======================= communication =======================
  /**
   * Post a structured message inside ONE project.
   * kind: request (to an agent; creates a comm unit) | answer | decision | contract | notice
   */
  post({ projectId, kind, from = 'operator', to = null, subject = '', body = '', replyTo = null, contract = null, taskId = null }) {
    const p = this.#project(projectId);
    if (from !== 'operator' && this.state.agents[from]?.projectId !== projectId) throw new Error('cross-project-communication');
    if (to && this.state.agents[to]?.projectId !== projectId) throw new Error('cross-project-communication');
    const msg = { id: `m${++this.state.seq}`, projectId, kind, from, to, subject: String(subject).slice(0, 120), body: String(body).slice(0, 2000), replyTo, at: this.now(), state: kind === 'request' ? 'open' : 'recorded', taskId };
    if (kind === 'decision') p.decisions.push({ id: msg.id, text: msg.body, by: from, at: msg.at, taskId });
    if (kind === 'contract') this.#publishContract(p, { ...contract, by: from, taskId, msgId: msg.id });
    this.state.comms.push(msg);
    this.#trimComms(projectId);
    this.#emit(`comm.${kind}`, { projectId, from, to, msgId: msg.id, audit: kind === 'decision' || kind === 'contract' });
    if (kind === 'request' && to) {
      const ag = this.state.agents[to];
      this.enqueue(to, { id: `${msg.id}#ask`, kind: 'comm', projectId, supervisorId: null, title: `Request from ${this.#name(from)}: ${msg.subject || msg.body.slice(0, 40)}`, command: `INFORMATION REQUEST ${msg.id}: ${msg.body}`, checklist: [], commBody: msg.body, commId: msg.id });
      if (ag?.session === 'retired') msg.state = 'undeliverable';
    }
    if (kind === 'answer' && replyTo) {
      const q = this.state.comms.find((m) => m.id === replyTo && m.projectId === projectId);
      if (q) q.state = 'answered';
    }
    this.#checkpoint();
    this.#pump();
    return msg;
  }

  agreeContract(projectId, name, by = 'operator') {
    const c = this.#project(projectId).contracts[name];
    if (!c || c.state === 'agreed') return false;
    c.state = 'agreed';
    c.agreedBy = by;
    c.agreedAt = this.now();
    this.#emit('contract.agreed', { projectId, name, version: c.version, by, audit: true });
    this.#checkpoint();
    this.#pump();
    return true;
  }

  #publishContract(p, { name, version = 1, body = '', by, taskId = null, msgId = null }) {
    if (!name) throw new Error('contract name required');
    const prev = p.contracts[name];
    if (prev && prev.version >= version) return prev;
    const c = { name, version, body: String(body).slice(0, 2000), by, taskId, msgId, state: 'proposed', at: this.now(), history: prev ? [...prev.history, { version: prev.version, body: prev.body, state: prev.state, at: prev.at }].slice(-10) : [] };
    p.contracts[name] = c;
    this.#emit('contract.published', { projectId: p.id, name, version, by, audit: true });
    if (prev?.state === 'agreed') {
      // A changed contract invalidates verification of work built on it → back under review.
      const affected = Object.values(this.state.tasks).filter((t) => t.projectId === p.id && t.kind === 'work' && t.id === t.rootId && t.needsContracts?.includes(name) && t.criteria.some((x) => x.state === 'verified'));
      for (const t of affected) for (const x of t.criteria) if (x.state === 'verified') this.#setCriterion(x, 'under-review', { kind: 'contract-changed', by: 'system', source: 'system', note: `${name} changed v${prev.version}→v${version}` });
      if (affected.length) this.#addConflict({ projectId: p.id, type: 'contract-changed', resource: `contract:${name}`, tasks: affected.map((t) => t.id), note: `Contract ${name} changed after dependent work was verified` });
    }
    return c;
  }

  #trimComms(projectId) {
    const mine = this.state.comms.filter((m) => m.projectId === projectId);
    if (mine.length <= this.limits.commsPerProject) return;
    // drop the oldest closed messages (decisions and contracts are kept on the project itself)
    const drop = new Set(mine.filter((m) => m.state !== 'open').slice(0, mine.length - this.limits.commsPerProject).map((m) => m.id));
    this.state.comms = this.state.comms.filter((m) => !drop.has(m.id));
  }

  resolveConflict(conflictId, { resolution = 'serialize', note = '' } = {}) {
    const c = this.state.conflicts[conflictId];
    if (!c || c.state !== 'open') return false;
    if (resolution === 'serialize' && c.type === 'resource' && c.tasks.length === 2) {
      const [a, b] = c.tasks.map((id) => this.state.tasks[id]).sort((x, y) => x.seq - y.seq);
      if (!this.#dependsTransitively(a.id, b.id) && !b.dependsOn.includes(a.id)) b.dependsOn.push(a.id);
    }
    c.state = 'resolved';
    c.resolution = resolution;
    c.note = String(note).slice(0, 300);
    c.resolvedAt = this.now();
    this.post({ projectId: c.projectId, kind: 'decision', body: `Conflict on ${c.resource} (${c.tasks.join(', ')}): ${resolution}${note ? ` — ${note}` : ''}` });
    this.#emit('conflict.resolved', { conflictId, resolution, audit: true });
    this.#checkpoint();
    this.#pump();
    return true;
  }

  // ======================= control =======================
  start() {
    if (this.state.run === 'running') return;
    this.state.run = 'running';
    this.state.stopReason = null;
    this.state.startedAt = this.now();
    this.#emit('run.started', {});
    this.#checkpoint();
    this.#pump();
  }

  pause(agentId = null, reason = 'operator') {
    if (agentId) {
      const a = this.state.agents[agentId];
      if (!a || a.session === 'retired') return;
      a.session = 'paused';
      a.pausedReason = reason;
      this.#emit('session.paused', { agentId, reason });
    } else if (this.state.run === 'running' || this.state.run === 'idle') {
      this.state.run = 'paused';
      this.#emit('run.paused', { reason });
    }
    this.#checkpoint();
  }

  resume(agentId = null) {
    if (agentId) {
      const a = this.state.agents[agentId];
      if (!a || a.session === 'retired') return false;
      if (this.#hasNeedsReview(agentId)) { this.#emit('session.resume-refused', { agentId, reason: 'needs-review' }); return false; }
      if (a.pausedReason === 'context-limit') { this.#emit('session.resume-refused', { agentId, reason: 'context-limit' }); return false; }
      a.session = 'active';
      a.pausedReason = null;
      a.consecutiveFailures = 0;
      this.#emit('session.resumed', { agentId });
    } else if (this.state.run === 'paused') {
      this.state.run = 'running';
      this.#emit('run.resumed', {});
    }
    this.#checkpoint();
    this.#pump();
    return true;
  }

  /** Pause a single mission, not its shared supervisor or unrelated work. Sent results remain recordable. */
  setMissionPaused(rootId, paused) {
    const root = this.#rootTask(rootId);
    if (!root.mission || !['work','group'].includes(root.kind) || root.cancelled || this.#rootAccepted(rootId)) throw new Error('mission-not-active');
    if (typeof paused !== 'boolean') throw new Error('mission-invalid-pause');
    if (!!root.missionPaused === paused) return false;
    root.missionPaused = paused;
    if (paused) {
      for (const u of Object.values(this.state.tasks)) {
        if ((u.rootId !== rootId && !(root.kind==='group' && root.children.includes(u.rootId))) || u.status !== 'awaiting-operator') continue;
        u.prepared = null;
        this.#set(u, 'queued', { missionPaused: true });
      }
    }
    this.#emit(paused ? 'mission.paused' : 'mission.resumed', { taskId: rootId, projectId: root.projectId, audit: true });
    this.#checkpoint();
    this.#pump();
    return true;
  }

  pauseProject(projectId) {
    const p = this.state.projects[projectId];
    if (!p) return;
    p.paused = true;
    this.#emit('project.paused', { projectId });
    this.#checkpoint();
  }

  resumeProject(projectId) {
    const p = this.state.projects[projectId];
    if (!p) return;
    p.paused = false;
    this.#emit('project.resumed', { projectId });
    this.#checkpoint();
    this.#pump();
  }

  /** Safe stop: no new dispatches or preparations; in-flight work finishes and is recorded. */
  stop(reason = 'operator') {
    if (this.state.run === 'stopped') return;
    this.state.run = 'stopped';
    this.state.stopReason = reason;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.#emit('run.stopped', { reason });
    this.#checkpoint();
    this.#maybeIdle();
  }

  /** Operator approval of a unit that requires it before dispatch. */
  approve(taskId) {
    const t = this.state.tasks[taskId];
    if (!t || t.status !== 'awaiting-approval') return false;
    t.approvedToRun = true;
    this.#set(t, 'queued', { by: 'operator', approval: true, audit: true });
    this.#checkpoint();
    this.#pump();
    return true;
  }

  /** Operator decision on an unknown outcome. 'completed' or 'failed'; never re-dispatches. */
  resolveReview(taskId, decision) {
    const t = this.state.tasks[taskId];
    if (!t || t.status !== 'needs-review') return false;
    if (!['completed', 'failed'].includes(decision)) throw new Error('decision must be completed|failed');
    if (decision === 'completed' && t.kind !== 'context' && !this.#autonomous(this.state.agents[t.agentId])) {
      // live step confirmed as sent: the operator still has to record what the agent answered
      this.#set(t, 'awaiting-response', { by: 'operator', sentConfirmed: true, audit: true });
    } else this.#set(t, decision, { by: 'operator', audit: true });
    this.#checkpoint();
    this.#pump();
    return true;
  }

  /** Cancel one not-yet-sent unit. */
  cancel(taskId) {
    const t = this.state.tasks[taskId];
    if (!t || !GATED.has(t.status)) return false;
    t.prepared = null;
    this.#set(t, 'cancelled', { by: 'operator', audit: true });
    this.#checkpoint();
    this.#pump();
    return true;
  }

  /**
   * Safe cancellation of a whole task (and its subtasks). Units not yet sent are cancelled;
   * units already sent are NOT recalled — they finish and are recorded.
   */
  cancelTask(rootId) {
    const r = this.#rootTask(rootId);
    const roots = r.kind === 'group' ? [r.id, ...r.children] : [r.id];
    const cancelled = [], inflight = [];
    for (const t of Object.values(this.state.tasks)) {
      if (!roots.includes(t.rootId) || t.kind === 'group') continue;
      if (GATED.has(t.status)) { t.prepared = null; this.#set(t, 'cancelled', { by: 'operator', audit: true }); cancelled.push(t.id); }
      else if (!TERMINAL.has(t.status)) inflight.push(t.id);
    }
    r.cancelled = true;
    if (r.kind === 'group') for (const c of r.children) this.state.tasks[c].cancelled = true;
    this.#emit('task.cancel-requested', { taskId: rootId, cancelled: cancelled.length, inflight: inflight.length, audit: true });
    this.#checkpoint();
    this.#pump();
    return { cancelled, inflight };
  }

  // ======================= operator-mediated workflow (live adapters) =======================
  /**
   * Claim a prepared unit for ONE live send, before the submission engine runs. The unit becomes
   * `sending` (persisted): it can no longer be re-gated, reassigned, cancelled or prepared again
   * until operatorSent() records the outcome. A restart in this state yields needs-review.
   */
  /** A group hold is inherited by its children without overwriting individual holds. */
  missionHold(unitId) {
    const u=this.state.tasks[unitId], root=u&&this.state.tasks[u.rootId];
    const group=root?.parentTaskId&&this.state.tasks[root.parentTaskId];
    return !!(root?.mission&&(root.missionPaused||root.cancelled||group?.missionPaused||group?.cancelled));
  }

  beginOperatorSend(unitId, agentId) {
    const u = this.state.tasks[unitId];
    if (!u) throw new Error('unknown-task');
    if (u.agentId !== agentId) throw new Error('wrong-task-association');
    if (u.status !== 'awaiting-operator') throw new Error('not-awaiting-send');
    const a = this.state.agents[agentId];
    const p = u.projectId ? this.state.projects[u.projectId] : null;
    if (['paused', 'stopped'].includes(this.state.run) || a?.session !== 'active' || p?.paused || this.missionHold(unitId)) throw new Error('orchestration-paused');
    this.#set(u, 'sending', { by: 'operator' });
    return this.#checkpoint({required:true}).catch(async () => {
      // The caller has not entered the submission engine. Fail closed and
      // pause only this agent; do not label the unsent message as verified.
      this.pause(agentId,'checkpoint-error');
      this.operatorSent(unitId,{agentId,outcome:'failed',code:'send-checkpoint-failed'});
      await this.flush();
      throw new Error('send-checkpoint-failed');
    });
  }

  /**
   * The operator sent a prepared unit through the submission engine (per-send confirmation).
   * outcome: verified | unknown | failed | stopped | rejected. Only `verified` advances the unit;
   * `unknown` becomes needs-review (never resent); anything else leaves it awaiting the operator.
   */
  operatorSent(unitId, { agentId, outcome, commandHash = null, code = null } = {}) {
    const u = this.state.tasks[unitId];
    if (!u) throw new Error('unknown-task');
    if (u.agentId !== agentId) throw new Error('wrong-task-association');
    // 'sending' = claimed by beginOperatorSend; 'awaiting-operator' = operator states a manual send
    if (u.status !== 'sending' && u.status !== 'awaiting-operator') throw new Error('not-awaiting-send');
    const root = this.state.tasks[u.rootId];
    const rec = { at: this.now(), unitId, agentId, outcome, commandHash, preparedHash: u.prepared ? textHash(u.prepared) : null, code };
    if (root?.commands) { root.commands.push(rec); if (root.commands.length > 50) root.commands.splice(0, root.commands.length - 50); }
    if (outcome === 'verified') {
      u.attempts += 1;
      this.#set(u, 'awaiting-response', { sent: 'operator', edited: !!(commandHash && rec.preparedHash && commandHash !== rec.preparedHash), audit: true });
    } else if (outcome === 'unknown') {
      u.attempts += 1;
      this.#needsReview(this.state.agents[agentId], u, 'live send outcome unknown');
    } else {
      // nothing was sent (refused / stopped / failed before the click): the step stays prepared
      if (u.status === 'sending') {
        if (this.missionHold(unitId)) {
          u.prepared=null;
          this.#set(u, (root.cancelled||this.state.tasks[root.parentTaskId]?.cancelled) ? 'cancelled' : 'queued', {notSent:outcome,code,audit:true});
        } else this.#set(u, 'awaiting-operator', { notSent: outcome, code });
      }
      this.#emit('task.send-not-completed', { taskId: unitId, agentId, outcome, code });
    }
    this.#checkpoint();
    this.#pump();
    return u.status;
  }

  /**
   * Operator-provided result for a unit that was sent (status awaiting-response).
   * work:   { claimed:[criterionId|text], summary, refs, tests, decisions, contracts, requests, evidence }
   * review: { verdict:'approved'|'rework', notes, reworkCriteria:[ids], evidence }
   * plan:   { subtasks:[{key,title,criteria,after,writes,needsContracts}] }
   * comm:   { answer }
   * context:{ }  (acknowledged)
   */
  /** Import an operator-pasted packet only for the exact awaiting unit. */
  /** The service worker calls this only after a paired backend read. No criterion changes. */
  commitEvidenceTarget(rootId) {
    const root=this.#rootTask(rootId);
    if (!root.mission || root.cancelled || this.#rootAccepted(rootId)) throw new Error('mission-not-active');
    const work=this.#latestWork(rootId), report=work?.workerReport;
    const repos=report?.refs?.repos || [], commits=report?.refs?.commits || [];
    if (repos.length!==1 || commits.length!==1 || repos[0].split('/').length!==2 || !repos[0].split('/').every(part=>!['.','..'].includes(part)&&/^[A-Za-z0-9_.-]{1,100}$/.test(part)) || !/^[a-f0-9]{40}$/.test(commits[0])) throw new Error('mission-exact-commit-required');
    return {rootId,unitId:work.id,projectId:root.projectId,missionVersion:root.mission.version,repo:repos[0],sha:commits[0],existing:report.commitEvidence || null};
  }

  recordCommitEvidence(target, result) {
    const current=this.commitEvidenceTarget(target.rootId);
    for (const key of ['rootId','unitId','projectId','missionVersion','repo','sha']) if(current[key]!==target[key]) throw new Error('mission-stale-evidence');
    if(result?.status!=='commit-exists'||result.source!=='github-api'||result.repo!==current.repo||result.sha!==current.sha||!Number.isFinite(Date.parse(result.checkedAt))) throw new Error('mission-unverified-commit');
    const evidence={status:'commit-exists',source:'github-api',repo:current.repo,sha:current.sha,checkedAt:result.checkedAt};
    const ci=result.ci;
    if(ci && ['unavailable','no-runs','runs-observed'].includes(ci.status) && Array.isArray(ci.runs) && ci.runs.length<=5 &&
      ci.runs.every(r=>Number.isSafeInteger(r.id)&&r.id>0&&typeof r.name==='string'&&typeof r.status==='string'&&(r.conclusion===null||typeof r.conclusion==='string')) &&
      (ci.total===null||Number.isSafeInteger(ci.total)&&ci.total>=ci.runs.length) &&
      (ci.status==='runs-observed'?ci.runs.length>0:ci.runs.length===0)) {
      evidence.ci={status:ci.status,total:ci.total,runs:ci.runs.map(r=>({id:r.id,name:r.name.slice(0,100),status:r.status.slice(0,40),conclusion:r.conclusion===null?null:r.conclusion.slice(0,40)}))};
    }
    this.state.tasks[current.unitId].workerReport.commitEvidence=evidence;
    // Only refresh unsent reviews. A sent or armed command is immutable.
    for (const u of Object.values(this.state.tasks)) {
      if (u.kind==='review' && u.parentId===current.unitId && u.status==='awaiting-operator') {
        if(this.#prepareInstruction(u)) u.evidenceRefreshRequired=true;
      }
    }
    this.#emit('supervisor.commit-checked',{taskId:current.unitId,rootId:current.rootId,projectId:current.projectId,repo:evidence.repo,sha:evidence.sha,audit:true});
    this.#checkpoint();
    return evidence;
  }

  /** Route an explicitly pasted packet within one supervisor's assigned missions. */
  supervisorInboxPacket(supervisorId, raw) {
    const sv = this.state.agents[supervisorId];
    if (!sv || sv.role !== 'supervisor' || sv.session === 'retired' || !sv.projectId) throw new Error('invalid-supervisor');
    const unitId = supervisionPacketUnitId(raw);
    const u = Object.hasOwn(this.state.tasks, unitId) ? this.state.tasks[unitId] : null;
    const root = u && this.state.tasks[u.rootId];
    if (!root?.mission || root.projectId !== sv.projectId || u.projectId !== sv.projectId ||
      root.supervisorId !== supervisorId || !(['work','review'].includes(u.kind)||usesPlanPacket(u,root)) ||
      u.agentId !== (u.kind === 'work' ? root.agentId : supervisorId)) throw new Error('packet-outside-supervisor-inbox');
    // Existing operatorPacket validates status, full identity, schema and evidence before mutation.
    const status = this.operatorPacket(unitId, raw);
    return { unitId, rootId: root.id, status };
  }

  operatorPacket(unitId, raw) {
    const u = this.state.tasks[unitId];
    if (!u) throw new Error('unknown-task');
    if (u.status !== 'awaiting-response') throw new Error('not-awaiting-result');
    const root = this.state.tasks[u.rootId];
    if (this.#autonomous(this.#agent(u.agentId))) throw new Error('packet-operator-only');
    const packet = parseSupervisionPacket(raw, u, root);
    return this.#recordOperatorResult(unitId, packet.result);
  }

  operatorResult(unitId, result = {}) {
    const u = this.state.tasks[unitId];
    if (u && this.state.tasks[u.rootId]?.mission && (['work','review'].includes(u.kind)||usesPlanPacket(u,this.state.tasks[u.rootId]))) throw new Error('mission-packet-required');
    return this.#recordOperatorResult(unitId, result);
  }

  #recordOperatorResult(unitId, result) {
    const u = this.state.tasks[unitId];
    if (!u) throw new Error('unknown-task');
    if (u.status !== 'awaiting-response') throw new Error('not-awaiting-result');
    const agent = this.state.agents[u.agentId];
    if (u.kind === 'review' && !['approved', 'rework'].includes(result.verdict)) throw new Error('verdict-required');
    if (u.kind === 'review' && !String(result.evidence || result.notes || '').trim()) throw new Error('evidence-required');
    const root = this.state.tasks[u.rootId];
    if (u.kind === 'review' && root?.mission) {
      if (u.parentId !== this.#latestWork(root.id)?.id || u.agentId !== root.supervisorId) throw new Error('mission-stale-review');
      // A stopped mission records a late decision as audit-only; it cannot approve evidence.
      if (!root.cancelled && result.verdict==='approved' && assessWorkerEvidence(this.state.tasks[u.parentId]?.workerReport,root.tests).failed.length) throw new Error('mission-reported-tests-failed');
    }
    if (u.kind === 'review' && root?.mission && result.action != null) {
      validateSupervisorAction(result.action, result.verdict);
      if (!root.cancelled && (result.action === 'COMPLETE' || result.action === 'CONTINUE')) {
        const parent = this.state.tasks[u.parentId];
        const allCovered = parent?.status === 'completed' && root.criteria.length > 0 && root.criteria.every(c => c.state === 'verified' || (u.reviewCriteria || []).includes(c.id));
        if (result.action === 'COMPLETE' && !allCovered) throw new Error('mission-completion-criteria-not-met');
        if (result.action === 'CONTINUE' && allCovered) throw new Error('mission-use-complete');
        if (result.action === 'COMPLETE' && root.blockers.some(b=>!b.resolvedAt)) throw new Error('mission-completion-blocked');
      }
    }
    if(u.kind==='plan'&&root?.mission){
      result={...result,subtasks:validateMissionPlan(result.subtasks)};
    }
    const toText = (x) => root?.criteria?.find((c) => c.id === x)?.text || x;
    const parsed = {
      claimed: (result.claimed || []).map(toText), refs: { ...emptyRefs(), ...(result.refs || {}) }, tests: result.tests || [],
      decisions: result.decisions || [], contracts: result.contracts || [], requests: result.requests || [], subtasks: result.subtasks || [],
      answer: result.answer || null, verdict: result.verdict || null, notes: result.notes || null,
      reworkCriteria: result.reworkCriteria ? result.reworkCriteria.map(toText) : null, summary: result.summary || null,
      evidence: result.evidence || null,
      remaining: result.remaining || '', proposedNext: result.proposedNext || '', action: result.action || null,
    };
    // Preserve the validated planning response even when a stopped group
    // must not create its proposed children. No raw chat transcript is kept.
    if(u.kind==='plan'&&root?.mission){
      u.planRecord={source:'operator-recorded',unitId:u.id,agentId:u.agentId,projectId:u.projectId,
        missionVersion:root.mission.version,at:this.now(),auditOnly:!!root.cancelled,
        subtasks:JSON.parse(JSON.stringify(parsed.subtasks))};
    }
    this.#applyResult(agent, u, parsed, 'operator-recorded');
    this.#emit('task.operator-result', { taskId: unitId, agentId: u.agentId, kind: u.kind, audit: true });
    this.#checkpoint();
    this.#pump();
    return u.status;
  }

  // ======================= identity & context recovery =======================
  /**
   * Replace an agent's conversation while keeping its identity, project, tasks and history.
   * The complete handover is queued FIRST for the new conversation (prepared for live agents,
   * dispatched automatically for mock agents).
   */
  assertMissionReplacementAllowed(agentId) {
    // A pasted packet identifies a unit, not the conversation that actually authored it.
    // Do not move an outstanding result into another conversation by replacing its binding.
    if (Object.values(this.state.tasks).some(u=>u.agentId===agentId && this.state.tasks[u.rootId]?.mission &&
        ['awaiting-response','needs-review','sending','dispatching'].includes(u.status))) throw new Error('mission-result-pending-before-replacement');
  }

  replaceConversation(agentId, { key = null, url = null, reason = 'replacement' } = {}, internal = false) {
    const a = this.#agent(agentId);
    if (a.session === 'retired') throw new Error('agent-retired');
    // (internal: called from the agent's own context-limit handling, where nothing was sent)
    if ((this.inflight.has(agentId) || this.#sending(agentId)) && !internal) throw new Error('agent-busy');
    if (!internal) this.assertMissionReplacementAllowed(agentId);
    const old = { ...a.conversation, until: this.now(), reason };
    a.conversations.push(old);
    if (a.conversations.length > 20) a.conversations.splice(0, a.conversations.length - 20);
    a.conversation = { key: key || `${agentId}~${a.conversations.length + 1}`, url, since: this.now() };
    const cp = this.checkpoint(agentId);
    const handover = buildHandover(cp);
    const ctx = (this.state.contexts[agentId] ||= { entries: [], restoredFrom: null, checkpoints: [] });
    ctx.restoredFrom = old.key;
    this.#storeCheckpoint(agentId, cp, 'replacement');
    // the handover must be the first thing the new conversation receives
    const ctxId = `ctx:${agentId}:${a.conversations.length}`;
    this.enqueue(agentId, { id: ctxId, kind: 'context', rootId: ctxId, supervisorId: null, title: 'Context handover', command: handover, checklist: ['context restored'], first: true });
    // unsent units of this agent continue in the new conversation (identity unchanged → nothing moves)
    for (const t of Object.values(this.state.tasks)) {
      if (t.agentId !== agentId || !GATED.has(t.status) || t.id === ctxId) continue;
      if (t.status === 'awaiting-operator') { t.prepared = null; this.#set(t, 'queued', { conversationReplaced: true }); }
      if (t.status === 'blocked' && t.blockedReason === 'context-limit') { t.blockedReason = null; this.#set(t, 'queued', { conversationReplaced: true }); }
    }
    if (a.pausedReason === 'context-limit') { a.session = 'active'; a.pausedReason = null; }
    this.#emit('context.restored', { agentId, from: old.key, to: a.conversation.key, tasks: cp.tasks.length, audit: true });
    this.#checkpoint();
    this.#pump();
    return { agentId, conversation: a.conversation, handover, checkpointTasks: cp.tasks.length };
  }

  /** Back-compat alias (Phase 01 API): identity is now preserved, so the same agent id is returned. */
  restoreContext(oldAgentId, replacement = {}) {
    return this.replaceConversation(oldAgentId, { key: replacement.id || replacement.key || null, url: replacement.url || null, reason: 'context-limit' }).agentId;
  }

  /** Structured checkpoint of everything an agent needs to continue. */
  checkpoint(agentId) {
    const a = this.#agent(agentId);
    const p = a.projectId ? this.state.projects[a.projectId] : null;
    const roots = Object.values(this.state.tasks).filter((t) => t.kind === 'work' && t.id === t.rootId && !t.cancelled && (t.agentId === agentId || t.supervisorId === agentId));
    const tasks = roots.map((r) => {
      const group = r.parentTaskId ? this.state.tasks[r.parentTaskId] : null;
      const units = Object.values(this.state.tasks).filter((t) => t.rootId === r.id);
      return {
        rootId: r.id, title: group ? `${group.title} › ${r.title}` : r.title, role: r.agentId === agentId ? 'executor' : 'supervisor',
        status: this.rootStatus(r.id), requirements: r.requirements || (group?.requirements ?? ''),
        ...(r.mission ? { mission: { ...r.mission }, missionPaused: !!r.missionPaused, lastSupervisorDecision: r.lastSupervisorDecision || null,
          lastWorkerReport: this.#latestWork(r.id)?.workerReport || null,
          evidenceAssessment: assessWorkerEvidence(this.#latestWork(r.id)?.workerReport,r.tests),
          pendingUnits: units.filter(u=>!TERMINAL.has(u.status) || u.status==='needs-review').map(u=>({id:u.id,kind:u.kind,agentId:u.agentId,round:u.round,status:u.status})).slice(0,8) } : {}),
        checklist: group ? group.children.map((c) => ({ title: this.state.tasks[c].title, status: this.rootStatus(c) })) : [],
        criteria: r.criteria.map((c) => ({ id: c.id, text: c.text, state: c.state, evidence: c.evidence.filter((e) => !e.superseded).slice(-1)[0] || null })),
        verifiedWork: r.criteria.filter((c) => c.state === 'verified').map((c) => c.text),
        remainingWork: r.criteria.filter((c) => c.state !== 'verified').map((c) => `${c.text} (${c.state})`),
        decisions: (p?.decisions || []).slice(-10).map((d) => d.text),
        contracts: Object.values(p?.contracts || {}).filter((c) => !r.needsContracts.length || r.needsContracts.includes(c.name)).map((c) => `${c.name} v${c.version} (${c.state}): ${c.body}`),
        refs: r.refs, tests: r.tests.slice(-10),
        blockers: r.blockers.filter((b) => !b.resolvedAt).map((b) => b.text),
        pendingApprovals: units.filter((u) => ['awaiting-approval', 'needs-review'].includes(u.status)).map((u) => `${u.id} (${u.status})`),
        nextAction: this.nextAction(r.id).text,
      };
    });
    return {
      format: 'drvo-checkpoint/1', generatedAt: this.now(),
      agent: { id: a.id, name: a.name, role: a.role, adapterId: a.adapterId, projectId: a.projectId, conversation: a.conversation, previousConversations: a.conversations.length },
      project: p ? { id: p.id, name: p.name } : null, tasks,
    };
  }

  handover(agentId, opts) { return buildHandover(this.checkpoint(agentId), opts); }

  /** Delete everything whose id starts with prefix (e.g. the clearly marked demo projects). */
  purge(prefix) {
    if (this.inflight.size) throw new Error('Stop the run and wait for in-flight work before deleting.');
    const match = (id) => typeof id === 'string' && (id.startsWith(prefix) || id.startsWith(`ctx:${prefix}`));
    let removed = 0;
    for (const id of Object.keys(this.state.tasks)) if (match(id) || match(this.state.tasks[id].agentId) || match(this.state.tasks[id].projectId)) { delete this.state.tasks[id]; removed += 1; }
    this.state.order = this.state.order.filter((id) => this.state.tasks[id]);
    for (const id of Object.keys(this.state.agents)) if (match(id)) { delete this.state.agents[id]; delete this.state.contexts[id]; }
    for (const id of Object.keys(this.state.projects)) if (match(id)) delete this.state.projects[id];
    this.state.comms = this.state.comms.filter((m) => !match(m.projectId));
    for (const [id, c] of Object.entries(this.state.conflicts)) if (match(c.projectId)) delete this.state.conflicts[id];
    if (this.state.supervisorId && !this.state.agents[this.state.supervisorId]) this.state.supervisorId = null;
    this.#emit('purge', { prefix, tasks: removed });
    return this.#checkpoint();
  }

  // ======================= queries =======================
  busy() { return this.inflight.size > 0; }

  /** Derived queue only. The existing scheduler order remains the single source of truth. */
  supervisorQueues() {
    const queues={};
    for (const id of this.state.order) {
      const u=this.state.tasks[id];
      const root=u && this.state.tasks[u.rootId];
      if (u?.kind!=='review' || !root?.mission || root.cancelled ||
          (TERMINAL.has(u.status) && u.status!=='needs-review')) continue;
      const sv=this.state.agents[u.agentId];
      if (!sv || sv.role!=='supervisor' || sv.projectId!==root.projectId || root.supervisorId!==sv.id) continue;
      const q=queues[sv.id] ||= {current:null,waiting:[],held:[]};
      const row={unitId:u.id,rootId:root.id,workerId:root.agentId,projectId:root.projectId,
        title:root.title,round:u.round,status:u.status};
      if (['sending','dispatching','awaiting-response','awaiting-operator','needs-review'].includes(u.status)) {
        if (!q.current) q.current=row;
        else q.held.push({...row,reason:'Another review is outstanding'});
      } else if (this.missionHold(u.id) || u.status==='blocked' || u.status==='awaiting-approval' ||
          sv.session!=='active' || !sv.availability.ok || this.state.projects[root.projectId]?.paused ||
          root.blockers?.some(b=>!b.resolvedAt) || u.waitingOn?.length) {
        q.held.push({...row,reason:this.missionHold(u.id)?'Mission paused':u.blockedReason || 'Waiting for approval or availability'});
      } else q.waiting.push(row);
    }
    return queues;
  }

  status() {
    const s = JSON.parse(JSON.stringify(this.state));
    // the UI needs only a summary of stored checkpoints (full ones via checkpoint()/handover())
    for (const c of Object.values(s.contexts)) c.checkpoints = (c.checkpoints || []).map((x) => ({ at: x.at, reason: x.reason, tasks: x.checkpoint.tasks.length }));
    s.progress = this.progress();
    s.agentStates = this.agentStates();
    s.supervisorQueues = this.supervisorQueues();
    s.pendingApprovals = Object.values(this.state.tasks).filter((t) => t.status === 'awaiting-approval' || t.status === 'needs-review').map((t) => ({ taskId: t.id, kind: t.status }));
    s.pendingReviews = Object.values(this.state.tasks).filter((t) => t.kind === 'review' && !TERMINAL.has(t.status)).map((t) => ({ taskId: t.id, rootId: t.rootId, agentId: t.agentId, status: t.status }));
    s.awaitingOperator = Object.values(this.state.tasks).filter((t) => t.status === 'awaiting-operator' || (t.status === 'awaiting-response' && !this.#autonomous(this.state.agents[t.agentId]))).map((t) => ({ taskId: t.id, agentId: t.agentId, status: t.status, kind: t.kind }));
    s.blocked = Object.values(this.state.tasks).filter((t) => t.status === 'blocked').map((t) => ({ taskId: t.id, reason: t.blockedReason }));
    s.nextActions = {};
    s.rootStatus = {};
    for (const t of Object.values(this.state.tasks)) if (t.id === t.rootId && (t.kind === 'work' || t.kind === 'group')) { s.nextActions[t.id] = this.nextAction(t.id); s.rootStatus[t.id] = this.rootStatus(t.id); }
    s.delivery = {};
    for (const p of Object.values(this.state.projects)) s.delivery[p.id] = this.delivery(p.id);
    return s;
  }

  /**
   * Verified progress per project and task. Only VERIFIED acceptance criteria count.
   * Claimed / under-review / rework criteria are reported separately and count as 0.
   */
  progress() {
    const projects = {};
    const tasks = {};
    for (const r of Object.values(this.state.tasks)) {
      if (r.kind !== 'work' || r.id !== r.rootId || r.cancelled) continue;
      const pid = r.projectId || '(none)';
      const p = (projects[pid] ||= { projectId: pid, items: 0, verified: 0, claimed: 0, underReview: 0, rework: 0, open: 0, tasks: 0, accepted: 0, percent: 0 });
      const tp = criteriaCounts(r.criteria);
      tasks[r.id] = { ...tp, percent: tp.items ? Math.round((tp.verified / tp.items) * 100) : 0, accepted: this.#rootAccepted(r.id) };
      for (const k of ['items', 'verified', 'claimed', 'underReview', 'rework', 'open']) p[k] += tp[k];
      p.tasks += 1;
      if (this.#rootAccepted(r.id)) p.accepted += 1;
    }
    for (const g of Object.values(this.state.tasks)) {
      if (g.kind !== 'group' || g.cancelled) continue;
      const agg = { items: 0, verified: 0, claimed: 0, underReview: 0, rework: 0, open: 0 };
      for (const c of g.children) if (tasks[c]) for (const k of Object.keys(agg)) agg[k] += tasks[c][k];
      tasks[g.id] = { ...agg, percent: agg.items ? Math.round((agg.verified / agg.items) * 100) : 0, accepted: this.#rootAccepted(g.id) };
    }
    let items = 0, verified = 0;
    for (const p of Object.values(projects)) { p.percent = p.items ? Math.round((p.verified / p.items) * 100) : 0; items += p.items; verified += p.verified; }
    return { projects, tasks, overall: { items, verified, percent: items ? Math.round((verified / items) * 100) : 0 } };
  }

  agentStates() {
    const out = {};
    for (const a of Object.values(this.state.agents)) {
      const mine = Object.values(this.state.tasks).filter((t) => t.agentId === a.id && t.kind !== 'group');
      if (a.session === 'retired') out[a.id] = a.replacedBy ? `retired → ${a.replacedBy}` : 'retired';
      else if (!a.availability.ok) out[a.id] = `unavailable (${a.availability.reason})`;
      else if (this.inflight.has(a.id)) out[a.id] = 'working';
      else if (a.session === 'paused') out[a.id] = `paused (${a.pausedReason})`;
      else if (mine.some((t) => t.status === 'sending')) out[a.id] = 'sending (operator-confirmed)';
      else if (mine.some((t) => t.status === 'awaiting-operator')) out[a.id] = 'awaiting operator send';
      else if (mine.some((t) => t.status === 'awaiting-response')) out[a.id] = this.#autonomous(a) ? 'working' : 'awaiting operator result';
      else if (mine.some((t) => GATED.has(t.status))) out[a.id] = 'waiting';
      else out[a.id] = 'idle';
    }
    return out;
  }

  /** Root-level status: accepted | in-progress | blocked | awaiting-approval | needs-review | cancelled | planning | queued */
  rootStatus(rootId) {
    const r = this.state.tasks[rootId];
    if (!r) return 'unknown';
    if (r.cancelled) return 'cancelled';
    if (this.#rootAccepted(rootId)) return 'accepted';
    if (r.missionPaused || this.state.tasks[r.parentTaskId]?.missionPaused) return 'paused';
    if (r.kind === 'group') {
      if (!r.children.length) {
        const plan=this.state.tasks[`${rootId}#plan`];
        if(plan?.status==='needs-review')return 'needs-review';
        if(['failed','blocked','cancelled'].includes(plan?.status))return 'blocked';
        return plan ? 'planning' : 'queued';
      }
      const st = r.children.map((c) => this.rootStatus(c));
      for (const k of ['needs-review', 'blocked', 'awaiting-approval']) if (st.includes(k)) return k;
      return st.some((x) => x !== 'queued') ? 'in-progress' : 'queued';
    }
    const units = Object.values(this.state.tasks).filter((t) => t.rootId === rootId);
    if (units.some((u) => u.status === 'needs-review')) return 'needs-review';
    if (units.some((u) => u.status === 'blocked')) return 'blocked';
    if (r.blockers.some((b) => !b.resolvedAt)) return 'blocked';
    if (units.some((u) => u.status === 'awaiting-approval')) return 'awaiting-approval';
    if (r.criteria.some((c) => c.state === 'rework') && !units.some((u) => !TERMINAL.has(u.status))) return 'rework-limit';
    if (units.every((u) => u.status === 'queued' && !u.attempts)) return 'queued';
    return 'in-progress';
  }

  /** The next recommended action for a root task (who must do what). */
  nextAction(rootId) {
    const r = this.state.tasks[rootId];
    if (!r) return { actor: null, text: 'unknown task' };
    if (r.cancelled) return { actor: null, text: 'Cancelled' };
    if (this.#rootAccepted(rootId)) return { actor: null, text: 'Done — all acceptance criteria verified' };
    if (r.kind==='group'&&r.missionPaused) {
      const sent=Object.values(this.state.tasks).find(u=>(u.rootId===r.id||r.children.includes(u.rootId))&&['awaiting-response','needs-review','sending','dispatching'].includes(u.status));
      if(sent)return {...this.#unitAction(sent),text:'Workflow paused — '+this.#unitAction(sent).text};
      return {actor:'operator',text:'Workflow paused — resume when ready',resumeMission:true};
    }
    if (r.kind === 'group') {
      if (!r.children.length) {
        const plan = this.state.tasks[`${rootId}#plan`];
        if(plan&&['failed','cancelled'].includes(plan.status))return {actor:'operator',text:'Planning did not complete — inspect the plan or cancel this workflow.',unitId:plan.id};
        return plan ? this.#unitAction(plan) : { actor: 'operator', text: 'Add subtasks' };
      }
      const candidates=r.children.filter(c=>!this.#rootAccepted(c)).map(c=>({id:c,next:this.nextAction(c)}));
      // Prefer an outstanding response/send over queued siblings; don't point at
      // a dependency-waiting child when another child has an actionable step.
      const priority=n=>{
        const u=this.state.tasks[n.unitId];
        if(['needs-review','awaiting-response','sending','dispatching'].includes(u?.status))return 0;
        if(u?.status==='awaiting-operator'&&!n.resumeMission)return 1;
        if(n.actor==='operator'&&!n.resumeMission)return 2;
        if(n.resumeMission)return 3;
        return n.actor?4:5;
      };
      candidates.sort((a,b)=>priority(a.next)-priority(b.next));
      for(const {id:c,next:n} of candidates)if(n.actor)return {...n,text:`${this.state.tasks[c].title}: ${n.text}`};
      return { actor: null, text: 'Waiting for subtasks' };
    }
    if (r.missionPaused) {
      const sent = Object.values(this.state.tasks).find(u=>u.rootId===rootId && ['awaiting-response','needs-review','sending','dispatching'].includes(u.status));
      if (sent) return { actor:'operator', text:'Mission paused — record or resolve the existing outcome before resuming', unitId:sent.id, record:sent.status==='awaiting-response' };
      return { actor:'operator', text:'Mission paused — resume when ready', resumeMission:true };
    }
    const active = r.blockers.find((b) => !b.resolvedAt);
    if (active) return { actor: 'operator', text: `Resolve blocker: ${active.text}`, blockerId: active.id };
    const nr = Object.values(this.state.tasks).find((t) => t.rootId === rootId && t.status === 'needs-review');
    if (nr) return this.#unitAction(nr);
    const units = Object.values(this.state.tasks).filter((t) => t.rootId === rootId && !TERMINAL.has(t.status)).sort((a, b) => a.seq - b.seq);
    if (units.length) return this.#unitAction(units[0]);
    const claimed = r.criteria.filter((c) => c.state === 'claimed' || c.state === 'under-review');
    if (claimed.length && !r.supervisorId) return { actor: 'operator', text: `Verify ${claimed.length} claimed criteria with evidence (no supervisor)`, criteria: claimed.map((c) => c.id) };
    if (claimed.length && r.supervisorId) return { actor: 'operator', text: 'Request a supervisor review', rereview: true };
    if (r.mission && (HOLD_ACTIONS.includes(r.lastSupervisorDecision?.action) || (r.criteria.every(c=>c.state==='verified') && r.lastSupervisorDecision?.action !== 'COMPLETE')) && !this.#rootAccepted(rootId)) return { actor: 'operator', text: 'Request supervisor review after resolving the hold', rereview: true };
    if (r.criteria.some((c) => c.state === 'rework')) return { actor: 'operator', text: 'Rework limit reached — decide: reopen, reassign or cancel' };
    const latest = this.#latestWork(rootId);
    if (latest?.status === 'failed') return { actor: 'operator', text: `Last attempt failed (${latest.history.at(-1)?.code || 'see history'}) — reopen criteria or cancel` };
    return { actor: null, text: 'Waiting' };
  }

  #unitAction(u) {
    const who = this.#name(u.agentId);
    const live = !this.#autonomous(this.state.agents[u.agentId]);
    switch (u.status) {
      case 'awaiting-approval': return { actor: 'operator', text: `Approve dispatch of ${u.kind} ${u.id}`, unitId: u.id };
      case 'blocked': return { actor: 'operator', text: u.blockedReason==='mission-instruction-too-long' ? `Instruction exceeds the ${MISSION_INSTRUCTION_MAX}-character limit. Nothing sent. Preserve this checkpoint; split the mission or create a smaller replacement mission rather than dropping required instructions.` : `Blocked: ${u.blockedReason}`, unitId: u.id };
      case 'awaiting-operator': return { actor: 'operator', text: `Send the prepared ${u.kind} instruction to ${who} (per-send confirmation)`, unitId: u.id, prepared: true };
      case 'awaiting-response': return live ? { actor: 'operator', text: `Record ${who}'s ${u.kind === 'review' ? 'review verdict' : 'result'} with evidence`, unitId: u.id, record: true } : { actor: u.kind === 'review' ? 'supervisor' : 'executor', text: `${who} is working`, unitId: u.id };
      case 'dispatching': return { actor: 'system', text: `Dispatching to ${who}`, unitId: u.id };
      case 'sending': return { actor: 'system', text: `Your confirmed send to ${who} is in progress`, unitId: u.id };
      case 'needs-review': return { actor: 'operator', text: `Decide the unknown outcome of ${u.id} (check the conversation)`, unitId: u.id };
      case 'queued': {
        if (u.waitingOn.length) return { actor: null, text: `Waiting for: ${u.waitingOn.join(', ')}`, unitId: u.id };
        const a = this.state.agents[u.agentId];
        if (a?.session === 'paused') return { actor: 'operator', text: `${who} is paused (${a.pausedReason})`, unitId: u.id };
        if (this.state.run !== 'running' && this.#autonomous(a)) return { actor: 'operator', text: 'Start the run', unitId: u.id };
        if (u.waitingOnResource) return { actor: null, text: `Waiting for shared resource ${u.waitingOnResource}`, unitId: u.id };
        return { actor: 'system', text: `Queued for ${who}`, unitId: u.id };
      }
      default: return { actor: null, text: u.status, unitId: u.id };
    }
  }

  /** Delivery coordination: a project is ready when every task is accepted and nothing is open. */
  delivery(projectId) {
    const roots = Object.values(this.state.tasks).filter((t) => t.projectId === projectId && t.id === t.rootId && (t.kind === 'work' || t.kind === 'group') && !t.cancelled && !t.parentTaskId);
    const outstanding = roots.filter((r) => !this.#rootAccepted(r.id)).map((r) => ({ taskId: r.id, title: r.title, next: this.nextAction(r.id).text }));
    const openConflicts = Object.values(this.state.conflicts).filter((c) => c.projectId === projectId && c.state === 'open').length;
    const openRequests = this.state.comms.filter((m) => m.projectId === projectId && m.kind === 'request' && m.state === 'open').length;
    return { ready: roots.length > 0 && !outstanding.length && !openConflicts && !openRequests, tasks: roots.length, outstanding, openConflicts, openRequests };
  }

  idle() {
    return new Promise((resolve) => { this.idleWaiters.push(resolve); this.#maybeIdle(); });
  }

  async flush({required=false}={}) {
    await this.saving;
    if(required&&this.checkpointFailed){
      // Retry only the current snapshot, not the result or the instruction.
      try { await this.#checkpoint({required:true}); }
      catch { throw new Error('Result applied in memory; local checkpoint not confirmed. Keep the original response; do not resend the instruction.'); }
    }
  }

  // ======================= persistence =======================
  static async restore({ transport, store, ...opts }) {
    const o = new Orchestrator({ transport, store, ...opts });
    const raw = store ? await store.load() : null;
    if (!raw) return o;
    const snap = migrate(raw, o.now());
    for (const k of ['progress', 'agentStates', 'pendingApprovals', 'pendingReviews', 'awaitingOperator', 'blocked', 'nextActions', 'rootStatus', 'delivery', 'supervisorQueues']) delete snap[k];
    o.state = { ...emptyState(), ...snap };
    let changed = (raw.schema || 1) !== SCHEMA || snap.run === 'running';
    o.state.run = snap.run === 'running' ? 'paused' : snap.run; // never auto-resume after a restart
    for (const t of Object.values(o.state.tasks)) {
      if (t.status === 'dispatching' || t.status === 'sending' || (t.status === 'awaiting-response' && o.#autonomous(o.state.agents[t.agentId]))) {
        changed = true;
        o.#set(t, 'needs-review', { reason: 'interrupted by restart' });
        const a = o.state.agents[t.agentId];
        if (a) { a.session = 'paused'; a.pausedReason = 'needs-review'; }
      }
    }
    // Existing persisted drafts may have been clipped by an earlier release. Rebuild
    // only unsent structured instructions, never an already armed or submitted step.
    for(const t of Object.values(o.state.tasks)) {
      const root=o.state.tasks[t.rootId];
      if(t.status!=='awaiting-operator'||!root?.mission||!(['work','review'].includes(t.kind)||usesPlanPacket(t,root))) continue;
      const before=t.prepared;
      if(!o.#prepareInstruction(t)) { changed=true; continue; }
      if(t.prepared!==before) { t.evidenceRefreshRequired=true; changed=true; }
    }
    // A service worker wakes often; only record a restore that actually changed state.
    if (changed) { o.#emit('run.restored', { run: o.state.run, migratedFrom: raw.schema || 1 }); await o.#checkpoint(); }
    return o;
  }

  // ======================= internals: gating =======================
  #project(id) { const p = this.state.projects[id]; if (!p) throw new Error('unknown-project'); return p; }
  #agent(id) { const a = this.state.agents[id]; if (!a) throw new Error('unknown-agent'); return a; }
  #rootTask(id) { const r = this.state.tasks[id]; if (!r || r.id !== r.rootId || !(r.kind === 'work' || r.kind === 'group')) throw new Error('unknown-task'); return r; }
  #sending(agentId) { return Object.values(this.state.tasks).some((t) => t.agentId === agentId && t.status === 'sending'); }
  #name(id) { return id === 'operator' ? 'Operator' : this.state.agents[id]?.name || id; }
  #autonomous(agent) { return !!agent && supports(agent.adapterId, 'autonomousExecution'); }

  #latestWork(rootId) {
    let latest = null;
    for (const t of Object.values(this.state.tasks)) if (t.kind === 'work' && t.rootId === rootId && (!latest || t.round > latest.round)) latest = t;
    return latest;
  }

  #rootAccepted(rootId) {
    const r = this.state.tasks[rootId];
    if (!r || r.cancelled) return false;
    if (r.mission && r.blockers?.some(b=>!b.resolvedAt)) return false;
    if (r.kind === 'group') return r.children.length > 0 && r.children.every((c) => this.#rootAccepted(c));
    if (r.kind !== 'work') return r.status === 'completed';
    if (r.compacted) return !r.criteria?.length || r.criteria.every((c) => c.state === 'verified'); // folded steps
    const latest = this.#latestWork(rootId);
    if (!latest || latest.status !== 'completed') return false;
    if (!r.criteria?.length) return !latest.supervisorId || latest.approved === true;
    return (!r.mission || (latest.approved === true && (!r.lastSupervisorDecision || (r.lastSupervisorDecision.action === 'COMPLETE' && r.lastSupervisorDecision.workerUnitId === latest.id)))) && r.criteria.every((c) => c.state === 'verified');
  }

  #dependsTransitively(from, target, seen = new Set()) {
    if (seen.has(from)) return false;
    seen.add(from);
    const t = this.state.tasks[from];
    if (!t) return false;
    const deps = [...(t.dependsOn || []), ...(t.kind === 'group' ? [] : t.parentTaskId ? (this.state.tasks[t.parentTaskId]?.dependsOn || []) : [])];
    return deps.includes(target) || deps.some((d) => this.#dependsTransitively(d, target, seen));
  }

  /** Why a dependency cannot be satisfied right now without intervention (or null). */
  #depProblem(rootId) {
    const r = this.state.tasks[rootId];
    if (!r) return 'unknown dependency';
    if (r.cancelled) return `${rootId} cancelled`;
    if (r.kind === 'group') {
      for (const c of r.children) { const p = this.#depProblem(c); if (p) return p; }
      return null;
    }
    if (r.compacted && this.#rootAccepted(rootId)) return null;
    const t = this.#latestWork(rootId);
    if (!t) return 'unknown dependency';
    if (['failed', 'needs-review', 'cancelled'].includes(t.status)) return `${rootId} ${t.status}`;
    if (t.status === 'blocked') return `${rootId} blocked`;
    if (r.blockers?.some((b) => !b.resolvedAt)) return `${rootId} blocked`;
    if (t.status === 'completed' && t.supervisorId && t.approved === false && (r.reworkRounds || 0) >= this.limits.maxReworkRounds) return `${rootId} rejected`;
    return null;
  }

  #gate(task) {
    if (!task || !GATED.has(task.status) || task.kind === 'group') return;
    if (task.status === 'blocked' && task.blockedReason === 'context-limit') return; // released by replaceConversation
    const root = this.state.tasks[task.rootId];
    const agent = this.state.agents[task.agentId];
    const problems = [];
    if (!agent || agent.session === 'retired') problems.push('agent unavailable (retired) — reassign');
    if (root?.mission && ['work', 'plan', 'review'].includes(task.kind)) {
      try { this.#validateAgentSupervisor(this.#agent(root.agentId), root.supervisorId); }
      catch { problems.push('mission supervisor invalid — reassign'); }
    }
    if (task.kind === 'work' && root?.blockers?.some((b) => !b.resolvedAt)) problems.push(`blocker: ${root.blockers.find((b) => !b.resolvedAt).text}`);
    problems.push(...task.dependsOn.map((d) => this.#depProblem(d)).filter(Boolean));
    if (problems.length) {
      if (task.status === 'awaiting-operator') task.prepared = null;
      if (task.status !== 'blocked' || task.blockedReason !== problems[0]) { task.blockedReason = problems[0]; this.#set(task, 'blocked', { reason: problems[0] }); }
      return;
    }
    if(task.status==='blocked' && task.blockedReason==='mission-instruction-too-long') {
      try { this.#instructionFor(task); }
      catch(e) { if(e?.message==='mission-instruction-too-long') return; throw e; }
    }
    const waiting = task.dependsOn.filter((d) => !this.#rootAccepted(d));
    if (task.kind === 'work' && root?.needsContracts) {
      const p = this.state.projects[task.projectId];
      for (const n of root.needsContracts) if (p?.contracts[n]?.state !== 'agreed') waiting.push(`contract:${n}`);
    }
    task.waitingOn = waiting;
    if (task.status === 'blocked') { task.blockedReason = null; this.#set(task, 'queued', { recovered: true }); }
    if (task.status === 'awaiting-operator' && waiting.length) { task.prepared = null; this.#set(task, 'queued', { waiting: true }); }
    if (!task.waitingOn.length && task.requiresApproval && !task.approvedToRun && task.status === 'queued') this.#set(task, 'awaiting-approval', {});
  }

  /** Resource held by another root's active unit (prevents conflicting concurrent operations). */
  #resourceBusy(task) {
    const root = this.state.tasks[task.rootId];
    if (!root?.writes?.length || task.kind !== 'work') return null;
    for (const u of Object.values(this.state.tasks)) {
      // An unknown send outcome may still be changing the resource. Keep the lock
      // until the operator resolves it, even when the mission was cancelled.
      if (u.rootId === task.rootId || u.kind !== 'work' || (!ACTIVE_UNIT.has(u.status) && u.status !== 'needs-review')) continue;
      const other = this.state.tasks[u.rootId];
      const hit = other?.writes?.find((w) => root.writes.includes(w));
      if (hit) return hit;
    }
    return null;
  }

  #runnable(t, now = this.now()) {
    const a = this.state.agents[t.agentId];
    const p = t.projectId ? this.state.projects[t.projectId] : null;
    const root=this.state.tasks[t.rootId];
    if (this.missionHold(t.id)) return false;
    if (!(t.status === 'queued' && !t.waitingOn.length && (!t.requiresApproval || t.approvedToRun) && t.notBefore <= now
      && a && a.session === 'active' && a.availability.ok && !(p && p.paused))) return false;
    const busy = this.#resourceBusy(t);
    if (busy !== (t.waitingOnResource || null)) t.waitingOnResource = busy;
    return !busy;
  }

  #detectConflicts() {
    const open = Object.values(this.state.tasks).filter((t) => t.kind === 'work' && t.id === t.rootId && t.writes?.length && !t.cancelled && !this.#rootAccepted(t.id));
    for (let i = 0; i < open.length; i++) {
      for (let j = i + 1; j < open.length; j++) {
        const a = open[i], b = open[j];
        if (a.projectId !== b.projectId || a.agentId === b.agentId) continue;
        const res = a.writes.find((w) => b.writes.includes(w));
        if (!res || this.#dependsTransitively(a.id, b.id) || this.#dependsTransitively(b.id, a.id)) continue;
        this.#addConflict({ projectId: a.projectId, type: 'resource', resource: res, tasks: [a.id, b.id], note: `${a.title} and ${b.title} both change ${res}` });
      }
    }
    for (const c of Object.values(this.state.conflicts)) {
      if (c.state === 'open' && c.type === 'resource' && c.tasks.some((id) => { const t = this.state.tasks[id]; return !t || t.cancelled || this.#rootAccepted(id); })) {
        c.state = 'closed'; c.resolvedAt = this.now(); c.resolution = 'no longer concurrent';
      }
    }
  }

  #addConflict({ projectId, type, resource, tasks, note }) {
    const id = `${type}:${resource}:${[...tasks].sort().join('+')}`;
    const ex = this.state.conflicts[id];
    if (ex && ex.state === 'open') return ex;
    if (ex && type === 'resource') return ex; // resolved once; not re-raised for the same pair
    const c = { id, projectId, type, resource, tasks: [...tasks], note, state: 'open', at: this.now() };
    this.state.conflicts[id] = c;
    this.#emit('conflict.detected', { projectId, conflictId: id, resource, tasks, audit: true });
    return c;
  }

  // ======================= scheduler (event-driven, no polling) =======================
  #pump() {
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    for (const id of this.state.order) this.#gate(this.state.tasks[id]);
    this.#detectConflicts();
    this.#prepareOperatorUnits();
    if (this.state.run !== 'running') { this.#maybeIdle(); return; }
    if (this.#checkStopConditions()) return;
    const now = this.now();
    for (const agent of Object.values(this.state.agents)) {
      if (this.inflight.size >= this.limits.maxConcurrent) break;
      if (!this.#autonomous(agent) || agent.session !== 'active' || this.inflight.has(agent.id)) continue;
      const task = this.state.order.map((id) => this.state.tasks[id]).find((t) => t && t.agentId === agent.id && t.kind !== 'group' && this.#runnable(t, now));
      if (!task) continue;
      if (this.state.dispatches >= this.limits.maxDispatches) { this.stop('budget-exhausted'); return; }
      const p = this.#runTask(agent, task).finally(() => { this.inflight.delete(agent.id); this.#pump(); });
      this.inflight.set(agent.id, p);
    }
    this.#scheduleRetry();
    this.#maybeIdle();
  }

  /** Live (operator-mediated) agents: prepare their next unit; at most one outstanding unit per agent. */
  #prepareOperatorUnits() {
    if (this.state.run === 'paused' || this.state.run === 'stopped') return;
    const now = this.now();
    // Index the existing order once per pump, not once per agent. Keep FIFO
    // among runnable units, including first-position handovers.
    let preparedAny = false;
    const byAgent = new Map();
    for (const id of this.state.order) {
      const t=this.state.tasks[id];
      if (!t || t.kind==='group') continue;
      if (!byAgent.has(t.agentId)) byAgent.set(t.agentId,[]);
      byAgent.get(t.agentId).push(t);
    }
    for (const agent of Object.values(this.state.agents)) {
      if (this.#autonomous(agent) || agent.session !== 'active') continue;
      const mine = byAgent.get(agent.id) || [];
      if (mine.some((t) => t.status === 'awaiting-operator' || t.status === 'awaiting-response' || t.status === 'sending' || (t.status==='needs-review' && this.state.tasks[t.rootId]?.mission))) continue;
      // A preparation hold is local to that mission, not to the shared agent.
      // Continue in FIFO order in this same event; do not wait for another pump.
      for (const next of mine) {
        if (!this.#runnable(next, now) || !this.#prepareInstruction(next)) continue;
        this.#set(next, 'awaiting-operator', { preparedHash: textHash(next.prepared) });
        preparedAny = true;
        break;
      }
    }
    // Save the final prepared state once for the entire pump, not once per agent.
    if (preparedAny) this.#checkpoint();
  }

  // Overflow is an explicit, recoverable hold, not a partial command or a failed send.
  #prepareInstruction(u) {
    try {
      u.prepared=this.#instructionFor(u);
      return true;
    } catch(e) {
      if(e?.message!=='mission-instruction-too-long') throw e;
      u.prepared=null;
      if(u.status!=='blocked'||u.blockedReason!==e.message) {
        u.blockedReason=e.message;
        this.#set(u,'blocked',{reason:e.message,audit:true});
        this.#checkpoint();
      }
      return false;
    }
  }

  // Derive shared context from the existing checkpoint, not a duplicate memory store.
  // Only completed supervised missions in the exact same project qualify.
  #projectMemory(root) {
    if (!root?.mission || !root.projectId) return [];
    const entries = [], seen = new Set([root.id]);
    const shorten = (value, max) => {
      const s = String(value || '');
      return s.length > max ? s.slice(0, max - 1) + '…' : s;
    };
    const add = (id, relation) => {
      if (entries.length >= 3 || seen.has(id)) return;
      seen.add(id);
      const t = this.state.tasks[id];
      if (!t || t.id !== t.rootId || t.kind !== 'work' || t.projectId !== root.projectId ||
        !t.mission || t.cancelled || t.lastSupervisorDecision?.action !== 'COMPLETE' || !this.#rootAccepted(id)) return;
      const verified = t.criteria.filter(c => c.state === 'verified');
      entries.push({ rootId: t.id, relation, title: shorten(t.title, 100), scope: shorten(t.mission.scope, 140),
        verifiedCount: verified.length, criteria: verified.slice(0, 3).map(c => shorten(c.text, 120)),
        source: 'supervisor-reviewed', independentlyVerified: false });
    };
    // Explicit dependencies come first. Then consider up to eight recent completed
    // same-project mission candidates, stopping after three entries.
    for (const id of root.dependsOn || []) add(id, 'dependency');
    let candidates = 0;
    for (let i = this.state.order.length - 1; i >= 0 && entries.length < 3 && candidates < 8; i--) {
      const t = this.state.tasks[this.state.order[i]];
      if (!t || seen.has(t.id) || t.id !== t.rootId || t.projectId !== root.projectId ||
        !t.mission || t.lastSupervisorDecision?.action !== 'COMPLETE') continue;
      candidates++;
      add(t.id, 'recent-project-mission');
    }
    return entries;
  }

  #instructionFor(u) {
    const root = this.state.tasks[u.rootId];
    const p = u.projectId ? this.state.projects[u.projectId] : null;
    const parent = u.parentId ? this.state.tasks[u.parentId] : null;
    const reworkNotes = u.round > 0 ? (parent?.reworkNotes || null) : null;
    if (u.kind === 'context') return u.command;
    const ctx = {
      project: p, root: root?.kind === 'work' ? root : { ...root, criteria: [], refs: emptyRefs(), tests: [] }, agentName: this.#name(u.agentId), reworkNotes,
      contracts: Object.values(p?.contracts || {}).filter((c) => c.state === 'agreed' && (!root?.needsContracts?.length || root.needsContracts.includes(c.name))),
      decisions: (p?.decisions || []).slice(-8), requester: u.commId ? this.#name(this.state.comms.find((m) => m.id === u.commId)?.from) : null,
      planOwner: u.kind === 'plan',
      workerReport: u.kind === 'review' ? parent?.workerReport || null : null,
      projectMemory: ['work','review'].includes(u.kind) ? this.#projectMemory(root) : [],
    };
    return buildInstruction(u, ctx);
  }

  #checkStopConditions() {
    if (this.limits.deadlineMs != null && this.state.startedAt != null && this.now() - this.state.startedAt > this.limits.deadlineMs) {
      this.stop('deadline-reached');
      return true;
    }
    return false;
  }

  #meta(agent) { return { adapterId: agent.adapterId, role: agent.role, projectId: agent.projectId, name: agent.name, agentId: agent.id, conversationKey: agent.conversation.key }; }

  async #runTask(agent, task) {
    if (!this.#autonomous(agent)) throw new Error('autonomous dispatch refused for a non-autonomous adapter');
    // Refuse oversized mission instructions before consuming a dispatch or attempt.
    if(!this.#prepareInstruction(task)) return;
    task.attempts += 1;
    this.state.dispatches += 1;
    // `instruction` is the full prepared text; `command` is the compact local mock form.
    this.#set(task, 'dispatching', { attempt: task.attempts });
    await this.#checkpoint(); // BEFORE the dispatch: from here on a crash is an unknown outcome
    const key = agent.conversation.key;
    let sent;
    const canDispatch = () => this.state.run === 'running' && agent.session === 'active' &&
      agent.availability.ok && !this.state.projects[task.projectId]?.paused;
    try {
      sent = canDispatch()
        ? await this.transport.dispatch(key, { id: task.id, command: task.command, instruction: task.prepared, checklist: task.checklist, kind: task.kind }, { ...this.#meta(agent), canDispatch })
        : { status: 'deferred' };
    } catch (e) {
      sent = { status: 'unknown', error: String(e?.message || e) };
    }

    if (sent.status === 'deferred') {
      task.attempts -= 1;
      this.state.dispatches -= 1;
      this.#set(task, 'queued', { reason: 'dispatch paused before send' });
      await this.#checkpoint();
      return;
    }
    if (sent.status === 'failed' && sent.sent === false) {
      if (sent.code === 'conversation-limit') { await this.#contextLimit(agent, task); return; }
      if (sent.retryable && task.attempts < this.limits.maxAttemptsPerTask) {
        task.notBefore = this.now() + this.limits.retryBackoffMs * task.attempts;
        this.#set(task, 'queued', { retryOf: sent.code });
      } else {
        agent.consecutiveFailures += 1;
        this.#set(task, 'failed', { code: sent.code });
        this.#circuitBreaker(agent);
      }
      await this.#checkpoint();
      return;
    }
    if (sent.status !== 'sent') {
      this.#needsReview(agent, task, sent.error || sent.code || 'dispatch outcome unknown');
      await this.#checkpoint();
      return;
    }

    this.#set(task, 'awaiting-response');
    await this.#checkpoint();
    let resp;
    try { resp = await this.transport.awaitResponse(key, { id: task.id }, this.#meta(agent)); } catch (e) { resp = { state: 'error', error: String(e?.message || e) }; }

    if (resp.state === 'limit') {
      this.#set(task, 'failed', { code: 'agent-limit' });
      this.pause(agent.id, 'agent-limit');
    } else if (resp.state !== 'complete') {
      this.#needsReview(agent, task, `response ${resp.state}${resp.error ? `: ${resp.error}` : ''}`);
    } else {
      agent.consecutiveFailures = 0;
      task.response = { state: resp.state, simulated: true, text: String(resp.text || '').slice(0, 2000) };
      this.#applyResult(agent, task, parseMockResponse(resp.text), 'simulated');
    }
    await this.#checkpoint();
  }

  /** Shared by simulated responses and operator-recorded results. */
  #applyResult(agent, task, r, source) {
    const root = this.state.tasks[task.rootId];
    const p = task.projectId ? this.state.projects[task.projectId] : null;
    // A malformed structured plan must never create partial children or mutate project knowledge.
    if(task.kind==='plan'&&root?.mission){
      if(root.cancelled){this.#set(task,'completed',{discarded:'cancelled-plan'});return;}
      try{r={...r,subtasks:validateMissionPlan(r.subtasks)};}
      catch(e){this.#set(task,'failed',{code:e.message});this.#emit('mission.plan-rejected',{taskId:task.id,rootId:root.id,reason:e.message,audit:true});return;}
    }
    // shared project knowledge
    for (const d of r.decisions || []) this.post({ projectId: task.projectId, kind: 'decision', from: agent.id, body: d, taskId: task.rootId });
    for (const c of r.contracts || []) this.post({ projectId: task.projectId, kind: 'contract', from: agent.id, subject: `${c.name} v${c.version}`, body: c.body, contract: c, taskId: task.rootId });
    for (const q of r.requests || []) {
      try { this.post({ projectId: task.projectId, kind: 'request', from: agent.id, to: q.to, body: q.body, taskId: task.rootId }); } catch (e) { this.#emit('comm.rejected', { taskId: task.id, to: q.to, reason: String(e.message), audit: true }); }
    }
    if (root?.refs) { mergeRefs(root.refs, r.refs || {}); for (const t of r.tests || []) root.tests.push({ ...t, at: this.now(), source }); }

    if (task.kind === 'work') {
      for (const item of task.checklist) if (r.claimed.includes(item.text)) item.done = true;
      const allDone = task.checklist.every((i) => i.done);
      if (root.mission) {
        task.workerReport = {
          unitId: task.id, round: task.round, agentId: agent.id, missionVersion: root.mission.version,
          source, summary: String(r.summary || task.response?.text || r.evidence || 'No summary supplied').slice(0,L.summary),
          remaining: String(r.remaining || '').slice(0,L.remaining), proposedNext: String(r.proposedNext || '').slice(0,L.proposedNext),
          // Keep current-round evidence separate from the accumulated task evidence.
          refs: Object.fromEntries(Object.keys(emptyRefs()).map(k=>[k, (r.refs?.[k] || []).slice(0,L.refs).map(v=>String(v).slice(0,L.refLength))])),
          tests: (r.tests || []).slice(0,L.tests).map(t=>({name:String(t.name || '').slice(0,L.testName),result:String(t.result || '').slice(0,12),note:String(t.note || '').slice(0,L.testNote)})),
        };
      }
      for (const c of root.criteria) {
        const item = task.checklist.find((i) => i.text === c.text);
        if (item?.done && c.state !== 'verified') this.#setCriterion(c, 'claimed', { kind: 'executor-claim', by: agent.id, source, note: evidencePreview(r.summary || r.evidence || 'claimed complete'), ref: task.id });
      }
      this.#set(task, allDone ? 'completed' : 'failed', allDone ? {} : { code: 'checklist-incomplete' });
      if (root.mission && task.supervisorId) {
        // A supervised mission is reviewed even when no criteria were claimed. No blind continuation.
        if (!root.cancelled) this.#requestReview(task, root.criteria.filter((c) => c.state === 'claimed').map((c) => c.id));
      } else if (allDone) {
        // review everything claimed so far (covers earlier partial rounds too)
        const claimed = root.criteria.filter((c) => c.state === 'claimed').map((c) => c.id);
        if (task.supervisorId && claimed.length) this.#requestReview(task, claimed);
        else this.#recordContext(task, null);
      } else {
        // continuation: the remaining criteria go into a new round (bounded)
        const remaining = root.criteria.filter((c) => c.state === 'open' || c.state === 'rework').map((c) => c.id);
        if (remaining.length && (root.continuations || 0) < this.limits.maxContinuations) {
          root.continuations = (root.continuations || 0) + 1;
          this.#queueRound(root, task, remaining, `continue: ${remaining.length} criteria still open`, 'cont');
        } else this.#emit('task.continuation-limit', { taskId: task.id, rootId: root.id, audit: true });
      }
    } else if (task.kind === 'review') {
      this.#set(task, 'completed', {});
      this.#applyReview(task, r, source);
    } else if (task.kind === 'plan') {
      if (r.subtasks.length) { this.#addSubtasks(root, r.subtasks); this.#set(task, 'completed', { subtasks: r.subtasks.length }); }
      else this.#set(task, 'failed', { code: 'empty-plan' });
    } else if (task.kind === 'comm') {
      const q = this.state.comms.find((m) => m.id === task.commId);
      if (r.answer && q) { this.post({ projectId: task.projectId, kind: 'answer', from: agent.id, to: q.from, replyTo: q.id, body: r.answer }); this.#set(task, 'completed', {}); }
      else this.#set(task, 'failed', { code: 'no-answer' });
    } else {
      this.#set(task, 'completed', {});
    }
    if (p) this.#trimComms(p.id);
  }

  async #contextLimit(agent, task) {
    task.blockedReason = 'context-limit';
    this.#set(task, 'blocked', { reason: 'context-limit' });
    agent.session = 'paused';
    agent.pausedReason = 'context-limit';
    this.#emit('session.paused', { agentId: agent.id, reason: 'context-limit' });
    await this.#checkpoint();
    if (this.limits.autoRecoverContext && typeof this.transport.createReplacement === 'function' && !this.recovering.has(agent.id)) {
      this.recovering.add(agent.id);
      const rep = await this.transport.createReplacement(agent.conversation.key, this.#meta(agent));
      this.recovering.delete(agent.id);
      if (rep) this.replaceConversation(agent.id, { key: rep.id || rep.key, reason: 'context-limit' }, true);
    }
  }

  #recordContext(task, verdict) {
    const ctx = (this.state.contexts[task.agentId] ||= { entries: [], restoredFrom: null, checkpoints: [] });
    const root = this.state.tasks[task.rootId] || task;
    ctx.entries = ctx.entries.filter((e) => e.rootId !== task.rootId);
    ctx.entries.push({ rootId: task.rootId, taskId: task.id, title: root.title, done: task.checklist.filter((i) => i.done).length, total: task.checklist.length, verdict, at: this.now() });
    if (ctx.entries.length > this.limits.contextEntries) ctx.entries.splice(0, ctx.entries.length - this.limits.contextEntries);
    this.#storeCheckpoint(task.agentId, this.checkpoint(task.agentId), verdict || 'completed');
    this.#emit('context.checkpoint', { agentId: task.agentId, rootId: task.rootId });
  }

  #storeCheckpoint(agentId, cp, reason) {
    const ctx = (this.state.contexts[agentId] ||= { entries: [], restoredFrom: null, checkpoints: [] });
    ctx.checkpoints ||= [];
    ctx.checkpoints.push({ at: this.now(), reason, checkpoint: cp });
    // the latest checkpoint is the required recovery checkpoint and is always kept
    if (ctx.checkpoints.length > this.limits.checkpointsPerAgent) ctx.checkpoints.splice(0, ctx.checkpoints.length - this.limits.checkpointsPerAgent);
  }

  #requestReview(task, criteriaIds, suffix = null) {
    const sup = task.supervisorId;
    const root = this.state.tasks[task.rootId];
    if (!sup) return;
    for (const c of root.criteria) if (criteriaIds.includes(c.id) && c.state === 'claimed') this.#setCriterion(c, 'under-review', { kind: 'review-requested', by: 'system', source: 'system', note: `review by ${this.#name(sup)}` });
    this.enqueue(sup, {
      id: `${task.id}${suffix || `#review${task.round}`}`, kind: 'review', parentId: task.id, rootId: task.rootId, round: task.round,
      projectId: task.projectId, supervisorId: null, title: `Review: ${root?.title || task.title}`,
      command: `REVIEW ${task.id}: ${task.checklist.map((i) => i.text).join('; ')}`,
      checklist: ['verdict'], reviewCriteria: criteriaIds,
    });
  }

  #applyReview(reviewTask, r, source) {
    const parent = this.state.tasks[reviewTask.parentId];
    const root = this.state.tasks[reviewTask.rootId];
    if (!parent || !root) return;
    const reviewed = root.criteria.filter((c) => (reviewTask.reviewCriteria || []).includes(c.id));
    const evidenceNote = r.evidence || r.notes || (source === 'simulated' ? (reviewTask.response?.text || '').split('\n')[0] : '') || r.verdict;
    if (root.mission) {
      let action = r.action || (r.verdict === 'approved' ? (root.criteria.every(c=>c.state === 'verified' || reviewed.includes(c)) && parent.status === 'completed' ? 'COMPLETE' : 'CONTINUE') : 'REWORK');
      // Compare substantive report content and evidence, not just prose. A repeated
      // rejected claim is not progress; a changed test, reference, or verified criterion is.
      // Re-reviewing the same work round is never counted as a new loop.
      const report = parent.workerReport;
      const fingerprint = report ? supervisionFingerprint(report, root.criteria, reviewed) : null;
      const prior = root.supervisionProgress;
      const noProgress = !!(fingerprint && prior?.fingerprint === fingerprint && prior.round !== parent.round);
      if (!root.cancelled && noProgress && !HOLD_ACTIONS.includes(action) && action !== 'COMPLETE') action = 'STOP_LOOP';
      if (!root.cancelled && fingerprint) root.supervisionProgress = { round: parent.round, fingerprint };
      reviewTask.supervisorDecision = { action, requestedAction: r.action || null, unitId: reviewTask.id, workerUnitId: parent.id, round: reviewTask.round,
        agentId: reviewTask.agentId, missionVersion: root.mission.version, verdict: r.verdict,
        source, notes: String(r.notes || '').slice(0,L.notes), evidence: String(evidenceNote || '').slice(0,L.evidence) };
      reviewTask.supervisorDecision.evidenceAssessment=assessWorkerEvidence(report,root.tests);
      if(report?.commitEvidence) reviewTask.supervisorDecision.commitEvidence={...report.commitEvidence};
      if (root.cancelled) {
        reviewTask.supervisorDecision.auditOnly = true;
        this.#emit('supervisor.late-decision', { taskId: parent.id, rootId: root.id, action, auditOnly: true, audit: true });
        return;
      }
      root.lastSupervisorDecision = { ...reviewTask.supervisorDecision };
      this.#emit('supervisor.decision', { taskId: parent.id, rootId: root.id, action, audit: true });
      if (HOLD_ACTIONS.includes(action)) {
        parent.approved = false;
        for (const c of reviewed) if (c.state === 'under-review') this.#setCriterion(c, 'claimed', { kind: 'supervisor-hold', by: reviewTask.agentId, source, note: evidencePreview(r.notes), ref: reviewTask.id });
        this.addBlocker(root.id, action + ': ' + (noProgress ? 'Repeated worker report with no new criteria. Owner decision required.' : (r.notes || 'Owner decision required')));
        return;
      }
    }
    if (r.verdict === 'approved') {
      parent.approved = true;
      for (const c of reviewed) this.#setCriterion(c, 'verified', { kind: 'supervisor-review', by: reviewTask.agentId, source, note: evidencePreview(evidenceNote), ref: reviewTask.id });
      this.#recordContext(parent, 'approved');
      // a contract published by this task becomes agreed once its work is accepted
      const p = this.state.projects[root.projectId];
      if (this.#rootAccepted(root.id) && p) for (const c of Object.values(p.contracts)) if (c.taskId === root.id && c.state === 'proposed') this.agreeContract(p.id, c.name, reviewTask.agentId);
      this.#emit('supervisor.approved', { taskId: parent.id, rootId: root.id, audit: true });
      this.#afterAcceptanceChange(root);
      if (root.mission && !root.cancelled) {
        const remaining = root.criteria.filter(c => c.state === 'open' || c.state === 'rework').map(c => c.id);
        if (remaining.length && (root.continuations || 0) < this.limits.maxContinuations) {
          root.continuations = (root.continuations || 0) + 1;
          this.#queueRound(root, parent, remaining, r.notes || 'Continue within the owner mission; verify remaining criteria', 'cont');
        } else if (remaining.length) {
          this.#emit('task.continuation-limit', { taskId: parent.id, rootId: root.id, audit: true });
          this.addBlocker(root.id, 'Supervisor continuation limit reached. Owner decision required.');
        }
      }
    } else {
      const notes = r.notes || 'unspecified';
      parent.approved = false;
      parent.reworkNotes = notes;
      const named = r.reworkCriteria?.length ? reviewed.filter((c) => r.reworkCriteria.includes(c.text)) : [];
      // a rework verdict never verifies anything unless the criteria needing rework are identified
      const affected = named.length ? named : reviewed;
      const ok = reviewed.filter((c) => !affected.includes(c));
      for (const c of affected) this.#setCriterion(c, 'rework', { kind: 'supervisor-rework', by: reviewTask.agentId, source, note: evidencePreview(notes), ref: reviewTask.id });
      // A named correction must not redo the other claims or grant them unearned credit.
      // They remain claimed and join the next review alongside the corrected criteria.
      for (const c of ok) this.#setCriterion(c, root.mission ? 'claimed' : 'verified', { kind: root.mission ? 'review-deferred' : 'supervisor-review', by: reviewTask.agentId, source, note: evidencePreview(root.mission ? 'Review deferred until the targeted correction is returned: ' + notes : `accepted in partial review: ${notes}`), ref: reviewTask.id });
      this.#emit('supervisor.rework', { taskId: parent.id, rootId: root.id, notes, criteria: affected.length, audit: true });
      if ((root.reworkRounds || 0) + 1 > this.limits.maxReworkRounds) { this.#emit('supervisor.rework-limit', { taskId: parent.id, audit: true }); if (root.mission) this.addBlocker(root.id, 'Supervisor correction limit reached. Owner decision required.'); return; }
      root.reworkRounds = (root.reworkRounds || 0) + 1;
      const retryIds = root.mission ? root.criteria.filter(c => c.state === 'open' || c.state === 'rework').map(c => c.id) : affected.map(c => c.id);
      this.#queueRound(root, parent, retryIds, root.mission ? (reviewTask.supervisorDecision.action + ': ' + notes) : notes);
    }
  }

  #queueRound(root, prev, criteriaIds, notes, label = 'rework') {
    const round = (this.#latestWork(root.id)?.round ?? prev.round) + 1;
    prev.reworkNotes = notes;
    const crit = root.criteria.filter((c) => criteriaIds.includes(c.id));
    if (!crit.length) return;
    this.enqueue(root.agentId, {
      id: `${root.id}#${label}${round}`, kind: 'work', parentId: prev.id, rootId: root.id, round,
      projectId: root.projectId, supervisorId: root.supervisorId, title: root.title,
      dependsOn: root.mission ? root.dependsOn : [],
      command: `${root.command}\nREWORK NOTES: ${notes}`, checklist: crit.map((c) => c.text),
    });
  }

  #afterAcceptanceChange(root) {
    if (this.#rootAccepted(root.id)) this.#emit('task.accepted', { taskId: root.id, projectId: root.projectId, audit: true });
    this.#checkpoint();
    this.#pump();
  }

  #setCriterion(c, state, evidence) {
    if (state === 'rework' || state === 'under-review') for (const e of c.evidence) if (e.kind === 'supervisor-review' || e.kind === 'operator') e.superseded = true;
    c.state = state;
    c.updatedAt = this.now();
    c.evidence.push({ at: this.now(), ...evidence });
    if (c.evidence.length > 30) {
      // keep every verification/rework record; fold old claims/notices
      const keep = c.evidence.filter((e) => ['supervisor-review', 'supervisor-rework', 'operator', 'reopen'].includes(e.kind));
      const rest = c.evidence.filter((e) => !keep.includes(e)).slice(-10);
      c.evidence = [...keep, ...rest].sort((a, b) => a.at - b.at);
    }
  }

  #needsReview(agent, task, reason) {
    this.#set(task, 'needs-review', { reason, audit: true });
    if (agent) {
      agent.session = 'paused';
      agent.pausedReason = 'needs-review';
      this.#emit('session.paused', { agentId: agent.id, reason: 'needs-review' });
    }
    if (this.limits.stopOnNeedsReview) this.stop('needs-review');
  }

  #circuitBreaker(agent) {
    if (agent.consecutiveFailures >= this.limits.maxConsecutiveFailures) this.pause(agent.id, 'circuit-breaker');
  }

  // Derive one wake-up from persisted deadlines, not the previous timeout. A
  // timer may fire before the wall-clock deadline; pump will re-arm it.
  // Start/resume also reconstruct this wake-up after a stop or restoration.
  #scheduleRetry() {
    if (this.state.run !== 'running' || this.inflight.size >= this.limits.maxConcurrent) return;
    const now = this.now();
    let earliest = Infinity;
    for (const t of Object.values(this.state.tasks)) {
      const a = this.state.agents[t.agentId];
      if (t.kind === 'group' || !this.#autonomous(a) || this.inflight.has(t.agentId) ||
          !Number.isFinite(t.notBefore) || t.notBefore <= now || !this.#runnable(t, Infinity)) continue;
      earliest = Math.min(earliest, t.notBefore);
    }
    if (earliest !== Infinity) {
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        this.#pump();
      }, Math.max(1, Math.min(2_147_483_647, Math.ceil(earliest - now))));
    }
  }

  #hasNeedsReview(agentId) {
    return Object.values(this.state.tasks).some((t) => t.agentId === agentId && t.status === 'needs-review');
  }

  #set(task, status, info = {}) {
    const { audit, ...rest } = info;
    task.status = status;
    // finished steps keep a fingerprint of their instruction, not the full text (bounded state)
    if (TERMINAL.has(status) && task.prepared && task.kind !== 'context') { rest.preparedHash ??= textHash(task.prepared); task.prepared = null; }
    task.history.push({ at: this.now(), status, ...rest });
    if (task.history.length > 20) task.history.splice(0, task.history.length - 20);
    this.#emit(`task.${status}`, { taskId: task.id, agentId: task.agentId, projectId: task.projectId, rootId: task.rootId, ...rest, ...(audit ? { audit } : {}) });
  }

  /**
   * Bounded state: once there are many units, the finished steps (reviews, rework rounds, requests)
   * of ACCEPTED or CANCELLED tasks are folded into their root — the root keeps its criteria,
   * evidence, refs, tests and send records; the step history goes to the history store via events.
   * Active tasks are never compacted.
   */
  compact() {
    const units = Object.values(this.state.tasks);
    if (units.length <= this.limits.compactAfterUnits) return 0;
    let removed = 0;
    for (const r of units) {
      if (r.id !== r.rootId || r.kind !== 'work') continue;
      const closed = r.cancelled || this.#rootAccepted(r.id);
      if (!closed) continue;
      const steps = units.filter((u) => u.rootId === r.id && u.id !== r.id);
      // An unresolved outcome is not safe to compact away: it may still hold a resource.
      if (!steps.length || steps.some((u) => !TERMINAL.has(u.status) || u.status === 'needs-review')) continue;
      r.compacted = (r.compacted || 0) + steps.length;
      for (const u of steps) { delete this.state.tasks[u.id]; removed += 1; }
    }
    for (const u of units) if (u.kind === 'comm' && TERMINAL.has(u.status) && this.state.tasks[u.id]) { delete this.state.tasks[u.id]; removed += 1; }
    for (const u of units) if (u.kind === 'context' && TERMINAL.has(u.status) && this.state.tasks[u.id] && Object.values(this.state.tasks).some((x) => x.agentId === u.agentId && x.kind === 'context' && x.seq > u.seq)) { delete this.state.tasks[u.id]; removed += 1; }
    const closedConflicts = Object.values(this.state.conflicts).filter((c) => c.state !== 'open').sort((a, b) => (a.resolvedAt || 0) - (b.resolvedAt || 0));
    for (const c of closedConflicts.slice(0, Math.max(0, closedConflicts.length - 100))) delete this.state.conflicts[c.id];
    if (removed) {
      this.state.order = this.state.order.filter((id) => this.state.tasks[id]);
      this.#emit('state.compacted', { units: removed });
    }
    return removed;
  }

  #checkpoint({required=false}={}) {
    if (Object.keys(this.state.tasks).length > this.limits.compactAfterUnits) this.compact();
    if (!this.store) return Promise.resolve();
    const snap = JSON.parse(JSON.stringify(this.state));
    const attempt=this.saving.then(() => this.store.save(snap)).then(() => {
      this.checkpointFailed=false;
    },e=>{
      this.checkpointFailed=true;
      throw e;
    });
    this.saving=attempt.catch((e) => this.#emit('checkpoint.error', { error: String(e) }));
    // Keep the serialized save chain recoverable, but a pre-send caller must
    // receive the failure of its own checkpoint, not a swallowed error.
    return required?attempt:this.saving;
  }

  #maybeIdle() {
    if (!this.idleWaiters.length || this.inflight.size) return;
    if (this.state.run === 'running' && Object.values(this.state.tasks).some((t) => t.kind !== 'group' && this.#autonomous(this.state.agents[t.agentId]) && this.#runnable(t, Infinity))) return;
    const waiters = this.idleWaiters.splice(0);
    this.saving.then(() => waiters.forEach((w) => w(this.status())));
  }

  #emit(type, data) {
    try { this.onEvent({ type, at: this.now(), ...data }); } catch { /* observers must not break the run */ }
  }
}

// ======================= helpers =======================
// Canonicalize harmless formatting and ordering differences. Keep evidence values exact
// (including case-sensitive paths); do not infer semantic equivalence of different reports.
function supervisionFingerprint(report, criteria, reviewed) {
  const normalize = value => String(value || '').trim().replace(/\s+/g, ' ');
  const refs = Object.keys(emptyRefs()).map(key => [key, [...new Set(report.refs?.[key] || [])].sort()]);
  const tests = (report.tests || []).map(t => JSON.stringify([normalize(t.name).toLowerCase(), t.result, normalize(t.note)])).sort();
  const observed = report.commitEvidence;
  const independent = observed ? [observed.repo, observed.sha, observed.status,
    observed.ci?.status || null, (observed.ci?.runs || []).map(r => JSON.stringify([r.id,r.status,r.conclusion])).sort()] : null;
  // The canonical report is bounded by the existing packet limits. Retain one exact
  // comparison string per root, avoiding hash collisions and duplicate history.
  return JSON.stringify([2, normalize(report.summary), normalize(report.remaining), normalize(report.proposedNext),
    criteria.filter(c=>c.state==='verified').map(c=>c.id).sort(), reviewed.map(c=>c.id).sort(), refs, tests, independent]);
}

function emptyState() {
  return { schema: SCHEMA, run: 'idle', stopReason: null, startedAt: null, dispatches: 0, seq: 0, projects: {}, agents: {}, tasks: {}, order: [], contexts: {}, comms: [], conflicts: {}, supervisorId: null };
}

function newProject(id, name, mock, at) {
  return { id, name, mock, paused: false, createdAt: at, decisions: [], contracts: {} };
}

function rootFields({ requirements = null, mission = null, writes = [], needsContracts = [], parentTaskId = null }) {
  const contract = normalizeMission(mission);
  return { ...(contract ? { mission: contract } : {}), requirements: requirements ? String(requirements).slice(0, 8000) : '', writes: [...writes], needsContracts: [...needsContracts], parentTaskId, blockers: [], refs: emptyRefs(), tests: [], commands: [] };
}

// The full report/decision is stored on its source unit. Criterion records point to it.
function evidencePreview(value) {
  const s=String(value || '');
  return s.length<=1000 ? s : s.slice(0,950)+' [Full evidence on referenced unit]';
}

function mergeRefs(into, refs) {
  for (const k of Object.keys(emptyRefs())) for (const v of refs[k] || []) if (!into[k].includes(v)) into[k].push(String(v).slice(0, 300));
}

function criteriaCounts(criteria = []) {
  const c = { items: criteria.length, verified: 0, claimed: 0, underReview: 0, rework: 0, open: 0 };
  for (const x of criteria) {
    if (x.state === 'verified') c.verified += 1;
    else if (x.state === 'claimed') c.claimed += 1;
    else if (x.state === 'under-review') c.underReview += 1;
    else if (x.state === 'rework') c.rework += 1;
    else c.open += 1;
  }
  return c;
}

/** Schema 1 (v0.1.0) → schema 2. Never mutates the input. */
export function migrate(raw, now = Date.now()) {
  const s = JSON.parse(JSON.stringify(raw));
  if (s.schema === SCHEMA) return s;
  s.schema = SCHEMA;
  s.comms ||= [];
  s.conflicts ||= {};
  for (const p of Object.values(s.projects || {})) { p.decisions ||= []; p.contracts ||= {}; p.createdAt ||= now; }
  for (const a of Object.values(s.agents || {})) {
    a.conversation ||= { key: a.id, url: null, since: now };
    a.conversations ||= [];
    a.availability ||= { ok: true, reason: null };
  }
  for (const c of Object.values(s.contexts || {})) c.checkpoints ||= [];
  const tasks = s.tasks || {};
  for (const t of Object.values(tasks)) {
    t.prepared ??= null;
    if (t.kind === 'work' && t.id === t.rootId && !t.criteria) {
      Object.assign(t, rootFields({}));
      // v1 counted a root as accepted when its latest work was completed and approved
      let latest = t;
      for (const u of Object.values(tasks)) if (u.kind === 'work' && u.rootId === t.id && u.round > latest.round) latest = u;
      const accepted = latest.status === 'completed' && (!latest.supervisorId || latest.approved === true);
      t.criteria = t.checklist.map((i, n) => ({ id: `${t.id}:c${n + 1}`, text: i.text, state: accepted && latest.supervisorId ? 'verified' : latest.checklist.find((x) => x.text === i.text)?.done ? 'claimed' : 'open', evidence: accepted && latest.supervisorId ? [{ at: now, kind: 'supervisor-review', by: latest.supervisorId, source: 'migrated-v1', note: 'approved in v0.1.0' }] : [], updatedAt: now }));
    }
  }
  return s;
}

export function isTerminal(status) { return TERMINAL.has(status); }

/** Routes each agent to the transport of its adapter. Simulated only if every route is. */
export class RoutingTransport {
  constructor(routes) {
    this.routes = routes;
    this.simulated = Object.values(routes).every((r) => r && r.simulated === true);
  }
  #route(meta) {
    const r = this.routes[meta?.adapterId];
    if (!r) throw new Error(`no transport for adapter ${meta?.adapterId}`);
    return r;
  }
  dispatch(agentId, task, meta) { return this.#route(meta).dispatch(agentId, task, meta); }
  awaitResponse(agentId, task, meta) { return this.#route(meta).awaitResponse(agentId, task, meta); }
  async createReplacement(agentId, meta) {
    const r = this.#route(meta);
    return typeof r.createReplacement === 'function' ? r.createReplacement(agentId, meta) : null;
  }
}

/** Minimal checkpoint stores. */
export class MemoryStore {
  constructor() { this.data = null; this.saves = 0; }
  async save(s) { this.data = JSON.parse(JSON.stringify(s)); this.saves += 1; }
  async load() { return this.data ? JSON.parse(JSON.stringify(this.data)) : null; }
}

/**
 * chrome.storage.local checkpoint store. v0.2 writes `orchestrator.v2` and only READS the v0.1
 * key `orchestratorCheckpoint` (migration) — the old key is never modified, so rolling back to
 * v0.1.0 finds its own data intact.
 */
export class ChromeStorageStore {
  constructor(key = 'orchestrator.v2', legacyKey = 'orchestratorCheckpoint') { this.key = key; this.legacyKey = legacyKey; }
  async save(s) { await chrome.storage.local.set({ [this.key]: s }); }
  async load() {
    const r = await chrome.storage.local.get([this.key, this.legacyKey]);
    return r[this.key] || r[this.legacyKey] || null;
  }
}
