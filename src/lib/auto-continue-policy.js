// Owner-controlled Auto Continue policy. A bounded Start run is the only
// path that can send a ChatGPT continuation without the manual confirmation.
export const CHATGPT_AUTO_CONTINUE = Object.freeze({
  support: 'yes', approval: 'none',
  note: 'Start authorizes the configured number of sends on the selected conversation.',
});

export function autoContinueSendPolicy({ getAgent, getSettings, canContinue, checkStorage, submit, afterSend, liveIntervalMs }) {
  return {
    async sendGate(agent) {
      if (agent.targetId !== 'chatgpt') return {};
      if (!(await getSettings()).liveEnabled) return { reason: 'live-disabled' };
      const waitMs = liveIntervalMs - (Date.now() - (agent.lastLiveSubmitAt || 0));
      return waitMs > 0 ? { reason: 'live-rate-limited', waitMs } : {};
    },
    async submit(agentId, command) {
      await checkStorage();
      const agent = await getAgent(agentId);
      if (!agent || !canContinue(agent)) return { status: 'rejected', code: 'capability-changed' };
      const result = await submit(agentId, command, { liveConfirmed: agent.targetId === 'chatgpt' });
      afterSend();
      return result;
    },
  };
}
