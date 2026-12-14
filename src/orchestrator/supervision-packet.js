// Versioned operator-pasted result/decision protocol. No browser or transport access.
import { validateMissionPlan, usesPlanPacket } from './mission-plan.js';
import { MISSION_PACKET_MAX, REPORT_LIMITS as L } from '../lib/mission-limits.js';
export const PACKET_MAX = MISSION_PACKET_MAX;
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
function text(value, max, required = false, field = 'text') {
  requireThat(typeof value === 'string', 'packet-invalid-text');
  const s = value.trim();
  requireThat(s.length <= max && (!required || s.length > 0), `packet-invalid-text-length:${field}:${s.length}:${max}`);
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

// Auto Pilot may repair trailing delimiters only. Never extract embedded JSON, add
// missing fields, change values, guess identity, or repair a truncated response.
export function repairPacketSyntax(raw) {
  if(typeof raw!=='string' || raw.length>PACKET_MAX) return null;
  const trimmed=raw.trim();
  const fenced=/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  const source=fenced ? fenced[1] : trimmed;
  try { JSON.parse(source); return null; } catch {}
  let quoted=false, escaped=false, previous='', changed=false;
  const parts=[];
  for(let i=0;i<source.length;i++){
    const ch=source[i];
    if(quoted){
      parts.push(ch);
      if(escaped) escaped=false;
      else if(ch==='\\') escaped=true;
      else if(ch==='"'){quoted=false;previous='"';}
      continue;
    }
    if(ch==='"'){quoted=true;parts.push(ch);continue;}
    if(ch===',' && previous && !'{[, :'.includes(previous)){
      let j=i+1; while(j<source.length && /\s/.test(source[j]))j++;
      if(source[j]==='}' || source[j]===']'){changed=true;continue;}
    }
    parts.push(ch);if(!/\s/.test(ch))previous=ch;
  }
  if(!changed || quoted) return null;
  const corrected=parts.join('');
  try { return plain(JSON.parse(corrected)) ? corrected : null; } catch { return null; }
}

// Routing hint only; callers must validate the full packet against the exact pending unit.
export function supervisionPacketUnitId(raw) {
  return text(decodePacket(raw).unitId, 250, true, 'unitId');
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
    const refs = Object.fromEntries(Object.entries(r.refs).map(([key, values]) => [key, list(values, L.refs).map((v, i) => text(v, L.refLength, true, `result.refs.${key}[${i}]`))]));
    const tests = list(r.tests, L.tests).map((t, i) => {
      exactKeys(t, ['name','result','note']);
      requireThat(['PASS','FAIL'].includes(t.result), 'packet-invalid-test-result');
      return { name: text(t.name,L.testName,true,`result.tests[${i}].name`), result: t.result, note: text(t.note,L.testNote,false,`result.tests[${i}].note`) };
    });
    requireThat(new Set(tests.map(t=>t.name.toLowerCase())).size===tests.length,'packet-duplicate-test');
    return { ...identity, result: { summary: text(r.summary,L.summary,true,'result.summary'), claimed: criteria(r.claimed), refs, tests, remaining: text(r.remaining,L.remaining,false,'result.remaining'), proposedNext: text(r.proposedNext,L.proposedNext,false,'result.proposedNext') } };
  }
  const hasAction = plain(r) && Object.prototype.hasOwnProperty.call(r,'action');
  exactKeys(r, ['verdict','notes','reworkCriteria','evidence', ...(hasAction ? ['action'] : [])]);
  requireThat(['approved','rework'].includes(r.verdict), 'packet-invalid-verdict');
  const action = hasAction ? validateSupervisorAction(r.action, r.verdict) : null;
  requireThat(!hasAction || action !== null, 'packet-invalid-action');
  const affected = criteria(r.reworkCriteria);
  requireThat(r.verdict !== 'approved' || affected.length === 0, 'packet-conflicting-verdict');
  return { ...identity, result: { verdict: r.verdict, ...(action ? { action } : {}), notes: text(r.notes,L.notes,true,'result.notes'), reworkCriteria: affected, evidence: text(r.evidence,L.evidence,true,'result.evidence') } };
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
  if(usesPlanPacket(unit,root))return ['Return one JSON object for manual import into DRVO. Preserve exact identity fields; no surrounding prose. Plan only the owner scope.',JSON.stringify({...identity,result:{subtasks:[{key:'step1',title:'Concrete step',criteria:['Measurable acceptance criterion'],after:[],writes:[],needsContracts:[]}]}}),'JSON <=100000 chars; 1–12 steps, unique keys <=40, title <=120, 1–30 criteria <=200 each, after <=12 keys, writes/needsContracts <=12 items <=100 each. Acyclic dependencies. Do not claim execution.'].join('\n');
  const result = unit.kind === 'work'
    ? { summary:'what actually happened', claimed:[], refs:{repos:[],files:[],branches:[],commits:[],prs:[]}, tests:[], remaining:'remaining work', proposedNext:'proposed next step' }
    : { action:'CONTINUE | REDIRECT | REWORK | VERIFY | PRIORITIZE | STOP_LOOP | ESCALATE | COMPLETE', verdict:'approved or rework', notes:'review against owner scope; correction if needed', reworkCriteria:[], evidence:'specific evidence checked, or explicitly state what is unverified' };
  const ids = eligibleCriteria(unit,root).map(c=>c.id).join(', ');
  return ['Return ONE JSON object for DRVO; exact identity, no fences or invented evidence. Keep JSON <=100000 characters total. Use concise reporting when sufficient; preserve actual evidence.',
    JSON.stringify({...identity,result}), 'Allowed criterion IDs: ' + (ids || '(none)'),
    unit.kind === 'work' ? 'Limits (characters): summary 20000 (required), remaining/proposedNext 10000 each; refs 100 per list, 250 per item; tests 100, name 120 required/unique, note 5000. claimed: only completed criterion IDs. tests: {name,result: PASS or FAIL,note}. Report partial work honestly.' : 'Limits: notes 20000, evidence 30000 (both required). Choose exactly one action. CONTINUE/COMPLETE use approved; all other actions use rework. COMPLETE requires all criteria verified. REDIRECT/REWORK/VERIFY/PRIORITIZE request targeted next work; STOP_LOOP/ESCALATE hold for the owner. Use independently accessible tools, when available, to check the exact commit, CI run, deployment or test result rather than repeating worker claims. State the actual source checked and what remains unverified. A reported failing test must be rerun with the same name and PASS before approval. Never claim evidence you did not check. reworkCriteria contains only affected IDs.'
  ].join('\n');
}
