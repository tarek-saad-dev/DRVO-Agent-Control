export const TASK_OPERATIONS = Object.freeze({
  blocked: 'وضع قيد الحظر',
  waiting: 'وضع قيد الانتظار',
  'in-progress': 'بدء أو استئناف العمل',
  'needs-review': 'طلب المراجعة',
  'prepare-execution': 'تجهيز تعليمات للتأكيد المحلي',
});

export const isTaskRef = (value) => typeof value === 'string' && /^[A-Za-z0-9:_-]{1,64}$/.test(value);
const isStatus = (value) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,24}$/.test(value);
const isId = (value) => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);
const canChangeFrom = (value) => isStatus(value) && !['completed', 'cancelled', 'approved'].includes(value);
const SOURCE_STATES = {
  'prepare-execution': ['assigned', 'ready', 'in-progress', 'changes-requested'],
  'in-progress': ['assigned', 'ready', 'changes-requested', 'waiting', 'blocked'],
  'needs-review': ['in-progress', 'changes-requested', 'waiting', 'blocked'],
};
export const canApplyOperation = (operation, status) =>
  typeof operation === 'string' && Object.hasOwn(TASK_OPERATIONS, operation) &&
  canChangeFrom(status) && operation !== status &&
  (SOURCE_STATES[operation]?.includes(status) ?? true);
const exact = (value, keys) => !!value && typeof value === 'object' &&
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

export function isTaskAction(value) {
  return exact(value, ['id', 'taskId', 'operation', 'expectedStatus', 'expiresAt']) &&
    isId(value.id) && isTaskRef(value.taskId) && canApplyOperation(value.operation, value.expectedStatus) && Number.isSafeInteger(value.expiresAt);
}

const TTL = 90_000;
const DISPLAY_TTL = 180_000;
const LIMIT = 16;

export function createTaskActions(now, randomId) {
  const choices = new Map();
  const actions = new Map();
  const prune = () => {
    for (const [id, choice] of choices) if (choice.expiresAt <= now()) choices.delete(id);
    for (const [id, entry] of actions) {
      if (entry.action.expiresAt <= now() && ['pending', 'dispatched'].includes(entry.state)) {
        entry.state = entry.state === 'dispatched' ? 'unknown' : 'expired';
      }
      if (entry.action.expiresAt + DISPLAY_TTL <= now()) actions.delete(id);
    }
  };
  return {
    offer(taskId, status) {
      prune();
      if (!isTaskRef(taskId) || !canChangeFrom(status)) return null;
      if (choices.size >= LIMIT) choices.delete(choices.keys().next().value);
      const id = randomId();
      choices.set(id, { taskId, status, expiresAt: now() + TTL });
      return id;
    },
    enqueue(choiceId, operation) {
      prune();
      const choice = choices.get(choiceId);
      if (!choice || !canApplyOperation(operation, choice.status) || actions.size >= LIMIT ||
          [...actions.values()].some(({ action, state }) =>
            action.taskId === choice.taskId && ['pending', 'dispatched', 'unknown'].includes(state))) return null;
      choices.delete(choiceId);
      const id = randomId();
      actions.set(id, {
        action: { id, taskId: choice.taskId, operation, expectedStatus: choice.status, expiresAt: now() + TTL },
        state: 'pending',
      });
      return id;
    },
    dispatch() {
      prune();
      const entry = [...actions.values()].find(({ state }) => state === 'pending');
      if (!entry) return undefined;
      entry.state = 'dispatched';
      return entry.action;
    },
    cancelPending() {
      prune();
      for (const entry of actions.values()) if (entry.state === 'pending') entry.state = 'expired';
    },
    acknowledge(reply) {
      prune();
      if (!exact(reply, ['id', 'outcome']) || !isId(reply.id) ||
          !['applied', 'rejected', 'unknown'].includes(reply.outcome)) return false;
      const entry = actions.get(reply.id);
      if (!entry || entry.state !== 'dispatched') return false;
      entry.state = reply.outcome;
      return true;
    },
    status(id) {
      prune();
      return actions.get(id)?.state ?? null;
    },
  };
}
