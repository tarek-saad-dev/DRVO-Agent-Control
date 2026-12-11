// Agent Registry — persistent agent identities, independent of tab IDs.
import { classifyUrl, sameConversation } from './policy.js';
import { get, set, serialize, getProfileInstanceId } from './store.js';
import { normalizeWorkspaceGroup } from './workspace-groups.js';

/*
Agent shape:
{
  id, name, project,
  profileInstanceId,          // which Chrome profile installation owns the binding
  targetId,                   // 'chatgpt' | 'mock'
  conversationUrl,            // canonical origin+path
  conversationId,
  tabId,                      // current Chrome tab id (may change after restart)
  connection,                 // 'connected' | 'tab-closed' | 'url-changed' | 'ambiguous' | 'unknown'
  review,                     // null | { reason, at }  (blocks sending until acknowledged)
  lastAction,                 // { type, at, detail }
  lastLiveSubmitAt, createdAt,
  previousConversations       // Phase 02: [{ conversationUrl, conversationId, until, reason }] — identity is kept
}
*/

export async function getAgents() {
  return get('agents', []);
}

export async function getAgent(id) {
  return (await getAgents()).find((a) => a.id === id) || null;
}

export const ENVIRONMENTS = ['Test', 'Production'];

/** Register an agent for a conversation URL. tabId may be null (resolved later by URL). */
export async function addAgent({ name, project, environment, url, tabId = null, source = 'ui' }) {
  const c = classifyUrl(url || '');
  if (!c.ok) throw new Error(c.reason);
  const profileInstanceId = await getProfileInstanceId();
  return serialize(async () => {
    const agents = await getAgents();
    if (agents.some((a) => sameConversation(a.conversationUrl, c))) throw new Error('conversation-already-registered');
    const agent = {
      id: crypto.randomUUID(),
      name: String(name || '').trim().slice(0, 60) || `Agent ${agents.length + 1}`,
      project: String(project || '').trim().slice(0, 60) || 'Default',
      environment: ENVIRONMENTS.includes(environment) ? environment : 'Test',
      source,
      profileInstanceId,
      targetId: c.targetId,
      conversationUrl: c.canonicalUrl,
      conversationId: c.conversationId,
      tabId,
      connection: tabId == null ? 'unknown' : 'connected',
      review: null,
      lastAction: { type: 'registered', at: Date.now() },
      lastLiveSubmitAt: null,
      createdAt: Date.now(),
    };
    agents.push(agent);
    await set('agents', agents);
    return agent;
  });
}

export function removeAgent(id) {
  return serialize(async () => {
    const agents = await getAgents();
    await set('agents', agents.filter((a) => a.id !== id));
  });
}

export function updateAgent(id, patch) {
  return serialize(async () => {
    const agents = await getAgents();
    const a = agents.find((x) => x.id === id);
    if (!a) return null;
    Object.assign(a, typeof patch === 'function' ? patch(a) : patch);
    await set('agents', agents);
    return a;
  });
}

/**
 * Phase 02: bind an existing agent identity to a replacement conversation. The agent keeps its id,
 * name, project, tasks and history; the previous conversation is remembered.
 */
export async function replaceConversation(id, { url, tabId = null, reason = 'replacement' }) {
  const c = classifyUrl(url || '');
  if (!c.ok) throw new Error(c.reason);
  return serialize(async () => {
    const agents = await getAgents();
    const a = agents.find((x) => x.id === id);
    if (!a) throw new Error('agent-not-found');
    if (c.targetId !== a.targetId) throw new Error('target-mismatch');
    if (agents.some((x) => sameConversation(x.conversationUrl, c))) throw new Error('conversation-already-registered');
    a.previousConversations = [...(a.previousConversations || []), { conversationUrl: a.conversationUrl, conversationId: a.conversationId, until: Date.now(), reason }].slice(-20);
    Object.assign(a, { conversationUrl: c.canonicalUrl, conversationId: c.conversationId, tabId, connection: tabId == null ? 'unknown' : 'connected', review: null, lastAction: { type: 'conversation-replaced', at: Date.now() } });
    await set('agents', agents);
    return a;
  });
}

/** Edit only the card's display group; never move tasks, change a binding or change the SQL project. */
export function setAgentWorkspaceGroup(id, group) {
  const label = normalizeWorkspaceGroup(group);
  return serialize(async () => {
    const agents = await getAgents();
    const a = agents.find(x => x.id === id);
    if (!a) throw new Error('agent-not-found');
    if (a.workspaceProject === label) return a;
    a.workspaceProject = label;
    await set('agents', agents);
    return a;
  });
}
