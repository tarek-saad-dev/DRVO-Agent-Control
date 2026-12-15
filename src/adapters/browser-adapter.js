// Browser Adapter — the only module that touches chrome.tabs / chrome.scripting.
// Future adapters (e.g. a desktop controller via Native Messaging) implement the same shape:
//
//   interface BrowserAdapter {
//     getTab(tabId): Promise<Tab|null>
//     findTabsByCanonicalUrl(url): Promise<Tab[]>
//     hasPermission(url): Promise<boolean>
//     runInTab(tabId, func, args): Promise<any>      // throws AdapterError
//     focusTab(tabId): Promise<void>
//   }
//
// Phase 01 implements only the Chrome extension adapter.
import { classifyUrl, permissionPatternFor, sameConversation } from '../lib/policy.js';

export class AdapterError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

export const chromeAdapter = {
  async getTab(tabId) {
    if (typeof tabId !== 'number') return null;
    try { return await chrome.tabs.get(tabId); } catch { return null; }
  },

  /** Tabs showing the same conversation (exact conversation id; the path may have moved). */
  async findTabsByCanonicalUrl(canonicalUrl) {
    const want = classifyUrl(canonicalUrl);
    const tabs = await chrome.tabs.query({});
    return tabs.filter((t) => sameConversation(classifyUrl(t.pendingUrl || t.url || ''), want));
  },

  async hasPermission(url) {
    try { return await chrome.permissions.contains({ origins: [permissionPatternFor(url)] }); }
    catch { return false; }
  },

  async runInTab(tabId, func, args) {
    try {
      const [res] = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        world: 'ISOLATED',
        func,
        args,
      });
      if (!res) throw new AdapterError('script-error', 'No result from page');
      return res.result;
    } catch (e) {
      if (e instanceof AdapterError) throw e;
      const m = String(e?.message || e);
      if (/No tab with id|tab was closed|Frame with ID 0 was removed|frame was removed/i.test(m)) throw new AdapterError('tab-closed', m);
      if (/Cannot access|permission|Missing host/i.test(m)) throw new AdapterError('permission-denied', m);
      throw new AdapterError('script-error', m);
    }
  },

  async openConversation(url,{activate=true}={}) {
    const target = classifyUrl(url);
    if (!target.ok) throw new AdapterError('invalid-url');
    const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
    const w = windows.find(x => x.focused) || windows[0];
    if (w) {
      const tab = await chrome.tabs.create({ windowId: w.id, url: target.canonicalUrl, active: activate });
      if(activate)await chrome.windows.update(w.id, { focused: true });
      return tab;
    }
    const created = await chrome.windows.create({ url: target.canonicalUrl, type: 'normal', focused: activate });
    return created.tabs?.[0];
  },

  async focusTab(tabId) {
    const tab = await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  },
};
