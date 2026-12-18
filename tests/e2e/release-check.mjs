// Isolated release verification: fresh Chromium profile, extension loaded from the EXTRACTED
// release zip, launcher URL opened exactly as desktop/DRVO-Workspace.cmd passes it (--app=...),
// persistence across two browser restarts, and resource measurements.
// The .cmd itself is Windows-only; here its arguments are parsed and replayed verbatim.
import { chromium } from 'playwright';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRelease } from '../../tools/build-release.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const evidenceDir = path.join(root, 'docs', 'evidence', 'release');
const results = [];
const assert = (c, m) => { if (!c) throw new Error(`Assertion failed: ${m}`); };
async function t(name, fn) {
  try { const evidence = await fn(); results.push({ name, pass: true, evidence }); console.log(`PASS  ${name}`); }
  catch (e) { results.push({ name, pass: false, error: String(e.stack || e) }); console.log(`FAIL  ${name}\n      ${e.message}`); }
}

const rel = buildRelease();
const work = await mkdtemp(path.join(tmpdir(), 'drvo-release-'));
const extracted = path.join(work, 'extracted');
await mkdir(extracted);
const windows = process.platform === 'win32';
execFileSync(windows ? 'tar.exe' : 'unzip', windows ? ['-xf', rel.zipPath, '-C', extracted] : ['-q', rel.zipPath, '-d', extracted]);
const extDir = path.join(extracted, rel.name);
const profile = path.join(work, 'profile');
await mkdir(evidenceDir, { recursive: true });

const launcher = await readFile(path.join(extDir, 'desktop', 'DRVO-Workspace.cmd'), 'utf8');
const extIdFromLauncher = launcher.match(/set "EXT_ID=([a-p]{32})"/)[1];
const appArg = launcher.match(/--app="([^"]+)"/)[1].replace('%EXT_ID%', extIdFromLauncher);

const launch = (extra = []) => chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true, viewport: { width: 1440, height: 950 },
  args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, ...extra],
});
// Launcher replay, as on Windows with Chrome already running: browser A runs with the extension;
// then a SECOND Chrome invocation receives exactly the launcher's argument (--app=...) and hands it
// to A through Chrome's process singleton (headed mode on a virtual display; headless Chrome has no
// singleton). A DevTools port on A exists only in this harness and is used to observe and drive it.
let xvfb = null;
const openBrowsers = new Set();
async function ensureDisplay() {
  if (process.platform !== 'linux' || process.env.DISPLAY) return;
  const display = ':97';
  xvfb = spawn('Xvfb', [display, '-screen', '0', '1440x950x24'], { stdio: 'ignore' });
  process.env.DISPLAY = display;
  const socket = `/tmp/.X11-unix/X${display.slice(1)}`;
  for (let i = 0; i < 100 && !existsSync(socket); i++) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 300));
}
async function launchApp() {
  await ensureDisplay();
  const common = ['--no-sandbox', '--no-first-run', '--no-default-browser-check', '--disable-dev-shm-usage', `--user-data-dir=${profile}`];
  const child = spawn(chromium.executablePath(), [...common, `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, '--remote-debugging-port=0', '--window-size=1440,950'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const to = setTimeout(() => reject(new Error('DevTools endpoint not announced')), 30000);
    child.stderr.on('data', (d) => { buf += d; const m = buf.match(/DevTools listening on (ws:\/\/\S+)/); if (m) { clearTimeout(to); resolve(m[1]); } });
    child.on('exit', (c) => reject(new Error(`chromium exited ${c}: ${buf.trim().split(/\r?\n/).slice(-5).join(' | ')}`)));
  });
  const base = new URL(wsUrl).host;
  const targets = async () => (await fetch(`http://${base}/json/list`)).json();
  for (let i = 0; i < 100; i++) { if ((await targets()).some((x) => x.url.startsWith(`chrome-extension://${extIdFromLauncher}/`))) break; await new Promise((r) => setTimeout(r, 150)); }
  // the launcher's own invocation (only --app; the user-data-dir stands in for "your default profile")
  const launcherRun = spawn(chromium.executablePath(), ['--no-sandbox', `--user-data-dir=${profile}`, `--app=${appArg}`], { stdio: 'ignore' });
  const launcherExit = await new Promise((r) => { launcherRun.on('exit', r); setTimeout(() => r('timeout'), 15000); });
  let target = null;
  for (let i = 0; i < 100 && !target; i++) { target = (await targets()).find((x) => x.type === 'page' && x.url === appArg); if (!target) await new Promise((r) => setTimeout(r, 150)); }
  assert(launcherExit === 0, `launcher invocation handed off and exited cleanly (exit ${launcherExit})`);
  assert(target, `launcher window with ${appArg} opened in the running browser`);
  const page = await cdpPage(target.webSocketDebuggerUrl);
  // Orchestration controls live in the collapsed Advanced Workspace: open it for the checks below.
  for (let i = 0; i < 40; i++) { if (await page.evaluate(`!!document.getElementById('advanced-workspace')`).catch(() => false)) break; await new Promise((r) => setTimeout(r, 150)); }
  await page.evaluate(`document.getElementById('workspace-advanced')?.click()`);
  await page.evaluate(`document.getElementById('advanced-workspace')?.setAttribute('open', '')`);
  page.launcherExit = launcherExit;
  page.close = async () => {
    openBrowsers.delete(page.close);
    if (child.exitCode !== null) return;
    await new Promise((resolve) => {
      const timer = setTimeout(() => child.kill(), 8000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      void page.send('Browser.close');
    });
    page.ws.close();
  };
  openBrowsers.add(page.close);
  return page;
}

async function cdpPage(url) {
  const ws = new WebSocket(url);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const send = (method, params = {}) => new Promise((resolve) => { const i = ++id; pending.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression: `(async () => (${expression}))()`, awaitPromise: true, returnByValue: true });
    if (r.error) throw new Error(`CDP ${r.error.message}`);
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || 'evaluate failed');
    return r.result?.result?.value;
  };
  const waitFor = async (expression, ms = 30000) => {
    const t0 = Date.now();
    let last = null;
    while (Date.now() - t0 < ms) { try { if (await evaluate(expression)) return true; } catch (e) { last = e; } await new Promise((r) => setTimeout(r, 100)); }
    const diag = await evaluate(`({ href: location.href, ready: document.readyState, body: document.body && document.body.className, title: document.title })`).catch((e) => String(e));
    throw new Error(`timeout waiting for ${expression} (last error: ${last && last.message}; page: ${JSON.stringify(diag)})`);
  };
  const screenshot = async (file) => {
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 950, deviceScaleFactor: 1, mobile: false });
    const r = await send('Page.captureScreenshot', { format: 'png' });
    await writeFile(file, Buffer.from(r.result.data, 'base64'));
  };
  return { ws, send, evaluate, waitFor, screenshot };
}

const swId = async (ctx) => { let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent('serviceworker'); return new URL(sw.url()).host; };
const appPage = async (ctx) => {
  const found = () => ctx.pages().find((p) => p.url() === appArg);
  for (let i = 0; i < 100 && !found(); i++) await new Promise((r) => setTimeout(r, 100));
  const p = found();
  assert(p, `launcher window with ${appArg} opened (pages: ${ctx.pages().map((x) => x.url())})`);
  await p.waitForSelector('[data-testid=orchestration]', { state: 'visible' });
  return p;
};

let ctx;
await t('Release contents are runtime-only and complete', async () => {
  const list = execFileSync(windows ? 'tar.exe' : 'unzip', [windows ? '-tf' : '-Z1', rel.zipPath]).toString().trim().split(/\r?\n/);
  assert(!list.some((f) => /\/(tests|tools|docs)\/|package\.json|node_modules|\.test\./.test(f)), 'no dev artefacts');
  for (const need of ['manifest.json', 'src/background/service-worker.js', 'src/ui/sidepanel.html', 'desktop/DRVO-Workspace.cmd', 'desktop/Open-Extension-Setup.cmd', 'config/agents.seed.json', 'INSTALL.txt'])
    assert(list.includes(`${rel.name}/${need}`), `zip contains ${need}`);
  return { files: list.length, zipBytes: rel.zipBytes, unpackedBytes: rel.bytes };
});

await t('Release channel: no mock-page target or 127.0.0.1 permission ships', async () => {
  const man = JSON.parse(await readFile(path.join(extDir, 'manifest.json'), 'utf8'));
  const all = JSON.stringify([man.host_permissions, man.optional_host_permissions || []]);
  assert(!/127\.0\.0\.1|localhost/.test(all), `release permissions ${all}`);
  assert(man.host_permissions.includes('https://chatgpt.com/*'), 'chatgpt.com access present');
  assert(!man.permissions.includes('tabs'), 'no tabs permission');
  const info = await readFile(path.join(extDir, 'src', 'build-info.js'), 'utf8');
  assert(/CHANNEL = 'release'/.test(info), 'release channel');
  return { host_permissions: man.host_permissions, permissions: man.permissions };
});

await t('Extension from the extracted zip loads with the fixed id used by the launcher', async () => {
  ctx = await launch();
  const id = await swId(ctx);
  assert(id === extIdFromLauncher, `${id} vs ${extIdFromLauncher}`);
  assert(!/--user-data-dir|--load-extension|--remote-debugging|--disable/.test(launcher), 'launcher uses only --app on the existing profile');
  await ctx.close();
  return { extensionId: id, launcherArgs: `--app=${appArg}` };
});

// Production ships an empty seed registry. Populate only disposable test profiles.
const fixtureAgents = [
  {id:'release-fixture-one',name:'DRVO Test Agent',project:'Default',targetId:'chatgpt',environment:'Test',conversationId:'00000000-0000-4000-8000-000000000001',conversationUrl:'https://chatgpt.com/c/00000000-0000-4000-8000-000000000001',tabId:null,connection:'unknown',review:null},
  {id:'release-fixture-two',name:'DRVO Project Test Agent',project:'Default',targetId:'chatgpt',environment:'Test',conversationId:'00000000-0000-4000-8000-000000000002',conversationUrl:'https://chatgpt.com/c/00000000-0000-4000-8000-000000000002',tabId:null,connection:'unknown',review:null},
];
const seedFixture = `chrome.storage.local.get('profileInstanceId').then(s=>chrome.storage.local.set({agents:${JSON.stringify(fixtureAgents)}.map(a=>({...a,profileInstanceId:s.profileInstanceId,createdAt:Date.now(),lastLiveSubmitAt:null,source:'test-fixture'})),seedApplied:${JSON.stringify(fixtureAgents.map(a=>a.conversationUrl))}}))`;
await t('Launcher URL opens the workspace window; state set there persists across a restart', async () => {
  let ws = await launchApp();
  await ws.waitFor(`!!document.querySelector('[data-testid=orchestration]') && document.body.classList.contains('workspace')`);
  await ws.evaluate(seedFixture);
  await ws.waitFor(`[...document.querySelectorAll('[data-testid=agent]')].some((e) => e.textContent.includes('DRVO Test Agent'))`);
  // The workspace wires its controls during initWorkspaceUI, after the first agent render:
  // wait for the run-state pill (set by the first workspace render) before clicking anything.
  await ws.waitFor(`document.querySelector('[data-testid=orch-run]').textContent.length > 0`);
  await ws.evaluate(`document.querySelector('[data-testid=orch-load-demo]').click()`);
  await ws.waitFor(`document.querySelectorAll('[data-testid=orch-project][data-project-id^="demo-"]').length === 2`);
  await ws.evaluate(`(() => { const c = document.querySelector('[data-testid=live-enabled]'); c.click(); return true; })()`);
  await ws.waitFor(`chrome.storage.local.get('settings').then((s) => s.settings.liveEnabled === true)`);
  const first = await ws.evaluate(`chrome.storage.local.get(null)`);
  await ws.screenshot(path.join(evidenceDir, 'release-workspace-window.png'));
  await ws.close();

  ws = await launchApp();
  await ws.waitFor(`document.querySelectorAll('[data-testid=orch-project][data-project-id^="demo-"]').length === 2`);
  const s = await ws.evaluate(`chrome.storage.local.get(null)`);
  assert(s.settings.liveEnabled === true, 'settings persisted');
  assert(s.agents.length === first.agents.length && s.agents.filter((a) => a.name === 'DRVO Test Agent').length === 1, 'synthetic agent persisted exactly once');
  assert(Object.keys(s['orchestrator.v2'].projects).filter((p) => p.startsWith('demo-')).length === 2, 'orchestration checkpoint persisted');
  assert(['idle', 'paused', 'stopped'].includes(s['orchestrator.v2'].run), 'no run auto-resumed');
  await ws.send('HeapProfiler.collectGarbage');
  await ws.send('Performance.enable');
  const metrics = Object.fromEntries((await ws.send('Performance.getMetrics')).result.metrics.map((x) => [x.name, x.value]));
  const bytes = await ws.evaluate(`chrome.storage.local.getBytesInUse(null)`);
  const capMock = await ws.evaluate(`[...document.querySelectorAll('[data-testid=cap-cell][data-adapter="mock-page"]')].map((e) => e.dataset.available)`);
  assert(capMock.length && capMock.every((v) => v === 'false'), 'mock-page adapter shown as unavailable in the release');
  // reset the live toggle and delete the demo before leaving
  await ws.evaluate(`document.querySelector('[data-testid=live-enabled]').click()`);
  await ws.evaluate(`document.querySelector('[data-testid=orch-delete-demo]').click()`);
  await ws.waitFor(`document.querySelectorAll('[data-testid=orch-project][data-project-id^="demo-"]').length === 0`);
  await ws.close();
  return { launcherArg: `--app=${appArg}`, launcherHandoffExit: ws.launcherExit, persisted: ['settings.liveEnabled', 'synthetic agent registry', 'orchestrator.v2'], workspaceHeapMB: +(metrics.JSHeapUsedSize / 1048576).toFixed(2), workspaceDomNodes: metrics.Nodes, storageBytes: bytes };
});
for (const close of openBrowsers) await close();

await t('Crash recovery: a send interrupted by a browser restart becomes needs-review, never a resend', async () => {
  let ws = await launchApp();
  await ws.waitFor(`chrome.storage.local.get('agents').then((s) => (s.agents || []).some((a) => a.name === 'DRVO Test Agent'))`);
  const agentId = await ws.evaluate(`chrome.storage.local.get('agents').then((s) => s.agents.find((a) => a.name === 'DRVO Test Agent').id)`);
  // simulate a crash after the in-flight marker was written (i.e. after the point of no return)
  await ws.evaluate(`chrome.storage.local.set({ inflight: { ['${agentId}']: { at: Date.now(), conversationUrl: 'https://chatgpt.com/c/00000000-0000-4000-8000-000000000001' } } })`);
  await ws.close();
  ws = await launchApp();
  await ws.waitFor(`chrome.storage.local.get(['agents','inflight']).then((s) => !!s.agents.find((a) => a.id === '${agentId}').review && Object.keys(s.inflight || {}).length === 0)`);
  const s = await ws.evaluate(`chrome.storage.local.get(['agents','log'])`);
  const a = s.agents.find((x) => x.id === agentId);
  assert(/restarted during a submission/i.test(a.review.reason), a.review.reason);
  assert(s.log.some((e) => e.event === 'submission.unknown'), 'logged as unknown outcome');
  assert(!s.log.some((e) => e.event === 'submission.attempted' && e.t > a.review.at), 'nothing was re-sent');
  const blocked = await ws.evaluate(`chrome.runtime.sendMessage({ type: 'send', agentId: '${agentId}', command: 'x', liveConfirmed: true })`);
  assert(blocked.data.code === 'needs-review', `send blocked until acknowledged: ${JSON.stringify(blocked)}`);
  await ws.evaluate(`chrome.runtime.sendMessage({ type: 'acknowledgeReview', agentId: '${agentId}' })`);
  await ws.close();
  return { review: a.review.reason, blockedCode: blocked.data.code };
});
for (const close of openBrowsers) await close();

await t('Upgrade from the installed 0.1.0 folder and rollback: same id, data kept both ways (Chrome "Load unpacked" API)', async () => {
  const prev = path.join(root, 'release', 'DRVO-Agent-Control-0.1.0');
  if (!existsSync(prev)) return { skipped: 'release/DRVO-Agent-Control-0.1.0 not present' };
  const prof = await mkdtemp(path.join(tmpdir(), 'drvo-upgrade-'));
  const child = spawn(chromium.executablePath(), ['--headless=new', '--no-sandbox', `--user-data-dir=${prof}`, '--enable-unsafe-extension-debugging', '--remote-debugging-port=0', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  try {
    const wsUrl = await new Promise((res, rej) => { let b = ''; const to = setTimeout(() => rej(new Error('no DevTools endpoint')), 30000); child.stderr.on('data', (d) => { b += d; const m = b.match(/DevTools listening on (ws:\/\/\S+)/); if (m) { clearTimeout(to); res(m[1]); } }); });
    const sock = new WebSocket(wsUrl);
    await new Promise((r) => { sock.onopen = r; });
    let n = 0; const pend = new Map();
    sock.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
    const send = (method, params = {}, sessionId) => new Promise((r) => { const id = ++n; pend.set(id, r); sock.send(JSON.stringify({ id, method, params, sessionId })); });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const evalExt = async (id, expr) => {
      const tg = await send('Target.createTarget', { url: `chrome-extension://${id}/src/ui/sidepanel.html` });
      const at = await send('Target.attachToTarget', { targetId: tg.result.targetId, flatten: true });
      await sleep(1500);
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, at.result.sessionId);
      await send('Target.closeTarget', { targetId: tg.result.targetId });
      if(r.error||r.result?.exceptionDetails) throw new Error('Fixture evaluation failed: '+JSON.stringify(r.error||r.result.exceptionDetails));
      return r.result?.result?.value;
    };
    const load = async (dir) => { const r = await send('Extensions.loadUnpacked', { path: dir }); assert(r.result?.id, JSON.stringify(r)); await sleep(1500); return r.result.id; };
    const id = await load(prev);
    assert(id === extIdFromLauncher, 'same id');
    assert(await evalExt(id, 'chrome.runtime.getManifest().version') === '0.1.0', 'old version running');
    await evalExt(id, seedFixture);
    await evalExt(id, `chrome.storage.local.get('settings').then((s) => chrome.storage.local.set({ upgradeProbe: 'from-0.1.0', settings: { ...(s.settings || {}), liveEnabled: true } }))`);
    assert(await load(extDir) === id, 'upgrade keeps the id');
    const up = await evalExt(id, `chrome.runtime.sendMessage({ type: 'createProject', name: 'Upgrade test' }).then(() => new Promise((r) => setTimeout(r, 500))).then(() => chrome.storage.local.get(null)).then((s) => ({ v: chrome.runtime.getManifest().version, probe: s.upgradeProbe, live: s.settings.liveEnabled, agents: s.agents.map((a) => a.name), projects: Object.keys(s['orchestrator.v2'].projects).length }))`);
    assert(up.live === false, 'live submissions switched OFF by the upgrade (were ON in 0.1.0)');
    assert(up.v === rel.name.split('-').pop() && up.probe === 'from-0.1.0' && up.agents.filter((n) => n === 'DRVO Test Agent').length === 1 && up.agents.includes('DRVO Project Test Agent') && up.projects === 1, `upgrade: existing agent kept once, test registry preserved: ${JSON.stringify(up)}`);
    assert(await load(prev) === id, 'rollback keeps the id');
    const back = await evalExt(id, `chrome.storage.local.get(null).then((s) => ({ v: chrome.runtime.getManifest().version, probe: s.upgradeProbe, agentsShown: document.querySelectorAll('[data-testid=agent]').length }))`);
    assert(back.v === '0.1.0' && back.probe === 'from-0.1.0' && back.agentsShown >= 1, `rollback ${JSON.stringify(back)}`);
    await load(extDir);
    const again = await evalExt(id, `chrome.runtime.sendMessage({ type: 'orchStatus' }).then((r) => Object.values(r.data.projects).map((p) => p.name))`);
    assert(again.includes('Upgrade test'), `re-upgrade keeps Phase 02 data: ${again}`);
    sock.close();
    return { id, upgrade: up, rollback: back, reupgradeProjects: again };
  } finally { child.kill(); await rm(prof, { recursive: true, force: true }).catch(() => {}); }
});

await t('Upgrade from the previous release and rollback: same id; agents, settings and Auto Continue configuration kept both ways; no run resumes', async () => {
  const curVer = rel.name.split('-').pop();
  const buildDir = path.join(root, 'build');
  const prevVer = (existsSync(buildDir) ? readdirSync(buildDir) : [])
    .map((d) => d.match(/^DRVO-Agent-Control-(\d+\.\d+\.\d+)$/)?.[1])
    .filter((v) => v && v !== curVer)
    .sort()
    .pop();
  const prev = prevVer ? path.join(buildDir, `DRVO-Agent-Control-${prevVer}`) : null;
  if (!prev) return { skipped: 'no prior release folder present' };
  const prof = await mkdtemp(path.join(tmpdir(), 'drvo-upgrade-024-'));
  const child = spawn(chromium.executablePath(), ['--headless=new', '--no-sandbox', `--user-data-dir=${prof}`, '--enable-unsafe-extension-debugging', '--remote-debugging-port=0', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  try {
    const wsUrl = await new Promise((res, rej) => { let b = ''; const to = setTimeout(() => rej(new Error('no DevTools endpoint')), 30000); child.stderr.on('data', (d) => { b += d; const m = b.match(/DevTools listening on (ws:\/\/\S+)/); if (m) { clearTimeout(to); res(m[1]); } }); });
    const sock = new WebSocket(wsUrl);
    await new Promise((r) => { sock.onopen = r; });
    let n = 0; const pend = new Map();
    sock.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
    const send = (method, params = {}, sessionId) => new Promise((r) => { const id = ++n; pend.set(id, r); sock.send(JSON.stringify({ id, method, params, sessionId })); });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const evalExt = async (id, expr) => {
      const tg = await send('Target.createTarget', { url: `chrome-extension://${id}/src/ui/sidepanel.html` });
      const at = await send('Target.attachToTarget', { targetId: tg.result.targetId, flatten: true });
      await sleep(1500);
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, at.result.sessionId);
      await send('Target.closeTarget', { targetId: tg.result.targetId });
      if(r.error||r.result?.exceptionDetails) throw new Error('Fixture evaluation failed: '+JSON.stringify(r.error||r.result.exceptionDetails));
      return r.result?.result?.value;
    };
    const load = async (dir) => { const r = await send('Extensions.loadUnpacked', { path: dir }); assert(r.result?.id, JSON.stringify(r)); await sleep(1500); return r.result.id; };
    const id = await load(prev);
    assert(id === extIdFromLauncher, 'same id');
    await evalExt(id, seedFixture);
    const before = await evalExt(id, `chrome.storage.local.get('settings').then((s) => chrome.storage.local.set({ upgradeProbe: 'from-${prevVer}', settings: { ...(s.settings || {}), liveEnabled: true } })).then(() => chrome.storage.local.get(null)).then((s) => ({ v: chrome.runtime.getManifest().version, agents: s.agents.map((a) => a.id) }))`);
    assert(before.v === prevVer && before.agents.length === 2, JSON.stringify(before));
    assert(await load(extDir) === id, 'upgrade keeps the id');
    const up = await evalExt(id, `chrome.storage.local.get(null).then(async (s) => {
      const agent = s.agents.find((a) => a.name === 'DRVO Project Test Agent');
      const fresh = (await chrome.runtime.sendMessage({ type: 'acStatus' })).data;
      await chrome.runtime.sendMessage({ type: 'acConfig', agentId: agent.id, patch: { enabled: true, maxCycles: 3 } });
      const st = (await chrome.runtime.sendMessage({ type: 'acStatus' })).data;
      return { v: chrome.runtime.getManifest().version, probe: s.upgradeProbe, live: s.settings.liveEnabled, agents: s.agents.map((a) => a.id), freshEnabled: Object.values(fresh.config).some((c) => c.enabled), ac: st.config[agent.id], agentId: agent.id };
    })`);
    assert(up.v === rel.name.split('-').pop() && up.probe === `from-${prevVer}` && up.live === false, `upgrade ${JSON.stringify(up)}`);
    assert(JSON.stringify(up.agents) === JSON.stringify(before.agents), 'same agents and ids');
    assert(up.freshEnabled === false, 'Auto Continue is disabled by default after the upgrade');
    assert(up.ac.enabled === true && up.ac.prompt === 'كمل تنفيذ' && up.ac.maxCycles === 3, JSON.stringify(up.ac));
    assert(await load(prev) === id, 'rollback keeps the id');
    const back = await evalExt(id, `chrome.storage.local.get(null).then((s) => ({ v: chrome.runtime.getManifest().version, probe: s.upgradeProbe, agents: s.agents.map((a) => a.id), acKept: !!s.autoContinue, agentsShown: document.querySelectorAll('[data-testid=agent]').length }))`);
    assert(back.v === prevVer && back.probe === `from-${prevVer}` && JSON.stringify(back.agents) === JSON.stringify(before.agents) && back.acKept && back.agentsShown === 2, `rollback ${JSON.stringify(back)}`);
    await load(extDir);
    const again = await evalExt(id, `chrome.runtime.sendMessage({ type: 'acStatus' }).then((r) => ({ cfg: r.data.config[${JSON.stringify(up.agentId)}], active: Object.values(r.data.runs).filter((x) => ['running', 'paused'].includes(x.status)).length }))`);
    assert(again.cfg?.enabled === true && again.cfg.maxCycles === 3 && again.active === 0, `re-upgrade ${JSON.stringify(again)}`);
    sock.close();
    return { id, upgrade: up, rollback: back, reupgrade: again };
  } finally { child.kill(); await rm(prof, { recursive: true, force: true }).catch(() => {}); }
});

await rm(work, { recursive: true, force: true });
if (xvfb) xvfb.kill();
const summary = { ranAt: new Date().toISOString(), release: { name: rel.name, files: rel.files, unpackedBytes: rel.bytes, zipBytes: rel.zipBytes }, passed: results.filter((r) => r.pass).length, failed: results.filter((r) => !r.pass).length, results };
await writeFile(path.join(evidenceDir, 'release-check.json'), JSON.stringify(summary, null, 2));
console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
process.exit(summary.failed ? 1 : 0);
