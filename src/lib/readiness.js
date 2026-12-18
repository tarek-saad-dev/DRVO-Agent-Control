import { resolveBinding } from './binding.js';
import { pagePathForUrl } from './policy.js';
import { pageAgent, selectorsForTarget } from '../adapters/page-agent.js';

const STATES = ['READY', 'NOT_READY', 'UNKNOWN'];

/**
 * Read-only, point-in-time status with a reason code ({ status, reason }). A result never
 * authorizes sending. Reasons are fixed codes (e.g. response-in-progress, draft-present,
 * usage-limit); no conversation text is read.
 */
export async function sampleReadiness(agentId, { adapter, getAgent, isBusy, turnIdentity = false }) {
  const r = (status, reason = null) => ({ status, reason });
  try {
    const agent = await getAgent(agentId);
    if (!agent) return r('UNKNOWN', 'agent-not-found');
    if (agent.review) return r('NOT_READY', 'needs-review');
    if (isBusy(agentId)) return r('NOT_READY', 'submission-in-progress');
    const bound = await resolveBinding(agent, adapter);
    if (!bound.ok) return ['tab-loading', 'tab-discarded'].includes(bound.code) ? r('NOT_READY', bound.code) : r('UNKNOWN', bound.code);
    const { tab, canonicalUrl } = bound;
    if (tab.frozen) return r('NOT_READY', 'tab-frozen');
    if (!(await adapter.hasPermission(tab.url))) return r('UNKNOWN', 'permission-denied');
    const url = new URL(canonicalUrl);
    const result = await adapter.runInTab(tab.id, pageAgent, ['readiness', {
      expectedPath: pagePathForUrl(canonicalUrl), expectedOrigin: url.origin, selectors: selectorsForTarget(agent.targetId), detail: true, ...(turnIdentity?{turnIdentity:true}:{}),
    }]);
    if (isBusy(agentId)) return r('NOT_READY', 'submission-in-progress');
    const current = await getAgent(agentId);
    if (current?.review) return r('NOT_READY', 'needs-review');
    const currentTab = await adapter.getTab(tab.id);
    if (!current || current.conversationUrl !== agent.conversationUrl || currentTab?.url !== tab.url) return r('UNKNOWN', 'binding-changed');
    if (currentTab.discarded || currentTab.frozen || currentTab.status === 'loading') return r('NOT_READY', 'tab-loading');
    const status = typeof result === 'string' ? result : result?.status;
    const reason = typeof result === 'string' ? null : result?.reason ?? null;
    const bounded = (value) => typeof value === 'string' && value.length > 0 && value.length <= 512;
    const turn = () => {
      if (!turnIdentity) return {};
      const out = {};
      if (bounded(result?.latestUserTurnId)) {
        out.latestUserTurnId = result.latestUserTurnId;
        if (Array.isArray(result.latestUserTurnAliases)) out.latestUserTurnAliases = result.latestUserTurnAliases.filter(bounded).slice(0, 4);
      }
      if (bounded(result?.latestAssistantTurnId)) {
        out.latestAssistantTurnId = result.latestAssistantTurnId;
        if (Array.isArray(result.latestAssistantTurnAliases)) out.latestAssistantTurnAliases = result.latestAssistantTurnAliases.filter(bounded).slice(0, 4);
      }
      return out;
    };
    return STATES.includes(status) ? { ...r(status, reason), ...(reason === 'draft-present' && result.draft ? { draft: result.draft } : {}), ...turn() } : r('UNKNOWN', 'unrecognized');
  } catch {
    return r('UNKNOWN', 'inspection-failed');
  }
}

/** Read-only, point-in-time status. A result never authorizes sending. */
export async function isReadyForNextPrompt(agentId, deps) {
  return (await sampleReadiness(agentId, deps)).status;
}
