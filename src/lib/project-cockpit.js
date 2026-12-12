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
    group.chats.push({ ...a, assigned: !!managed && managed.session !== 'retired', role: managed?.role });
    if (managed && managed.session !== 'retired') group.projectIds.add(managed.projectId);
  }
  return [...groups.values()].map(g => ({ ...g, projectIds: [...g.projectIds], chats: g.chats.sort((a,b)=>a.name.localeCompare(b.name)) }));
}

export function validateNewTeam(group, supervisorId, workerIds) {
  const supervisor = group?.chats.find(a=>a.id===supervisorId && !a.assigned);
  if (!group || group.projectIds.length || !supervisor || !workerIds.length || new Set(workerIds).size!==workerIds.length) throw Error('Choose an unassigned supervisor and at least one distinct worker in a new project.');
  const workers = workerIds.map(id=>group.chats.find(a=>a.id===id && !a.assigned));
  if (workers.some(a=>!a || chatProjectRelation(a.conversationUrl,supervisor.conversationUrl)!=='matching-path')) throw Error('Every worker must be a different chat in the same ChatGPT Project.');
  if (workers.some((a,i)=>workers.slice(0,i).some(b=>chatProjectRelation(a.conversationUrl,b.conversationUrl)==='same-chat'))) throw Error('Duplicate worker conversation.');
  return { supervisor, workers };
}

export function boardLane(status, units = []) {
  if (status==='accepted') return 'done';
  if (['cancelled','blocked','needs-review','rework-limit'].includes(status) || units.some(t=>t.status==='needs-review')) return 'attention';
  if (status==='awaiting-approval' || units.some(t=>t.kind==='review' && ['queued','awaiting-operator','awaiting-response','running','awaiting-approval'].includes(t.status))) return 'review';
  if (status==='in-progress' || status==='planning') return 'working';
  return 'ready';
}
