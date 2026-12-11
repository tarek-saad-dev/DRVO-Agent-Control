const version = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const exact = (value, keys) => !!value && typeof value === 'object' &&
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const count = (n) => Number.isSafeInteger(n) && n >= 0;

export function isOverview(value) {
  return exact(value, ['projects', 'agents', 'tasks']) && Object.values(value).every(count);
}

export function isHeartbeat(value) {
  const keys = ['protocol', 'backend', 'schema', 'database'];
  if (value?.catalogEnabled === true) keys.push('catalogEnabled');
  if (value?.taskActionsEnabled === true && value.catalogEnabled === true) keys.push('taskActionsEnabled');
  if (value?.overview !== undefined) {
    if (value.database !== 'ready' || !isOverview(value.overview)) return false;
    keys.push('overview');
  }
  return exact(value, keys) && value.protocol === 1 &&
    (value.database === 'unavailable' && value.backend === null && value.schema === null ||
      value.database === 'ready' && typeof value.backend === 'string' && version.test(value.backend) &&
      Number.isSafeInteger(value.schema) && value.schema >= 0 && value.schema <= 65535);
}
