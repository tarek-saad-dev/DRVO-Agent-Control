// Isolated verification of the stable-folder deployment (tools/deploy.mjs + src/lib/updater.js)
// in a real Chromium with Developer mode on (as in the user's Chrome), loaded via Chrome's own
// "Load unpacked" API (CDP Extensions.loadUnpacked). NOT equivalent to the user's installed profile.
//
//   1  first install into installed/ (rollback target recorded: 0.1.0) → Load unpacked once
//   2  upgrade: deploy a newer release → DRVO verifies files and the operator reloads → data kept, live OFF, health OK
//   3  partial deployment (manifest changed without a matching record) → refused, running version unchanged
//   4  rollback → previous version, data kept
//   5  rollback to 0.1.0 (no self-update code) → applied by the running version → 0.1.0 runs with the data
//   6  roll forward from 0.1.0 (which has no self-update code) → not applied automatically; one Chrome restart applies it
import { chromium } from 'playwright';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, cp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, readdirSync, statSync } from 'node:fs';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Deployer } from '../../tools/deploy.mjs';
import { signRelease, stageSignedRelease } from '../../tools/signed-release.mjs';
import { buildRelease } from '../../tools/build-release.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CUR = JSON.parse(readFileSync(path.join(root, 'manifest.json'), 'utf8')).version;
const [major, minor, patch] = CUR.split('.').map(Number);
const NEXT = [major, minor, patch + 1].join('.');
const PARTIAL = [major, minor, patch + 2].join('.');
const evidenceDir = path.join(root, 'docs/evidence/deploy');
await mkdir(evidenceDir, { recursive: true });
const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error(`assert: ${m}`); };
const sha = (b) => createHash('sha256').update(b).digest('hex');

// ---- isolated repo root with the real releases (+ a synthetic newer one) ----
const work = await mkdtemp(path.join(tmpdir(), 'drvo-deploycheck-'));
await mkdir(path.join(work, 'release'), { recursive: true });
const built = buildRelease({ outDir: path.join(work, 'build') });
const sums = readFileSync(path.join(work, 'build/SHA256SUMS.txt'), 'utf8').split('\n');
if (!existsSync(path.join(root, 'release', 'DRVO-Agent-Control-0.1.0'))) throw new Error('production release 0.1.0 missing — keep the rollback release in release/');
for (const v of ['0.1.0', CUR]) {
  const from = v === CUR ? built.dest : path.join(root, 'release', `DRVO-Agent-Control-${v}`);
  await cp(from, path.join(work, 'release', `DRVO-Agent-Control-${v}`), { recursive: true });
}
writeFileSync(path.join(work, 'release/SHA256SUMS.txt'), sums.filter((l) => l.includes(`DRVO-Agent-Control-${CUR}/`)).join('\n') + '\n');
const publisher = path.join(work, 'publisher');
mkdirSync(path.join(publisher, 'release'), { recursive: true });
{ // synthetic NEXT = CUR with a new version and one extra file, with proper checksum lines
  const dir = path.join(publisher, 'release', `DRVO-Agent-Control-${NEXT}`);
  await cp(path.join(work, 'release', `DRVO-Agent-Control-${CUR}`), dir, { recursive: true });
  const m = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8')); m.version = NEXT;
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m, null, 2) + '\n');
  writeFileSync(path.join(dir, 'src/upgrade-marker.txt'), `deployed ${NEXT}\n`);
  const walk = (d, b = d, o = []) => { for (const e of readdirSync(d)) { const p = path.join(d, e); statSync(p).isDirectory() ? walk(p, b, o) : o.push(path.relative(b, p).split(path.sep).join('/')); } return o; };
  appendFileSync(path.join(publisher, 'release/SHA256SUMS.txt'), walk(dir).map((f) => `${sha(readFileSync(path.join(dir, f)))}  DRVO-Agent-Control-${NEXT}/${f}`).join('\n') + '\n');
}
const d = new Deployer(work);

// ---- headful Chromium (virtual display), Developer mode ON, Chrome's own Load unpacked API ----
let xvfb = null;
if (process.platform === 'linux' && !process.env.DISPLAY) { xvfb = spawn('Xvfb', [':93', '-screen', '0', '1280x900x24'], { stdio: 'ignore' }); process.env.DISPLAY = ':93'; await sleep(800); }
const prof = await mkdtemp(path.join(tmpdir(), 'drvo-deploycheck-prof-'));
await mkdir(path.join(prof, 'Default'), { recursive: true });
await writeFile(path.join(prof, 'Default', 'Preferences'), JSON.stringify({ extensions: { ui: { developer_mode: true } } }));
let child, sock, n = 0; const pend = new Map();
async function startBrowser() {
  child = spawn(chromium.executablePath(), ['--no-sandbox', '--no-first-run', `--user-data-dir=${prof}`, '--enable-unsafe-extension-debugging', '--remote-debugging-port=0', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((res, rej) => { let b = ''; const to = setTimeout(() => rej(new Error('no DevTools endpoint')), 30000); child.stderr.on('data', (x) => { b += x; const m = b.match(/DevTools listening on (ws:\/\/\S+)/); if (m) { clearTimeout(to); res(m[1]); } }); });
  sock = new WebSocket(wsUrl);
  await new Promise((r) => { sock.onopen = r; });
  sock.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
}
async function stopBrowser() {
  if (child.exitCode !== null) return;
  const done = new Promise((resolve) => {
    const timer = setTimeout(() => child.kill(), 8000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
  void send('Browser.close');
  await done;
  sock.close();
}
await startBrowser();
const send = (method, params = {}, sessionId) => new Promise((r) => { const id = ++n; pend.set(id, r); sock.send(JSON.stringify({ id, method, params, sessionId })); });
const ID = 'eonbilgoipcmbfneflamndjcbifckpmc';
/** Open a DRVO page (this also makes the UI ask for an update check), evaluate, close. */
async function page(expr, waitMs = 1500) {
  const t = await send('Target.createTarget', { url: `chrome-extension://${ID}/src/ui/sidepanel.html` });
  const a = await send('Target.attachToTarget', { targetId: t.result.targetId, flatten: true });
  await sleep(waitMs);
  // the extension may reload itself while a page waits for an answer: never wait forever
  const r = await Promise.race([send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, a.result.sessionId), sleep(8000).then(() => ({ result: { result: { value: { timeout: true } } } }))]);
  await Promise.race([send('Target.closeTarget', { targetId: t.result.targetId }), sleep(3000)]);
  if (r.result?.exceptionDetails) return { error: r.result.exceptionDetails.exception?.description?.slice(0, 160) };
  return r.result?.result?.value;
}
const running = () => page('chrome.runtime.getManifest().version').catch(() => null);
async function waitVersion(v, timeoutMs = 30000) {
  const end = Date.now() + timeoutMs; let last;
  while (Date.now() < end) { last = await running(); if (last === v) return Date.now(); await sleep(1500); }
  throw new Error(`version ${v} not running (last: ${JSON.stringify(last)})`);
}
const msg = (type, payload = {}) => page(`chrome.runtime.sendMessage(${JSON.stringify({ type, ...payload })})`, 1200);

async function loadFolder(version) {
  const result = await send('Extensions.loadUnpacked', { path: d.installed });
  assert(result.result?.id === ID, 'explicit load preserves the extension ID');
  await waitVersion(version);
}

async function verifiedReload(version) {
  const before = await msg('checkUpdate');
  assert(before?.data?.state === 'reload-required' && before.data.deployed === version, JSON.stringify(before));
  assert(await running() === before.data.running, 'check does not unload the running extension');
  await loadFolder(version);
}

async function t(name, fn) {
  const started = Date.now();
  try { const evidence = await fn(); results.push({ name, pass: true, ms: Date.now() - started, evidence }); console.log(`PASS  ${name}`); }
  catch (e) { results.push({ name, pass: false, ms: Date.now() - started, error: String(e.stack || e) }); console.log(`FAIL  ${name}\n      ${e.message}`); }
}

try {
  await t(`First install into installed/ (Load unpacked once) — v${CUR}, rollback target 0.1.0`, async () => {
    const r = d.deploy(CUR, { previousVersion: '0.1.0' });
    const l = await send('Extensions.loadUnpacked', { path: d.installed });
    assert(l.result?.id === ID, `loaded with the fixed id: ${JSON.stringify(l)}`);
    await sleep(1500);
    assert(await running() === CUR, 'running version');
    await page(`chrome.storage.local.set({ deployProbe: 'kept' })`);
    const p = await msg('createProject', { name: 'Deploy test [TEST]' });
    assert(p.ok, JSON.stringify(p));
    const s = await msg('setSettings', { patch: { liveEnabled: true } });
    assert(s.ok && s.data.liveEnabled === true, 'live toggled on for the test');
    const st = await msg('deployStatus');
    assert(st.data.deployInfo.mode === 'stable-folder' && st.data.deployInfo.previousVersion === '0.1.0', `deploy info ${JSON.stringify(st.data.deployInfo)}`);
    return { deploy: r, status: st.data.deployInfo };
  });

  await t(`Upgrade ${CUR} → ${NEXT}: signed files, explicit same-ID load, same id, data kept, live OFF, health OK`, async () => {
    const keys = generateKeyPairSync('ed25519');
    const envelope = signRelease(publisher, NEXT, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const trust = keys.publicKey.export({ type: 'spki', format: 'pem' });
    const tampered = JSON.parse(envelope);
    tampered.payload = Buffer.from('changed').toString('base64');
    try {
      stageSignedRelease(work, NEXT, JSON.stringify(tampered), trust);
      throw new Error('tampered asset was accepted');
    } catch (error) {
      assert(error.message === 'Untrusted DRVO release signature', error.message);
    }
    const received = stageSignedRelease(work, NEXT, envelope, trust);
    assert(d.verifyRelease(NEXT).dir === received, 'signed release received');
    const r = d.deploy(NEXT);
    await verifiedReload(NEXT);
    const t0 = Date.now();
    await waitVersion(NEXT);
    const applyMs = Date.now() - t0;
    const s = await page(`chrome.storage.local.get(null).then((s) => ({ probe: s.deployProbe, live: s.settings.liveEnabled, health: s.deployHealth, agents: (s.agents || []).length, projects: Object.values(s['orchestrator.v2']?.projects || {}).map((p) => p.name) }))`);
    assert(s.probe === 'kept' && s.projects.includes('Deploy test [TEST]'), `data kept ${JSON.stringify(s)}`);
    assert(s.live === false, 'live submissions switched off by the update');
    assert(s.health?.ok === true && s.health.from === CUR && s.health.version === NEXT, `health ${JSON.stringify(s.health)}`);
    const marker = await page(`fetch('/src/upgrade-marker.txt').then((r) => r.text())`);
    assert(marker.trim() === `deployed ${NEXT}`, 'new file served');
    const h = await msg('historyQuery', { text: 'update.', limit: 20 });
    const types = h.data.items.map((i) => `${i.type}/${i.cls}`);
    assert(types.includes('update.staged/audit') && types.includes('update.applied/audit'), `audit ${types}`);
    return { deploy: r, applyMs, health: s.health, audit: types };
  });

  await t('Partial deployment (manifest changed without a matching record) is never applied', async () => {
    const mp = path.join(d.installed, 'manifest.json');
    const orig = readFileSync(mp);
    const m = JSON.parse(orig); m.version = PARTIAL;
    writeFileSync(mp, JSON.stringify(m));
    const r = await msg('checkUpdate');
    assert(r.ok && r.data.state === 'incomplete' && /does not match/.test(r.data.reason), `refused: ${JSON.stringify(r.data)}`);
    await sleep(1500);
    assert(await running() === NEXT, 'running version unchanged');
    writeFileSync(mp, orig);
    assert(d.verifyInstalled().ok, 'restored');
    return { state: r.data.state, reason: r.data.reason };
  });

  await t(`Rollback ${NEXT} → ${CUR} (deploy tool) — explicit same-ID load, data kept`, async () => {
    const r = d.rollback();
    await verifiedReload(CUR);
    const s = await page(`chrome.storage.local.get(null).then((s) => ({ probe: s.deployProbe, projects: Object.values(s['orchestrator.v2']?.projects || {}).map((p) => p.name), health: s.deployHealth }))`);
    assert(s.probe === 'kept' && s.projects.includes('Deploy test [TEST]') && s.health.ok && s.health.version === CUR, JSON.stringify(s));
    return { rollback: r, health: s.health };
  });

  await t(`Rollback to 0.1.0 (the currently installed working version) — explicit same-ID load with existing data`, async () => {
    const r = d.deploy('0.1.0', { force: true, action: 'rollback' });
    await verifiedReload('0.1.0');
    const s = await page(`chrome.storage.local.get(null).then((s) => ({ probe: s.deployProbe, agentsShown: document.querySelectorAll('[data-testid=agent]').length, version: document.querySelector('[data-testid=version]').textContent }))`, 2500);
    assert(s.probe === 'kept' && /0\.1\.0/.test(s.version), JSON.stringify(s));
    return { deploy: r, ui: s };
  });

  await t(`Roll forward 0.1.0 → ${CUR}: 0.1.0 cannot apply updates itself (Chrome keeps its cached background script) → files are NOT half-applied; explicit same-ID load applies ${CUR}`, async () => {
    assert(await running() === '0.1.0', 'starts from 0.1.0');
    const r = d.deploy(CUR, { force: true });
    const still = await running();
    assert(still === '0.1.0', 'old version stays loaded until operator reload');
    await loadFolder(CUR);
    const how = 'same-ID folder load';
    const s = await page(`chrome.storage.local.get(null).then((s) => ({ probe: s.deployProbe, live: s.settings.liveEnabled, projects: Object.values(s['orchestrator.v2']?.projects || {}).map((p) => p.name) }))`);
    assert(s.probe === 'kept' && s.projects.includes('Deploy test [TEST]') && s.live === false, JSON.stringify(s));
    return { deploy: r, notAppliedBy010: still, appliedBy: how, data: s };
  });
} finally {
  try { sock.close(); child.kill(); } catch {}
  if (xvfb) xvfb.kill();
  await rm(prof, { recursive: true, force: true }).catch(() => {});
  await rm(work, { recursive: true, force: true }).catch(() => {});
}

const passed = results.filter((r) => r.pass).length;
writeFileSync(path.join(evidenceDir, 'deploy-check.json'), JSON.stringify({ ranAt: new Date().toISOString(), chromium: execFileSync(chromium.executablePath(), ['--version']).toString().trim(), developerMode: true, isolated: true, note: 'Isolated Chromium profile; not equivalent to the installed profile on Windows.', passed, failed: results.length - passed, results }, null, 2));
console.log(`\n${passed} passed, ${results.length - passed} failed`);
process.exitCode = results.length - passed ? 1 : 0;
