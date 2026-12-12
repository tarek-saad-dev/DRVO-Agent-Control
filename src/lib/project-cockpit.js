// Derived UI only. Group by exact visible ChatGPT Project identity, never by a display label.
import { visibleChatProject, chatProjectRelation } from './chat-project.js';
import { workspaceGroupLabel } from './workspace-groups.js';

export function discoverProjectTeams(registry, snapshot) {
  const groups = new Map();
  for (const a of registry) {
    const key = visibleChatProject(a.conversationUrl);
    if (!key || a.targetId !== 'chatgpt') continue;
    if (!groups.has(key)) groups.set(key, { key, name: workspaceGroupLabel(a), chats: [], projectIds: new Set() });
    const group = groups.get(key);
    const managed = snapshot?.agents?.[a.id];
    group.chats.push({ ...a, assigned: !!managed && managed.session !== 'retired', role: managed?.role, managedProjectId: managed?.projectId, defaultSupervisorId: managed?.defaultSupervisorId });
    if (managed && managed.session !== 'retired') group.projectIds.add(managed.projectId);
  }
  return [...groups.values()].map(g => ({ ...g, projectIds: [...g.projectIds], chats: g.chats.sort((a,b)=>a.name.localeCompare(b.name)) }));
}

export function teamSetupOptions(group) {
  if (!group || group.projectIds.length > 1) return { supervisors: [], workers: [], projectId: null };
  const projectId = group.projectIds[0] || null;
  const eligible = a => !a.assigned || a.managedProjectId === projectId;
  return { projectId,
    supervisors: group.chats.filter(a => eligible(a) && (!a.assigned || a.role === 'supervisor')),
    workers: group.chats.filter(a => eligible(a) && (!a.assigned || a.role === 'executor')) };
}

export function validateTeamSetup(group, supervisorId, workerIds) {
  const {projectId, supervisors, workers: choices} = teamSetupOptions(group);
  const supervisor = supervisors.find(a => a.id === supervisorId);
  if (!supervisor || !workerIds.length || new Set(workerIds).size !== workerIds.length) throw Error('Choose a supervisor and at least one distinct worker.');
  const workers = workerIds.map(id => choices.find(a => a.id === id));
  if (workers.some(a => !a || chatProjectRelation(a.conversationUrl, supervisor.conversationUrl) !== 'matching-path')) throw Error('Every worker must be a different chat in the same ChatGPT Project.');
  if (workers.some(a => a.assigned && a.defaultSupervisorId && a.defaultSupervisorId !== supervisor.id)) throw Error('A worker already has another supervisor. Change that link explicitly.');
  if (workers.some((a,i) => workers.slice(0,i).some(b => chatProjectRelation(a.conversationUrl,b.conversationUrl) === 'same-chat'))) throw Error('Duplicate worker conversation.');
  return { projectId, supervisor, workers };
}

export function validateNewTeam(group, supervisorId, workerIds) {
  if (group?.projectIds.length) throw Error('Project already assigned.');
  return validateTeamSetup(group, supervisorId, workerIds);
}

export function boardLane(status, units = []) {
  if (status==='accepted') return 'done';
  if (['cancelled','blocked','needs-review','rework-limit','paused'].includes(status) || units.some(t=>t.status==='needs-review')) return 'attention';
  if (status==='awaiting-approval' || units.some(t=>t.kind==='review' && ['queued','awaiting-operator','awaiting-response','running','dispatching','sending','awaiting-approval'].includes(t.status))) return 'review';
  if (status==='in-progress' || status==='planning') return 'working';
  return 'ready';
}

/** Derived, project-scoped team map. Unknown/retired/foreign supervisor links remain unassigned. */
export function projectTeamMap(agents, projectId) {
  const team=Object.values(agents||{}).filter(a=>a.projectId===projectId&&a.session!=='retired');
  const supervisors=team.filter(a=>a.role==='supervisor').map(supervisor=>({supervisor,workers:[]}));
  const byId=new Map(supervisors.map(g=>[g.supervisor.id,g]));
  const unassigned=[];
  for(const worker of team.filter(a=>a.role==='executor')){
    const group=byId.get(worker.defaultSupervisorId);
    if(group)group.workers.push(worker);else unassigned.push(worker);
  }
  return {supervisors,unassigned};
}

/** Index each unit under its root and any top-level task group, once per render. */
export function indexBoardUnits(tasks) {
  const units=new Map();
  function add(id,t){if(!units.has(id))units.set(id,[]);units.get(id).push(t);}
  for(const t of Object.values(tasks||{})){
    add(t.rootId,t);
    const parent=tasks[t.rootId]?.parentTaskId;
    if(parent&&parent!==t.rootId&&tasks[parent]?.projectId===t.projectId)add(parent,t);
  }
  return units;
}
