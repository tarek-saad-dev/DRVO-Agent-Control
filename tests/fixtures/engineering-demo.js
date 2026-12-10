// MOCK engineering scenario — clearly marked and deletable. Runs on virtual mock agents only
// (adapter 'mock-virtual'): nothing is sent to ChatGPT or any external service.
//
// Cut Salon [MOCK]
//   Shared dependency: Customer Rewards Ledger (needed by Task A and Task B)
//   Task A: Referral Code Module   (Executor A, Supervisor A)
//   Task B: Cut Club Module        (Executor B, Supervisor B)
//   Integration tests A × B        (depends on A and B; requires operator approval before it runs)
// Opal Poolside [MOCK]
//   Booking System Improvements    (Opal Executor, Opal Supervisor), runs independently in parallel
//
// Deterministic behaviour (demonstrates recovery paths):
//   * Executor A's conversation becomes "full" after one message → Task A is blocked (context limit),
//     the integration task becomes blocked by its dependency; the context checkpoint is restored into
//     a replacement conversation, Task A resumes, the integration task recovers.
//   * Supervisor B requests one rework round on Task B before approving it.

export const DEMO_TAG = 'demo-';
export const DEMO_MARK = '[MOCK]';

export const ENGINEERING_DEMO = {
  projects: [
    { id: 'demo-cut-salon', name: `Cut Salon ${DEMO_MARK}` },
    { id: 'demo-opal-poolside', name: `Opal Poolside ${DEMO_MARK}` },
  ],
  agents: [
    { id: 'demo-cs-exec-a', name: 'Cut Salon · Executor A', role: 'executor', projectId: 'demo-cut-salon' },
    { id: 'demo-cs-sup-a', name: 'Cut Salon · Supervisor A', role: 'supervisor', projectId: 'demo-cut-salon' },
    { id: 'demo-cs-exec-b', name: 'Cut Salon · Executor B', role: 'executor', projectId: 'demo-cut-salon' },
    { id: 'demo-cs-sup-b', name: 'Cut Salon · Supervisor B', role: 'supervisor', projectId: 'demo-cut-salon' },
    { id: 'demo-op-exec', name: 'Opal · Executor', role: 'executor', projectId: 'demo-opal-poolside' },
    { id: 'demo-op-sup', name: 'Opal · Supervisor', role: 'supervisor', projectId: 'demo-opal-poolside' },
  ],
  tasks: [
    { agentId: 'demo-cs-exec-a', id: 'demo-cs-shared', title: 'Shared: Customer Rewards Ledger', supervisorId: 'demo-cs-sup-a',
      command: 'Implement the shared customer rewards ledger used by referrals and Cut Club.', checklist: ['ledger schema', 'ledger service', 'ledger unit tests'] },
    { agentId: 'demo-cs-exec-a', id: 'demo-cs-a', title: 'Task A: Referral Code Module', supervisorId: 'demo-cs-sup-a', dependsOn: ['demo-cs-shared'],
      command: 'Implement the referral code module on top of the rewards ledger.', checklist: ['referral code generator', 'redemption API', 'referral tests'] },
    { agentId: 'demo-cs-exec-b', id: 'demo-cs-b', title: 'Task B: Cut Club Module', supervisorId: 'demo-cs-sup-b', dependsOn: ['demo-cs-shared'],
      command: 'Implement the Cut Club membership module on top of the rewards ledger.', checklist: ['membership tiers', 'billing hook', 'cut club tests'] },
    { agentId: 'demo-cs-exec-b', id: 'demo-cs-int', title: 'Integration tests: Referral × Cut Club', supervisorId: 'demo-cs-sup-a', dependsOn: ['demo-cs-a', 'demo-cs-b'], requiresApproval: true,
      command: 'Write and run coordinated integration tests for referrals and Cut Club.', checklist: ['referral redemption end-to-end', 'cut club discount with referral'] },
    { agentId: 'demo-op-exec', id: 'demo-op-booking', title: 'Booking System Improvements', supervisorId: 'demo-op-sup',
      command: 'Improve the Opal Poolside booking system.', checklist: ['availability calendar', 'double-booking guard', 'confirmation messages', 'booking tests'] },
  ],
};

/** Deterministic behaviours for SimulatedTransport. */
export function demoBehaviours({ latencyMs = 5 } = {}) {
  let reviewsB = 0;
  return {
    'demo-cs-exec-a': { latencyMs, conversationLimitAfter: 1 },
    'demo-cs-sup-a': { latencyMs },
    'demo-cs-exec-b': { latencyMs },
    'demo-cs-sup-b': { latencyMs, review: () => (++reviewsB === 1 ? 'REWORK: add tier downgrade handling' : 'APPROVED') },
    'demo-op-exec': { latencyMs: latencyMs * 2 },
    'demo-op-sup': { latencyMs },
  };
}

export async function loadScenario(orch, scenario = ENGINEERING_DEMO) {
  for (const p of scenario.projects) await orch.addProject({ ...p, mock: true });
  for (const a of scenario.agents) await orch.addAgent({ ...a, adapterId: 'mock-virtual' });
  for (const t of scenario.tasks) orch.enqueue(t.agentId, { ...t });
}

export const DEMO_LIMITS = { maxConcurrent: 3, autoRecoverContext: true, maxDispatches: 60 };
