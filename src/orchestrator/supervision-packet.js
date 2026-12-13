// Versioned operator-pasted result/decision protocol. No browser or transport access.
import { validateMissionPlan, usesPlanPacket } from './mission-plan.js';
export const PACKET_MAX = 12000;
export const SUPERVISOR_ACTIONS = Object.freeze(['CONTINUE','REDIRECT','REWORK','VERIFY','PRIORITIZE','STOP_LOOP','ESCALATE','COMPLETE']);
export const HOLD_ACTIONS = Object.freeze(['STOP_LOOP','ESCALATE']);
export function validateSupervisorAction(action, verdict) {
  if (action == null) return null;
  requireThat(SUPERVISOR_ACTIONS.includes(action), 'packet-invalid-action');
  const expected = ['CONTINUE','COMPLETE'].includes(action) ? 'approved' : 'rework';
  requireThat(verdict === expected, 'packet-action-verdict-mismatch');
  return action;
}
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const requireThat = (ok, code) => { if (!ok) throw new Error(code); };
function text(value, max, required = false) {
  requireThat(typeof value === 'string', 'packet-invalid-text');
  const s = value.trim();
  requireThat(s.length <= max && (!required || s.length > 0), 'packet-invalid-text-length');
  return s;
}
function list(value, max) {
  requireThat(Array.isArray(value) && value.length <= max, 'packet-invalid-list');
  return value;
}
function exactKeys(obj, keys) {
  requireThat(plain(obj) && Object.keys(obj).every(k => keys.includes(k)) && keys.every(k => Object.prototype.hasOwnProperty.call(obj,k)), 'packet-invalid-fields');
}
export function packetIdentity(unit, root) {
  return { protocol: 'drvo-supervision/1', kind: unit.kind === 'plan' ? 'supervisor-plan' : unit.kind === 'work' ? 'worker-result' : 'supervisor-decision',
    projectId: unit.projectId, rootId: root.id, unitId: unit.id, agentId: unit.agentId, round: unit.round, missionVersion: root.mission.version };
}
export function eligibleCriteria(unit, root) {
  return root.criteria.filter(c => unit.kind === 'work' ? unit.checklist.some(i => i.text === c.text) : (unit.reviewCriteria || []).includes(c.id));
}
// Decode only operator-provided input. No browser, clipboard or network access.
function decodePacket(raw) {
  requireThat(typeof raw === 'string' && raw.length <= PACKET_MAX, 'packet-invalid-size');
  // Accept a single whole-response JSON code fence, never extract JSON from surrounding prose.
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  let packet;
  try { packet = JSON.parse(fenced ? fenced[1] : trimmed); } catch { throw new Error('packet-invalid-json'); }
  requireThat(plain(packet), 'packet-invalid-fields');
  return packet;
}

// Routing hint only; callers must validate the full packet against the exact pending unit.
export function supervisionPacketUnitId(raw) {
  return text(decodePacket(raw).unitId, 250, true);
}
export function parseSupervisionPacket(raw, unit, root) {
  requireThat(root?.mission && (['work','review'].includes(unit.kind)||usesPlanPacket(unit,root)), 'packet-not-supervised');
  const packet=decodePacket(raw);
  const identity = packetIdentity(unit, root);
  exactKeys(packet, [...Object.keys(identity), 'result']);
  for (const [key, value] of Object.entries(identity)) requireThat(packet[key] === value, 'packet-identity-mismatch');
  if(usesPlanPacket(unit,root)){
    exactKeys(packet.result,['subtasks']);
    const steps=list(packet.result.subtasks,12);
    for(const step of steps)exactKeys(step,['key','title','criteria','after','writes','needsContracts']);
    return {...identity,result:{subtasks:validateMissionPlan(steps)}};
  }
  const allowed = new Set(eligibleCriteria(unit,root).map(c => c.id));
  const criteria = (values) => {
    const ids = list(values, 30);
    requireThat(ids.every(id => typeof id === 'string' && allowed.has(id)) && new Set(ids).size === ids.length, 'packet-invalid-criteria');
    return [...ids];
  };
  const r = packet.result;
  if (unit.kind === 'work') {
    exactKeys(r, ['summary','claimed','refs','tests','remaining','proposedNext']);
    exactKeys(r.refs, ['repos','files','branches','commits','prs']);
    const refs = Object.fromEntries(Object.entries(r.refs).map(([key, values]) => [key, list(values, 8).map(v => text(v, 250, true))]));
    const tests = list(r.tests, 10).map(t => {
      exactKeys(t, ['name','result','note']);
      requireThat(['PASS','FAIL'].includes(t.result), 'packet-invalid-test-result');
      return { name: text(t.name,120,true), result: t.result, note: text(t.note,200) };
    });
    requireThat(new Set(tests.map(t=>t.name.toLowerCase())).size===tests.length,'packet-duplicate-test');
    return { ...identity, result: { summary: text(r.summary,600,true), claimed: criteria(r.claimed), refs, tests, remaining: text(r.remaining,300), proposedNext: text(r.proposedNext,300) } };
  }
  const hasAction = plain(r) && Object.prototype.hasOwnProperty.call(r,'action');
  exactKeys(r, ['verdict','notes','reworkCriteria','evidence', ...(hasAction ? ['action'] : [])]);
  requireThat(['approved','rework'].includes(r.verdict), 'packet-invalid-verdict');
  const action = hasAction ? validateSupervisorAction(r.action, r.verdict) : null;
  requireThat(!hasAction || action !== null, 'packet-invalid-action');
  const affected = criteria(r.reworkCriteria);
  requireThat(r.verdict !== 'approved' || affected.length === 0, 'packet-conflicting-verdict');
  return { ...identity, result: { verdict: r.verdict, ...(action ? { action } : {}), notes: text(r.notes,600,true), reworkCriteria: affected, evidence: text(r.evidence,500,true) } };
}

/** Assess worker-reported evidence only. This is not external source verification. */
export function assessWorkerEvidence(report, history=[]) {
  const tests=Array.isArray(report?.tests)?report.tests:[];
  const latest=new Map();
  for (const t of [...history,...tests]) if (typeof t.name==='string' && ['PASS','FAIL'].includes(t.result)) latest.set(t.name.trim().toLowerCase(),t);
  const failed=[...latest.values()].filter(t=>t.result==='FAIL').map(t=>t.name);
  const refs=Object.values(report?.refs || {}).reduce((n,v)=>n+(Array.isArray(v)?v.length:0),0);
  return {source:'worker-reported',status:failed.length?'reported-failure':tests.length||refs?'reported-only':'no-structured-evidence',
    failed, testCount:tests.length, referenceCount:refs, independentlyVerified:false};
}

export function packetPrompt(unit, root) {
  const identity = packetIdentity(unit,root);
  if(usesPlanPacket(unit,root))return ['Return one JSON object for manual import into DRVO. Preserve exact identity fields; no surrounding prose. Plan only the owner scope.',JSON.stringify({...identity,result:{subtasks:[{key:'step1',title:'Concrete step',criteria:['Measurable acceptance criterion'],after:[],writes:[],needsContracts:[]}]}}),'Use 1–12 steps with unique keys, valid acyclic dependencies and measurable criteria. Do not claim the plan was executed.'].join('\n');
  const result = unit.kind === 'work'
    ? { summary:'what actually happened', claimed:[], refs:{repos:[],files:[],branches:[],commits:[],prs:[]}, tests:[], remaining:'remaining work', proposedNext:'proposed next step' }
    : { action:'CONTINUE | REDIRECT | REWORK | VERIFY | PRIORITIZE | STOP_LOOP | ESCALATE | COMPLETE', verdict:'approved or rework', notes:'review against owner scope; correction if needed', reworkCriteria:[], evidence:'specific evidence checked, or explicitly state what is unverified' };
  const ids = eligibleCriteria(unit,root).map(c=>c.id).join(', ');
  return ['Return one JSON object for manual import into DRVO; preserve the exact identity fields. No markdown fences. Do not invent evidence.',
    JSON.stringify({...identity,result}), 'Allowed criterion IDs: ' + (ids || '(none)'),
    unit.kind === 'work' ? 'claimed contains only completed criterion IDs; tests contain {name,result: PASS or FAIL,note}. Report partial work honestly.' : 'Choose exactly one action. CONTINUE/COMPLETE use approved; all other actions use rework. COMPLETE requires all criteria verified. REDIRECT/REWORK/VERIFY/PRIORITIZE request targeted next work; STOP_LOOP/ESCALATE hold for the owner. Use independently accessible tools, when available, to check the exact commit, CI run, deployment or test result rather than repeating worker claims. State the actual source checked and what remains unverified. A reported failing test must be rerun with the same name and PASS before approval. Never claim evidence you did not check. reworkCriteria contains only affected IDs.'
  ].join('\n');
}

// Only the scheduler's next prepared step within the imported workflow is eligible.
export function nextRelayStep(snapshot, rootId, supervisorId) {
  const root = snapshot.tasks[rootId];
  if (!root?.mission || root.supervisorId !== supervisorId || root.cancelled || root.missionPaused) return null;
  const parent = snapshot.tasks[root.parentTaskId];
  const scope = parent?.kind === 'group' ? parent : root;
  if (scope.cancelled || scope.missionPaused || scope.supervisorId !== supervisorId) return null;
  const action = snapshot.nextActions[scope.id];
  const step = snapshot.tasks[action?.unitId];
  if (action?.resumeMission || step?.status !== 'awaiting-operator' || !step.prepared) return null;
  const mission = snapshot.tasks[step.rootId];
  if (!mission?.mission || mission.supervisorId !== supervisorId || mission.projectId !== root.projectId) return null;
  if (mission.id !== scope.id && !scope.children?.includes(mission.id)) return null;
  if (mission.cancelled || mission.missionPaused || step.projectId !== root.projectId) return null;
  if (!['work', 'review'].includes(step.kind) || (step.requiresApproval && !step.approvedToRun)) return null;
  return step.agentId === (step.kind === 'work' ? mission.agentId : supervisorId) ? step : null;
}

export function completedInboxTurn(previous, current, agent, snapshot) {
  if (!previous?.generating || previous.status !== 'NOT_READY' || current?.status !== 'READY') return null;
  if (!agent || agent.review || agent.connection !== 'connected' || agent.targetId !== 'chatgpt') return null;
  if (current.tabId !== agent.tabId || current.conversationId !== agent.conversationId ||
      previous.tabId !== current.tabId || previous.conversationId !== current.conversationId ||
      previous.generation !== current.generation) return null;
  if (!snapshot || ['paused', 'stopped'].includes(snapshot.run)) return null;
  const pending = Object.values(snapshot.tasks).filter(unit =>
    unit.agentId === agent.id && unit.status === 'awaiting-response');
  if (pending.length !== 1) return null;
  const unit = pending[0];
  const root = snapshot.tasks[unit.rootId];
  if (!root?.mission || root.cancelled || root.missionPaused || root.projectId !== unit.projectId ||
      snapshot.projects?.[root.projectId]?.paused) return null;
  if (!['work', 'review'].includes(unit.kind) && !usesPlanPacket(unit, root)) return null;
  if (unit.agentId !== (unit.kind === 'work' ? root.agentId : root.supervisorId)) return null;
  return { supervisorId: root.supervisorId, unitId: unit.id };
}
