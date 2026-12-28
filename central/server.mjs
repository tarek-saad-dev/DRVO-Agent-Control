import { createServer } from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { isHeartbeat, isComponentReport } from './protocol.mjs';
import { createDevelopmentStatus } from './development-status.mjs';
import { readFileSync } from 'node:fs';
import { renderWorkspace } from './workspace.mjs';
import { renderLanding } from './landing.mjs';
import { createInstinctState, fileStore, instinctAuthorized, viewAuthorized, viewCookieAuthorized, viewCookieFor, renderInstinctPage, INSTINCT_TOKEN_SHA256, INSTINCT_VIEW_SHA256, INSTINCT_VIEW_COOKIE, INSTINCT_VIEW_COOKIE_SECONDS, INSTINCT_VIEW_COOKIE_SHA256, INSTINCT_MAX_BODY } from './instinct.mjs';
import { catalogSelection, createCatalogBroker } from './catalog.mjs';
import { createTaskActions } from './task-actions.mjs';
import { createIdeasState, renderIdeasPage, IDEAS_MAX_BODY } from './ideas.mjs';

const digest = (text) => createHash('sha256').update(text).digest();
// A packaged runtime may ship without package.json; the landing page simply omits the version.
const version = (() => {
  try {
    const value = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))?.version;
    return typeof value === 'string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(value) ? value : null;
  } catch { return null; }
})();
const validToken = (value) => typeof value === 'string' && /^[!-~]{48,256}$/.test(value);

export function createControlPlane({ deviceId, deviceToken, viewToken, managerToken, githubReadToken, githubFetch, vpsCommit = null, instinctTokenHash = INSTINCT_TOKEN_SHA256, instinctViewHash = INSTINCT_VIEW_SHA256, instinctViewCookieHash = INSTINCT_VIEW_COOKIE_SHA256, instinctStatePath = null, ideasStatePath = null, now = Date.now }) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(deviceId ?? '') || !validToken(deviceToken) ||
      !validToken(viewToken) || deviceToken === viewToken) throw new Error('Configure a device id and distinct device and read credentials.');
  if (managerToken !== undefined && (!validToken(managerToken) || managerToken === deviceToken || managerToken === viewToken)) {
    throw new Error('The remote task manager requires a distinct credential.');
  }
  const device = digest('Bearer ' + deviceToken);
  const reader = digest('Bearer ' + viewToken);
  const manager = managerToken && digest('Basic ' + Buffer.from('manager:' + managerToken).toString('base64'));
  const instinct = createInstinctState({ now, store: fileStore(instinctStatePath) });
  // The ideas page holds the last rows it was given. It never reads the sheet itself: the rows
  // arrive from whoever wrote them, with the same credential the report uses.
  const ideas = createIdeasState({ now, store: fileStore(ideasStatePath) });
  const actions = createTaskActions(now, randomUUID);
  const catalog = createCatalogBroker(now, randomUUID);
  let last = null;
  let componentReport = null;
  let requestedReportAt = null;
  const development = createDevelopmentStatus({ token: githubReadToken, now, fetchImpl: githubFetch });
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
    const auth = digest(req.headers.authorization ?? '');
    const canManage = !!manager && timingSafeEqual(auth, manager);
    const actionReady = () => state().online && last.health.taskActionsEnabled === true && last.health.database === 'ready';
    // The queue of cards he closed, read before the page renderer sees a GET on /.
    if (req.method === 'GET' && url.pathname === '/' && url.searchParams.get('instinct') === 'actions') {
      if (!instinctAuthorized(req.headers.authorization, instinctTokenHash)) return send(401, { error: 'unauthorized' });
      return send(200, { actions: instinct.actions(), state: instinct.state(), at: now() });
    }
    // The questions he asked on the page, for the credential that answers them.
    if (req.method === 'GET' && url.pathname === '/' && url.searchParams.get('instinct') === 'questions') {
      if (!instinctAuthorized(req.headers.authorization, instinctTokenHash)) return send(401, { error: 'unauthorized' });
      return send(200, { questions: instinct.questions(), state: instinct.state(), at: now() });
    }
    // What the ideas page is holding, for the credential that pushes it. This is how the sender
    // checks that a push landed without opening the private page.
    if (req.method === 'GET' && url.pathname === '/' && url.searchParams.get('ideas') === 'state') {
      if (!instinctAuthorized(req.headers.authorization, instinctTokenHash)) return send(401, { error: 'unauthorized' });
      const held = ideas.read();
      return send(200, {
        rows: held?.total ?? 0,
        generated_at: held ? new Date(held.generatedAt).toISOString() : null,
        received_at: held?.receivedAt ?? null,
        writable: held?.writable ?? null,
        write_error: held?.writeError ?? null,
        at: now(),
      });
    }
    if (req.method === 'GET' && url.pathname === '/') {
      // The owner removed the browser password on 24 Dec 2026: every page on this site is
      // readable without a credential. Nothing that changes anything is: the Instinct report
      // keeps its own credential, the operator task form keeps its own, and the device API
      // keeps its bearer tokens.
      if ([...url.searchParams.keys()].length === 0) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
          'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex',
        });
        return res.end(renderLanding({ version, commit: vpsCommit }));
      }
      // The monitor page carries one small form per card («خلصت»), so it needs form-action
      // 'self' for its own origin and nothing else.
      const requestedSection = url.searchParams.get('section');
      // Task titles and the copy buttons live behind the private view key or the operator's own
      // credential. Without one of those the page is the public counts-only page, and the header
      // does not even allow the script the detail view uses.
      // Opening the keyed link once leaves a long-lived cookie, so a plain visit on the same
      // phone keeps the detail view without the long link. Neither the key nor the cookie is
      // stored raw: the cookie is derived from the key and checked against its hash.
      const viewKey = url.searchParams.get('k');
      const keyAccepted = viewAuthorized(viewKey, instinctViewHash);
      const detail = canManage || keyAccepted || viewCookieAuthorized(req.headers.cookie, instinctViewCookieHash);
      const headers = {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action ${canManage || requestedSection === 'instinct' || requestedSection === 'ideas' ? "'self'" : "'none'"}` +
          (requestedSection === 'instinct' && detail ? "; script-src 'unsafe-inline'" : ''),
        'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
      };
      if (keyAccepted) {
        headers['Set-Cookie'] = INSTINCT_VIEW_COOKIE + '=' + viewCookieFor(viewKey) +
          '; Path=/; Max-Age=' + INSTINCT_VIEW_COOKIE_SECONDS + '; HttpOnly; Secure; SameSite=Lax';
      }
      res.writeHead(200, headers);
      // The monitor is its own page: no workspace chrome, no nav, phone first.
      if (requestedSection === 'instinct') return res.end(renderInstinctPage(instinct.read(), now(), {
        detail,
        // The key rides along in the form only when it arrived in the link; a visit kept open by
        // the cookie posts with the cookie instead.
        viewKey: keyAccepted ? viewKey : null,
        asked: url.searchParams.get('asked'),
        questions: detail ? instinct.recentQuestions() : [],
      }));
      // The ideas page: the same private view key or cookie as the monitor page. Without one of
      // them the page holds no rows at all.
      if (requestedSection === 'ideas') {
        return res.end(renderIdeasPage(ideas.read(), now(), {
          detail,
          viewKey: keyAccepted ? viewKey : null,
          q: url.searchParams.get('q') ?? '',
          category: url.searchParams.get('cat') ?? '',
          priority: url.searchParams.get('pri') ?? '',
          status: url.searchParams.get('st') ?? '',
        }));
      }
      const section = requestedSection === 'development' || requestedSection === 'updates' ? requestedSection : 'overview';
      const developmentStatus = section === 'overview' ? null : await development();
      const status = state();
      const inventory = status.online && componentReport && now() - componentReport.at <= 360_000
        ? componentReport : null;
      const selection = section === 'overview' ? catalogSelection(url) : null;
      const available = status.online && last.health.catalogEnabled === true && last.health.database === 'ready';
      if (!available) catalog.clear();
      const rows = selection && available ? catalog.read(selection) : null;
      const canAct = canManage && actionReady();
      const catalogRows = rows && { ...rows, rows: rows.rows.map(({ label, status: rowStatus, taskId, planId }) => ({
        label, status: rowStatus, kind: planId ? 'plan' : 'task',
        choice: canAct ? actions.offer(taskId, rowStatus, planId) : null,
      })) };
      return res.end(renderWorkspace(status, {
        section, developmentStatus, inventory, vpsCommit: /^[a-f0-9]{40}$/.test(vpsCommit ?? '') ? vpsCommit : null,
        selection, available, rows: catalogRows, managerAvailable: !!manager && !canManage, canManage,
        taskOutcome: canManage ? actions.status(url.searchParams.get('action')) : null,
        actionId: url.searchParams.get('action'),
      }));
    }
    const deviceRead = req.method === 'GET' && req.url === '/v1/device';
    const heartbeat = req.method === 'POST' && req.url === '/v1/heartbeat';
    const taskForm = req.method === 'POST' && url.pathname === '/';
    // Instinct's own report about the work it is doing. It is a separate credential and a
    // separate content type from the operator task form, and it only ever replaces the text
    // on one page.
    // The ideas sheet's rows, pushed by whoever wrote them. Same credential and same comparison as
    // the report below, its own document, and it only ever replaces the ideas page.
    if (taskForm && url.searchParams.get('ideas') === 'push') {
      if (!instinctAuthorized(req.headers.authorization, instinctTokenHash)) return send(401, { error: 'unauthorized' });
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return send(415, { error: 'invalid-content-type' });
      const chunks = [];
      let length = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        length += chunk.length;
        if (length > IDEAS_MAX_BODY) {
          res.setHeader('Connection', 'close');
          req.resume();
          return send(413, { error: 'payload-too-large' });
        }
        chunks.push(chunk);
      }
      if (!ideas.accept(Buffer.concat(chunks).toString('utf8'))) return send(400, { error: 'invalid-ideas-state' });
      return send(200, { accepted: true, rows: ideas.read()?.total ?? 0, at: now() });
    }
    if (taskForm && req.headers['content-type']?.split(';')[0] === 'application/json') {
      if (!instinctAuthorized(req.headers.authorization, instinctTokenHash)) return send(401, { error: 'unauthorized' });
      const chunks = [];
      let length = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        length += chunk.length;
        if (length > INSTINCT_MAX_BODY) {
          res.setHeader('Connection', 'close');
          req.resume();
          return send(413, { error: 'payload-too-large' });
        }
        chunks.push(chunk);
      }
      if (!instinct.accept(Buffer.concat(chunks).toString('utf8'))) return send(400, { error: 'invalid-instinct-state' });
      return send(200, { accepted: true, at: now() });
    }
    // He can close a card himself: the page posts this form, the card leaves the list at once,
    // and the action waits in memory for the owner of the real todo to read it.
    const closePath = url.pathname === '/v1/instinct/closed' || (url.pathname === '/' && url.searchParams.get('instinct') === 'closed');
    const queuePath = url.pathname === '/v1/instinct/actions' || (url.pathname === '/' && url.searchParams.get('instinct') === 'actions');
    // The view key, the view cookie, or the operator's own credential. Everything that writes from
    // the page needs one of them: the page itself is open to anyone with the link.
    const fromPage = (key) => canManage || viewAuthorized(key, instinctViewHash) ||
      viewCookieAuthorized(req.headers.cookie, instinctViewCookieHash);
    // His question, written on the private page and stored next to the closed-card state.
    if (req.method === 'POST' && url.pathname === '/' && url.searchParams.get('instinct') === 'ask') {
      if (req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') {
        return send(415, { error: 'invalid-content-type' });
      }
      const origin = req.headers.origin;
      if (origin && origin !== 'https://agents.drvotech.com') return send(403, { error: 'bad-origin' });
      const chunks = [];
      let length = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        length += chunk.length;
        if (length > 8192) {
          res.setHeader('Connection', 'close');
          req.resume();
          return send(413, { error: 'payload-too-large' });
        }
        chunks.push(chunk);
      }
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      const askedKey = form.get('k') ?? url.searchParams.get('k');
      if (!fromPage(askedKey)) return send(401, { error: 'unauthorized' });
      const result = instinct.ask(form.get('q') ?? '');
      res.writeHead(303, {
        Location: '/?section=instinct' +
          (viewAuthorized(askedKey, instinctViewHash) ? '&k=' + encodeURIComponent(askedKey) : '') +
          '&asked=' + (result.ok ? '1' : result.reason),
        'Cache-Control': 'no-store',
      });
      return res.end();
    }
    if (req.method === 'POST' && closePath) {
      if (req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') {
        return send(415, { error: 'invalid-content-type' });
      }
      // Closing a card is a write from the page, so it needs the same key or cookie as the ask box.
      const closeKey = url.searchParams.get('k');
      if (!fromPage(closeKey)) return send(401, { error: 'unauthorized' });
      const chunks = [];
      let length = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        length += chunk.length;
        if (length > 8192) {
          res.setHeader('Connection', 'close');
          req.resume();
          return send(413, { error: 'payload-too-large' });
        }
        chunks.push(chunk);
      }
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      instinct.dismiss(form.get('id') ?? '', form.get('title') ?? '');
      res.writeHead(303, {
        Location: '/?section=instinct' +
          (viewAuthorized(closeKey, instinctViewHash) ? '&k=' + encodeURIComponent(closeKey) : ''),
        'Cache-Control': 'no-store',
      });
      return res.end();
    }
    // The queue those actions land in, for the Instinct credential that owns the report.
    if (req.method === 'GET' && queuePath) {
      if (!instinctAuthorized(req.headers.authorization, instinctTokenHash)) return send(401, { error: 'unauthorized' });
      return send(200, { actions: instinct.actions(), at: now() });
    }
    if (!deviceRead && !heartbeat && !taskForm) return send(404, { error: 'not-found' });
    if (taskForm ? !canManage : !timingSafeEqual(auth, deviceRead ? reader : device)) {
      return send(401, { error: 'unauthorized' });
    }
    if (deviceRead) return send(200, state());
    if (taskForm && req.headers.origin !== 'https://agents.drvotech.com') {
      return send(403, { error: 'same-origin-required' });
    }
    const contentType = taskForm ? 'application/x-www-form-urlencoded' : 'application/json';
    if (req.headers['content-type']?.split(';')[0] !== contentType) return send(415, { error: 'invalid-content-type' });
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
      const raw = Buffer.concat(chunks).toString('utf8');
      if (taskForm) {
        if (!actionReady()) return send(409, { error: 'task-management-unavailable' });
        const form = new URLSearchParams(raw);
        if (!form.has('choice') || !form.has('operation') ||
            form.size !== (form.has('prerequisite') ? 3 : 2)) return send(400, { error: 'invalid-action' });
        const operation = form.get('operation');
        const id = actions.enqueue(form.get('choice'), operation, form.get('prerequisite'));
        if (!id) return send(409, { error: 'action-expired-or-in-progress' });
        const view = operation === 'apply-plan' ? 'plans' : 'tasks';
        res.writeHead(303, { Location: '/?view=' + view + '&action=' + id, 'Cache-Control': 'no-store' });
        return res.end();
      }
      const health = JSON.parse(raw);
      if (Object.keys(health ?? {}).length === 1 && Object.hasOwn(health, 'componentReport')) {
        if (!state().online || last.health.catalogEnabled !== true || requestedReportAt === null ||
            now() - requestedReportAt > 90_000 || !isComponentReport(health.componentReport)) {
          return send(400, { error: 'invalid-component-report' });
        }
        requestedReportAt = null;
        componentReport = { at: now(), components: health.componentReport };
        return send(200, { accepted: true });
      }
      if (Object.keys(health ?? {}).length === 1 && Object.hasOwn(health, 'taskActionReply')) {
        if (!actions.acknowledge(health.taskActionReply)) return send(400, { error: 'invalid-task-action-reply' });
        catalog.clear();
        return send(200, { accepted: true });
      }
      if (Object.keys(health ?? {}).length === 1 && Object.hasOwn(health, 'catalogReply')) {
        if (!state().online || last.health.catalogEnabled !== true || !catalog.reply(health.catalogReply)) {
          return send(400, { error: 'invalid-catalog-reply' });
        }
        return send(200, { accepted: true });
      }
      if (!isHeartbeat(health)) return send(400, { error: 'invalid-heartbeat' });
      if (!state().online || health.catalogEnabled !== true || health.database !== 'ready' ||
          health.taskActionsEnabled !== last?.health.taskActionsEnabled) catalog.clear();
      if (!state().online || health.catalogEnabled !== true) {
        componentReport = null;
        requestedReportAt = null;
      }
      last = { at: now(), health };
      const acceptsActions = manager && actionReady();
      if (!acceptsActions) actions.cancelPending();
      const action = acceptsActions ? actions.dispatch() : undefined;
      if (action) return send(200, { accepted: true, taskAction: action });
      const request = health.catalogEnabled && health.database === 'ready' ? catalog.next() : undefined;
      if (request) return send(200, { accepted: true, catalogRequest: request });
      if (health.catalogEnabled === true && (!componentReport || now() - componentReport.at >= 120_000) &&
          (requestedReportAt === null || now() - requestedReportAt >= 60_000)) {
        requestedReportAt = now();
        return send(200, { accepted: true, componentReportRequested: true });
      }
      return send(200, { accepted: true });
    } catch {
      if (!res.destroyed && !res.headersSent) send(400, { error: 'invalid-heartbeat' });
    }
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  let vpsCommit = null;
  try {
    const head = readFileSync(new URL('../.git/HEAD', import.meta.url), 'utf8').trim();
    vpsCommit = head === 'ref: refs/heads/main'
      ? readFileSync(new URL('../.git/refs/heads/main', import.meta.url), 'utf8').trim() : head;
  } catch { /* A packaged runtime may not have checkout metadata. */ }
  const server = createControlPlane({
    vpsCommit, githubReadToken: process.env.DRVO_GITHUB_READ_TOKEN || undefined,
    deviceId: process.env.DRVO_DEVICE_ID,
    deviceToken: process.env.DRVO_DEVICE_TOKEN,
    viewToken: process.env.DRVO_VIEW_TOKEN,
    managerToken: process.env.DRVO_MANAGER_TOKEN || undefined,
    instinctStatePath: process.env.DRVO_INSTINCT_STATE || '/var/lib/drvo-central/instinct-closed.json',
    ideasStatePath: process.env.DRVO_IDEAS_STATE || '/var/lib/drvo-central/ideas.json',
  });
  server.listen(Number(process.env.DRVO_CENTRAL_PORT ?? 47421), '127.0.0.1');
}
