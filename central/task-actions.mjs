export const TASK_OPERATIONS = Object.freeze({
  blocked: 'وضع قيد الحظر',
  waiting: 'وضع قيد الانتظار',
  'in-progress': 'بدء أو استئناف العمل',
  'needs-review': 'طلب المراجعة',
  'prepare-execution': 'تجهيز تعليمات للتأكيد المحلي',
  'add-dependency': 'إضافة مهمة سابقة',
  'apply-plan': 'تنفيذ الخطة المعتمدة',
});

export const isTaskRef = (value) => typeof value === 'string' && /^[A-Za-z0-9:_-]{1,64}$/.test(value);
export const isPlanRef = (value) => Number.isSafeInteger(value) && value > 0;
const isStatus = (value) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,24}$/.test(value);
const isId = (value) => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);
const canChangeFrom = (value) => isStatus(value) && !['completed', 'cancelled', 'approved'].includes(value);
const SOURCE_STATES = {
  'prepare-execution': ['assigned', 'ready', 'in-progress', 'changes-requested'],
  'in-progress': ['assigned', 'ready', 'changes-requested', 'waiting', 'blocked'],
  'needs-review': ['in-progress', 'changes-requested', 'waiting', 'blocked'],
};
export const canApplyOperation = (operation, status, kind = 'task') =>
  typeof operation === 'string' && Object.hasOwn(TASK_OPERATIONS, operation) &&
  (kind === 'plan' ? operation === 'apply-plan' && status === 'approved'
    : operation !== 'apply-plan' && canChangeFrom(status) && operation !== status &&
      (SOURCE_STATES[operation]?.includes(status) ?? true));
const exact = (value, keys) => !!value && typeof value === 'object' &&
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

export function isTaskAction(value) {
  const plan = value?.operation === 'apply-plan';
  const keys = ['id', plan ? 'planId' : 'taskId', 'operation', 'expectedStatus', 'expiresAt'];
  if (value?.operation === 'add-dependency') {
    if (!isTaskRef(value.dependsOn) || value.dependsOn === value.taskId) return false;
    keys.push('dependsOn');
  }
  return exact(value, keys) &&
    isId(value.id) && (plan ? isPlanRef(value.planId) : isTaskRef(value.taskId)) &&
    canApplyOperation(value.operation, value.expectedStatus, plan ? 'plan' : 'task') && Number.isSafeInteger(value.expiresAt);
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
    offer(taskId, status, planId) {
      prune();
      const plan = isPlanRef(planId);
      if (plan ? status !== 'approved' : !isTaskRef(taskId) || !isStatus(status) || status === 'cancelled') return null;
      if (choices.size >= LIMIT) choices.delete(choices.keys().next().value);
      const id = randomId();
      choices.set(id, { ...(plan ? { planId } : { taskId }), status, expiresAt: now() + TTL });
      return id;
    },
    enqueue(choiceId, operation, prerequisiteId) {
      prune();
      const choice = choices.get(choiceId);
      const prerequisite = choices.get(prerequisiteId);
      if (operation === 'add-dependency') {
        if (!isTaskRef(prerequisite?.taskId) || prerequisite.taskId === choice?.taskId) return null;
      } else if (prerequisiteId) return null;
      const plan = isPlanRef(choice?.planId);
      if (!choice || !canApplyOperation(operation, choice.status, plan ? 'plan' : 'task') || actions.size >= LIMIT ||
          [...actions.values()].some(({ action, state }) =>
            (plan ? action.planId === choice.planId : action.taskId === choice.taskId) &&
            ['pending', 'dispatched', 'unknown'].includes(state))) return null;
      choices.delete(choiceId);
      const id = randomId();
      actions.set(id, {
        action: {
          id, ...(plan ? { planId: choice.planId } : { taskId: choice.taskId }),
          operation, expectedStatus: choice.status, expiresAt: now() + TTL,
          ...(prerequisite ? { dependsOn: prerequisite.taskId } : {}),
        },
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
