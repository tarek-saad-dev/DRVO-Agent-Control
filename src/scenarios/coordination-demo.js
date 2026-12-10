// MOCK coordination scenario (Phase 02) — clearly marked and deletable. Virtual mock agents only
// (adapter 'mock-virtual'): nothing is sent to ChatGPT or any external service.
//
// Cut Salon [MOCK]
//   Shared Customer Rewards Ledger (Executor A / Supervisor A) — publishes the technical contract
//     `rewards-ledger-api`, which becomes AGREED when the ledger is accepted, and a project decision.
//   Task A: Referral Code Module (Executor A / Supervisor A), subtasks:
//     gen     Referral code generator                    independent → starts immediately
//     events  Referral events → points                   needs contract rewards-ledger-api, writes db:customers
//     api     Redemption API                             after events
//   Task B: Cut Club Module (Executor B / Supervisor B), subtasks:
//     tiers   Membership tiers                           independent; Supervisor B requests rework of one criterion
//     billing Billing hook with points                   needs the contract, writes db:customers
//             (→ potential conflict with A/events on db:customers; a resource lock prevents both running at once)
//             Executor B asks Executor A a direct question while working on it.
//   Integration tests Referral × Cut Club — depends on A and B, requires operator approval.
//   Executor A's conversation fills up after 3 messages → context handover into a replacement
//   conversation; the agent keeps its identity, tasks and history.
// Opal Poolside [MOCK]
//   Booking System Improvements — planned automatically by the Opal Supervisor (3 subtasks), runs in parallel.

export const DEMO_TAG = 'demo-';
export const DEMO_MARK = '[MOCK]';

export const COORDINATION_DEMO = {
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
    { id: 'demo-cs-ledger', projectId: 'demo-cut-salon', title: 'Shared: Customer Rewards Ledger', executorId: 'demo-cs-exec-a', supervisorId: 'demo-cs-sup-a',
      requirements: 'One ledger of reward points per customer, used by referrals and Cut Club. Publish its API as a shared contract.',
      criteria: ['ledger schema', 'ledger service', 'ledger unit tests'], writes: ['db:customers'] },
    { id: 'demo-cs-referral', projectId: 'demo-cut-salon', title: 'Task A: Referral Code Module', executorId: 'demo-cs-exec-a', supervisorId: 'demo-cs-sup-a',
      requirements: 'Customers share referral codes; a converted referral credits points through the rewards ledger; codes can be redeemed once.',
      subtasks: [
        { key: 'gen', title: 'Referral code generator', criteria: ['code format', 'code uniqueness'] },
        { key: 'events', title: 'Referral events → points', criteria: ['referral event emitted', 'points credited via ledger'], needsContracts: ['rewards-ledger-api'], writes: ['db:customers'] },
        { key: 'api', title: 'Redemption API', criteria: ['redeem endpoint', 'abuse limits'], after: ['events'] },
      ] },
    { id: 'demo-cs-cutclub', projectId: 'demo-cut-salon', title: 'Task B: Cut Club Module', executorId: 'demo-cs-exec-b', supervisorId: 'demo-cs-sup-b',
      requirements: 'Paid membership tiers with a monthly billing hook; members can redeem reward points at checkout.',
      subtasks: [
        { key: 'tiers', title: 'Membership tiers', criteria: ['tier rules', 'tier downgrade'] },
        { key: 'billing', title: 'Billing hook with points', criteria: ['billing hook', 'points redemption at checkout'], needsContracts: ['rewards-ledger-api'], writes: ['db:customers'] },
      ] },
    { id: 'demo-cs-int', projectId: 'demo-cut-salon', title: 'Integration tests: Referral × Cut Club', executorId: 'demo-cs-exec-b', supervisorId: 'demo-cs-sup-a',
      requirements: 'Shared integration tests across both modules.', criteria: ['referral redemption end-to-end', 'cut club discount with referral'],
      dependsOn: ['demo-cs-referral', 'demo-cs-cutclub'], requiresApproval: true },
    { id: 'demo-op-booking', projectId: 'demo-opal-poolside', title: 'Booking System Improvements', executorId: 'demo-op-exec', supervisorId: 'demo-op-sup',
      requirements: 'Improve cabana booking: calendar availability, no double bookings, confirmations.', plan: true },
  ],
};

/** Deterministic behaviours for SimulatedTransport (keyed by conversation key = agent id). */
export function coordinationBehaviours({ latencyMs = 5 } = {}) {
  let tierReviews = 0;
  return {
    'demo-cs-exec-a': {
      latencyMs, conversationLimitAfter: 3,
      extra: (t) => (t.id === 'demo-cs-ledger'
        ? 'CONTRACT rewards-ledger-api v1: credit(customerId, points, source); debit(customerId, points, reason); balance(customerId)\nDECISION: Reward points are stored only in the shared ledger\nREF commit: 3f9a2c1\nREF file: src/ledger/service.ts\nTEST ledger.spec: PASS'
        : ''),
      answer: () => 'ANSWER: referral.converted {customerId, points} is emitted after ledger.credit succeeds',
    },
    'demo-cs-sup-a': { latencyMs },
    'demo-cs-exec-b': {
      latencyMs,
      extra: (t) => (t.id === 'demo-cs-cutclub/billing' ? 'REQUEST @demo-cs-exec-a: Which event carries referral points into Cut Club billing?\nREF branch: feature/cut-club-billing' : ''),
    },
    'demo-cs-sup-b': {
      latencyMs,
      review: (t) => (String(t.id).startsWith('demo-cs-cutclub/tiers') && ++tierReviews === 1 ? 'REWORK: downgrade must keep earned points\nREWORK-CRITERIA: tier downgrade' : 'APPROVED'),
    },
    'demo-op-exec': { latencyMs: latencyMs * 2 },
    'demo-op-sup': {
      latencyMs,
      plan: () => 'SUBTASK cal: Availability calendar | calendar view; slot rules\nSUBTASK guard: Double-booking guard | overlap check; concurrent booking test | after: cal\nSUBTASK confirm: Confirmation messages | email template; reminder message',
    },
  };
}

export async function loadCoordinationScenario(orch, scenario = COORDINATION_DEMO) {
  for (const p of scenario.projects) await orch.addProject({ ...p, mock: true });
  for (const a of scenario.agents) await orch.addAgent({ ...a, adapterId: 'mock-virtual' });
  for (const t of scenario.tasks) orch.createTask(t);
}

export const COORDINATION_LIMITS = { maxConcurrent: 3, autoRecoverContext: true, maxDispatches: 120 };
