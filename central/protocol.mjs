const version = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;

export function isHeartbeat(value) {
  return value && typeof value === 'object' && Object.keys(value).length === 4 && value.protocol === 1 &&
    (value.database === 'unavailable' && value.backend === null && value.schema === null ||
      value.database === 'ready' && typeof value.backend === 'string' && version.test(value.backend) &&
      Number.isSafeInteger(value.schema) && value.schema >= 0 && value.schema <= 65535);
}
