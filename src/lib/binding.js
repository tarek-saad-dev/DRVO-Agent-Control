// Conversation Binding — validates or restores the tab that shows an agent's conversation.
import { classifyUrl, sameConversation } from './policy.js';

/**
 * Never falls back to "the active tab". A binding is valid only when a tab shows exactly the
 * agent's conversation (same target + conversation id). If that conversation's path moved
 * (e.g. into a ChatGPT Project), `canonicalUrl` reports the new path so the caller can update it.
 * @returns {Promise<{ok:true, tab, restored:boolean, canonicalUrl} | {ok:false, code:string}>}
 */
export async function resolveBinding(agent, adapter) {
  const tab = await adapter.getTab(agent.tabId);
  // Without the 'tabs' permission Chrome hides the URL of tabs DRVO has no site access to:
  // the bound tab exists but cannot be verified (or scripted) → report it as a permission problem.
  if (tab && !tab.url && !tab.pendingUrl) return { ok: false, code: 'permission-denied' };
  if (tab) {
    const c = classifyUrl(tab.url || '');
    if (sameConversation(c, agent.conversationUrl)) return checkUsable(tab, false, c.canonicalUrl);
  }
  // Bound tab is gone or shows something else: look for exactly one tab with the conversation.
  const matches = await adapter.findTabsByCanonicalUrl(agent.conversationUrl);
  if (matches.length === 1) return checkUsable(matches[0], true, classifyUrl(matches[0].url || matches[0].pendingUrl || '').canonicalUrl);
  if (matches.length > 1) return { ok: false, code: 'tab-ambiguous' };
  if (tab) return { ok: false, code: 'url-changed' };
  return { ok: false, code: agent.tabId == null ? 'not-open' : 'tab-closed' };
}

function checkUsable(tab, restored, canonicalUrl) {
  if (tab.discarded) return { ok: false, code: 'tab-discarded' };
  if (tab.status === 'loading') return { ok: false, code: 'tab-loading' };
  return { ok: true, tab, restored, canonicalUrl };
}

export function connectionFromCode(code) {
  return { 'tab-closed': 'tab-closed', 'url-changed': 'url-changed', 'tab-ambiguous': 'ambiguous', 'not-open': 'unknown', 'tab-loading': 'tab-loading', 'tab-discarded': 'tab-discarded' }[code] || 'unknown';
}
