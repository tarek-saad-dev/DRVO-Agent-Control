// Workspace presentation groups are independent of task/SQL project assignment.
export function normalizeWorkspaceGroup(value) {
  if (typeof value !== 'string') throw new Error('Project group must be text.');
  const label = value.trim().replace(/\s+/gu, ' ') || 'Default';
  if (label.length > 60 || /[\u0000-\u001f\u007f]/u.test(label)) throw new Error('Use a project group name of at most 60 characters.');
  return label;
}

const labelOf = a => normalizeWorkspaceGroup(a.workspaceProject ?? a.project ?? '');
const keyOf = name => normalizeWorkspaceGroup(name).toLowerCase();

export function workspaceGroupOptions(agents, projects = []) {
  const names = new Map([['default', 'Default']]);
  for (const name of [...projects, ...agents.map(a => a.project), ...agents.map(a => a.workspaceProject)]) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 60) continue;
    const label = normalizeWorkspaceGroup(name);
    if (!names.has(keyOf(label))) names.set(keyOf(label), label);
  }
  return [...names.values()].sort((a, b) => a.localeCompare(b));
}

export function workspaceAgentGroups(agents, projects = []) {
  const canonical = new Map(workspaceGroupOptions(agents, projects).map(name => [keyOf(name), name]));
  const groups = new Map();
  for (const agent of agents) {
    const key = keyOf(labelOf(agent));
    if (!groups.has(key)) groups.set(key, { key, name: canonical.get(key) || labelOf(agent), agents: [] });
    groups.get(key).agents.push(agent);
  }
  return [...groups.values()].sort((a,b) => a.key === 'default' ? 1 : b.key === 'default' ? -1 : a.name.localeCompare(b.name))
    .map(group => ({ ...group, agents: group.agents.sort((a,b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)) }));
}
export const workspaceGroupLabel = labelOf;
