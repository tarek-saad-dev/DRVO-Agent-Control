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

export const COMPONENT_REPORT_IDS = ['extension', 'windows-backend', 'windows-bridge', 'workspace'];
const releaseTag = /^v\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const componentStates = {
  extension: ['staged'],
  'windows-backend': ['running', 'restart-required'],
  'windows-bridge': ['running'],
  workspace: ['selected'],
};
export function isComponentReport(value) {
  return exact(value, COMPONENT_REPORT_IDS) && COMPONENT_REPORT_IDS.every((id) => {
    const item = value[id];
    return item === null || (exact(item, ['version', 'release', 'state']) &&
      typeof item.version === 'string' && version.test(item.version) &&
      (item.release === null || typeof item.release === 'string' && releaseTag.test(item.release)) &&
      componentStates[id].includes(item.state));
  });
}
