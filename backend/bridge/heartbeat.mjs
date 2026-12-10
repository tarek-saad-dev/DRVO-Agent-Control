import { pathToFileURL } from 'node:url';
import { isHeartbeat } from '../../central/protocol.mjs';

export async function sendHeartbeat({ controlUrl, token, localPort = 47321, fetchImpl = fetch }) {
  const target = new URL(controlUrl);
  if (target.protocol !== 'https:' || target.username || target.password || target.pathname !== '/' ||
      target.search || target.hash || typeof token !== 'string' || token.length < 48) {
    throw new Error('Configure a bare HTTPS control-plane URL and a scoped device token.');
  }
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) throw new Error('Invalid local API port.');
  let heartbeat = { protocol: 1, backend: null, schema: null, database: 'unavailable' };
  try {
    const response = await fetchImpl('http://127.0.0.1:' + localPort + '/health', {
      signal: AbortSignal.timeout(3000), redirect: 'error',
    });
    if (response.ok) {
      const { ok, version: backend, schemaVersion: schema } = await response.json();
      const candidate = { protocol: 1, backend, schema, database: 'ready' };
      if (ok === true && isHeartbeat(candidate)) heartbeat = candidate;
    }
  } catch { /* The node is reachable but its local database health is unavailable. */ }
  const sent = await fetchImpl(new URL('/v1/heartbeat', target).href, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify(heartbeat),
  });
  if (!sent.ok) throw new Error('Control plane refused heartbeat (' + sent.status + ').');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  sendHeartbeat({
    controlUrl: process.env.DRVO_CONTROL_URL,
    token: process.env.DRVO_DEVICE_TOKEN,
    localPort: Number(process.env.DRVO_LOCAL_PORT ?? 47321),
  }).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
