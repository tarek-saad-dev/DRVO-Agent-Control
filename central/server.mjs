import { createServer } from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { isHeartbeat } from './protocol.mjs';
import { renderWorkspace } from './workspace.mjs';
import { catalogSelection, createCatalogBroker } from './catalog.mjs';

const digest = (text) => createHash('sha256').update(text).digest();
const validToken = (value) => typeof value === 'string' && /^[!-~]{48,256}$/.test(value);

export function createControlPlane({ deviceId, deviceToken, viewToken, now = Date.now }) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(deviceId ?? '') || !validToken(deviceToken) ||
      !validToken(viewToken) || deviceToken === viewToken) throw new Error('Configure a device id and distinct device and read credentials.');
  const device = digest('Bearer ' + deviceToken);
  const reader = digest('Bearer ' + viewToken);
  const browserReader = digest('Basic ' + Buffer.from('workspace:' + viewToken).toString('base64'));
  const catalog = createCatalogBroker(now, randomUUID);
  let last = null;
  const state = () => {
    const online = last !== null && now() - last.at <= 90_000;
    return { deviceId, online, lastSeen: last?.at ?? null, health: online ? last.health : null };
  };

  return createServer({ requestTimeout: 5000, headersTimeout: 5000, maxHeaderSize: 4096 }, async (req, res) => {
    const send = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(payload));
    };
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); }
    catch { return send(400, { error: 'invalid-url' }); }
    if (req.method === 'GET' && url.pathname === '/') {
      if (!timingSafeEqual(digest(req.headers.authorization ?? ''), browserReader)) {
        res.setHeader('WWW-Authenticate', 'Basic realm="DRVO Workspace", charset="UTF-8"');
        return send(401, { error: 'unauthorized' });
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
      });
      const status = state();
      const selection = catalogSelection(url);
      const available = status.online && last.health.catalogEnabled === true && last.health.database === 'ready';
      if (!available) catalog.clear();
      const rows = selection && available ? catalog.read(selection) : null;
      return res.end(renderWorkspace(status, { selection, available, rows }));
    }
    const deviceRead = req.method === 'GET' && req.url === '/v1/device';
    const heartbeat = req.method === 'POST' && req.url === '/v1/heartbeat';
    if (!deviceRead && !heartbeat) return send(404, { error: 'not-found' });
    if (!timingSafeEqual(digest(req.headers.authorization ?? ''), deviceRead ? reader : device)) {
      return send(401, { error: 'unauthorized' });
    }
    if (deviceRead) return send(200, state());
    if (req.headers['content-type'] !== 'application/json') return send(415, { error: 'json-required' });
    try {
      const chunks = [];
      let length = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        length += chunk.length;
        if (length > 1024) {
          res.setHeader('Connection', 'close');
          req.resume();
          return send(413, { error: 'payload-too-large' });
        }
        chunks.push(chunk);
      }
      const health = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (Object.keys(health ?? {}).length === 1 && Object.hasOwn(health, 'catalogReply')) {
        if (!state().online || last.health.catalogEnabled !== true || !catalog.reply(health.catalogReply)) {
          return send(400, { error: 'invalid-catalog-reply' });
        }
        return send(200, { accepted: true });
      }
      if (!isHeartbeat(health)) return send(400, { error: 'invalid-heartbeat' });
      if (!state().online || health.catalogEnabled !== true || health.database !== 'ready') catalog.clear();
      last = { at: now(), health };
      const request = health.catalogEnabled && health.database === 'ready' ? catalog.next() : undefined;
      return send(200, { accepted: true, ...(request ? { catalogRequest: request } : {}) });
    } catch {
      if (!res.destroyed && !res.headersSent) send(400, { error: 'invalid-heartbeat' });
    }
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const server = createControlPlane({
    deviceId: process.env.DRVO_DEVICE_ID,
    deviceToken: process.env.DRVO_DEVICE_TOKEN,
    viewToken: process.env.DRVO_VIEW_TOKEN,
  });
  server.listen(Number(process.env.DRVO_CENTRAL_PORT ?? 47421), '127.0.0.1');
}
