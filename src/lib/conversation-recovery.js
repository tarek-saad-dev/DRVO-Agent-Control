// Operator-initiated navigation only. No sends, retries, new conversations or background polling.
import { classifyUrl, sameConversation } from './policy.js';
const matches = (tab, target) => !!tab &&
  sameConversation(tab.pendingUrl || tab.url || '', target);
export function createConversationRecovery(adapter) {
  const pending = new Map();
  return async function recover(agent, onBinding, {activate=true,stillActive=()=>true}={}) {
    const target = classifyUrl(agent.conversationUrl);
    if (!target.ok || target.targetId !== agent.targetId || target.conversationId !== agent.conversationId) throw Error('invalid-url');
    const key = target.targetId + ':' + target.conversationId;
    if (pending.has(key)) return pending.get(key);
    const job = (async () => {
      if (!(await adapter.hasPermission(target.canonicalUrl))) throw Error('permission-denied');
      const bound = await adapter.getTab(agent.tabId);
      let tab = matches(bound, target) ? bound : null;
      if (!tab) {
        const found = (await adapter.findTabsByCanonicalUrl(target.canonicalUrl)).filter(t => matches(t, target));
        if (found.length > 1) throw Error('tab-ambiguous');
        tab = found[0] || null;
      }
      const opened = !tab;
      if(!stillActive())throw Error('relay-stopped');
      if (!tab) tab = await adapter.openConversation(target.canonicalUrl,{activate});
      if (!Number.isInteger(tab?.id)) throw Error('tab-closed');
      // Activating an existing discarded tab lets Chrome wake it normally.
      // Never reload or navigate a different tab, even if it was previously bound.
      if (!opened && activate) await adapter.focusTab(tab.id);
      const latest = await adapter.getTab(tab.id);
      if (!latest) throw Error('tab-closed');
      if (!matches(latest, target)) throw Error('url-changed');
      const current = classifyUrl(latest.url || '');
      const connected = sameConversation(current, target) &&
        !latest.discarded && !latest.frozen && latest.status === 'complete' &&
        (!latest.pendingUrl || sameConversation(latest.pendingUrl, target));
      const result = { tabId: latest.id, connection: connected ? 'connected' : 'tab-loading',
        conversationUrl: connected ? current.canonicalUrl : target.canonicalUrl, opened };
      await onBinding(result);
      return result;
    })();
    pending.set(key, job);
    try { return await job; } finally { pending.delete(key); }
  };
}
