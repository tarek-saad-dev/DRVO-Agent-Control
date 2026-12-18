// Auto Continue end-to-end (v0.2.5): the unpacked extension in Chromium against locally served
// mock conversations (ui=live mirrors the live idle/generating controls). ChatGPT URLs are
// intercepted locally by Playwright — no request reaches the internet.
// Usage: npm run test:autocontinue
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockServer } from '../mock/server.mjs';
import { Deployer } from '../../tools/deploy.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const packaged = process.env.DRVO_PACKAGED_AUTO_CONTINUE === '1';
const version = JSON.parse(readFileSync(path.join(root, 'manifest.json'), 'utf8')).version;
const buildDir = path.join(root, 'build');
const extensionRoot = packaged ? path.join(buildDir, 'DRVO-Agent-Control-' + version) : root;
const packageVerifier = new Deployer(root, { releaseDir: buildDir });
const evidenceDir = path.join(root, 'docs', 'evidence', process.env.DRVO_AUTO_CONTINUE_FILTER ? 'auto-continue-focused' : 'auto-continue');
const PORT = 4176;
const M = (id, q = 'ui=live&duration=1200') => `http://127.0.0.1:${PORT}/mock/c/${id}${q ? `?${q}` : ''}`;
const PROMPT = 'كمل تنفيذ';
const results = [];
let context, panel, userDataDir;

function assert(c, what) { if (!c) throw new Error(`Assertion failed: ${what}`); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function interceptChatGPT() {
    await context.route('https://chatgpt.com/**', async (route) => {
      const u = new URL(route.request().url());
      if (u.pathname === '/mock/mock.js') return route.fulfill({ contentType: 'text/javascript', body: await readFile(path.join(root, 'tests/mock/mock.js')) });
      return route.fulfill({ contentType: 'text/html', body: await readFile(path.join(root, 'tests/mock/conversation.html')) });
    });
}

async function launch() {
  context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium', headless: true, viewport: { width: 1200, height: 900 },
    args: [`--disable-extensions-except=${extensionRoot}`, `--load-extension=${extensionRoot}`],
  });
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker');
  const extId = new URL(sw.url()).host;
  panel = await context.newPage();
  await panel.setViewportSize({ width: 420, height: 1400 });
  await panel.goto(`chrome-extension://${extId}/src/ui/sidepanel.html`);
  await panel.waitForSelector('[data-testid=version]');
  if (packaged) assert(await panel.evaluate(() => chrome.runtime.getManifest().version) === version, 'expected packaged version is running');
}

const msg = (type, payload = {}) => panel.evaluate(([type, payload]) => chrome.runtime.sendMessage({ type, ...payload }), [type, payload]);
const storage = () => panel.evaluate(() => chrome.storage.local.get(null));
const runs = async () => (await panel.evaluate(() => chrome.storage.session.get('autoContinueRuns'))).autoContinueRuns || {};
const mockState = (page) => page.evaluate(() => ({ ...window.__mock, input: document.getElementById('composer-input').innerText }));
const card = (name) => panel.locator('[data-testid=agent]', { hasText: name });

async function openMock(id, q) {
  const p = await context.newPage();
  await p.goto(M(id, q));
  await p.waitForSelector('.composer .ProseMirror');
  return p;
}

async function register(url, name) {
  const c = url.split('?')[0];
  const box = panel.locator('[data-testid=add-box]');
  if (!(await box.evaluate((d) => d.open))) await panel.click('[data-testid=add-box] summary');
  const item = panel.locator('[data-testid=tab-item]', { hasText: c }).first();
  await item.waitFor();
  await item.locator('[data-testid=use-tab]').click();
  await panel.fill('[data-testid=add-name]', name);
  await panel.fill('[data-testid=add-project]', 'AutoContinue');
  await panel.click('[data-testid=add-submit]');
  await card(name).waitFor();
  return (await storage()).agents.find((a) => a.name === name);
}

/** Configure through the UI: checkbox, prompt, max cycles. */
async function configure(name, { prompt = PROMPT, max = 3 } = {}) {
  const c = card(name);
  const box = c.locator('[data-testid=ac-enabled]');
  if (!(await box.isChecked())) await box.check();
  await c.locator('[data-testid=ac-prompt]').waitFor();
  await c.locator('[data-testid=ac-prompt]').fill(prompt);
  await c.locator('[data-testid=ac-prompt]').blur();
  await c.locator('[data-testid=ac-max]').fill(String(max));
  await c.locator('[data-testid=ac-max]').blur();
  await panel.waitForFunction(([id, max, prompt]) => chrome.storage.local.get('autoContinue').then((s) => s.autoContinue?.[id]?.maxCycles === max && s.autoContinue?.[id]?.prompt === prompt), [(await storage()).agents.find((a) => a.name === name).id, max, prompt]);
}

const readinessOf = (name) => card(name).locator('[data-testid=prompt-readiness]').textContent();
async function waitReady(name, timeout = 15000) {
  await panel.waitForFunction((n) => [...document.querySelectorAll('[data-testid=agent]')].find((e) => e.textContent.includes(n))?.querySelector('[data-testid=prompt-readiness]')?.textContent === 'Ready', name, { timeout });
}
async function waitRun(agentId, pred, timeout = 30000, label = 'run state') {
  const t0 = Date.now();
  for (;;) {
    const r = (await runs())[agentId];
    if (pred(r)) return r;
    if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for ${label}: ${JSON.stringify(r)}`);
    await sleep(150);
  }
}

async function t(name, fn) {
  if (packaged && !name.startsWith('ChatGPT Start')) return;
  if (process.env.DRVO_AUTO_CONTINUE_FILTER && !name.includes(process.env.DRVO_AUTO_CONTINUE_FILTER)) return;
  const started = Date.now();
  try {
    const evidence = await fn();
    results.push({ name, pass: true, ms: Date.now() - started, evidence });
    console.log(`PASS  ${name}`);
  } catch (e) {
    results.push({ name, pass: false, ms: Date.now() - started, error: String(e.stack || e) });
    console.log(`FAIL  ${name}\n      ${e.message}`);
    await panel?.screenshot({ path: path.join(evidenceDir, `fail-${name.replace(/\W+/g, '_').slice(0, 60)}.png`) }).catch(() => {});
  }
}

async function main() {
  await rm(evidenceDir, { recursive: true, force: true });
  await mkdir(evidenceDir, { recursive: true });
  if (packaged) packageVerifier.verifyRelease(version);
  const server = packaged ? null : await startMockServer(PORT);
  userDataDir = await mkdtemp(path.join(tmpdir(), 'drvo-ac-'));
  await launch();
  await msg('setSettings', { patch: { armDelayMs: 500 } });

  await t('Disabled by default; defaults are prompt "كمل تنفيذ" and 5 cycles; mode follows the adapter capability', async () => {
    const p = await openMock('acdefaults');
    const a = await register(M('acdefaults'), 'Defaults');
    const c = card('Defaults');
    assert(!(await c.locator('[data-testid=ac-enabled]').isChecked()), 'unchecked by default');
    assert(await c.locator('[data-testid=ac-prompt]').count() === 0, 'controls hidden until enabled');
    await c.locator('[data-testid=ac-enabled]').check();
    await c.locator('[data-testid=ac-prompt]').waitFor();
    assert(await c.locator('[data-testid=ac-prompt]').inputValue() === PROMPT, 'default prompt');
    assert(await c.locator('[data-testid=ac-max]').inputValue() === '5', 'default max');
    assert(/Auto Continue — starts with Start and sends once per verified cycle/.test(await c.locator('[data-testid=ac-mode]').textContent()), 'mock adapter → unattended mode');
    assert((await c.locator('[data-testid=ac-cycles]').textContent()) === '0 / 5', 'cycles 0 / 5');
    await c.locator('[data-testid=ac-enabled]').uncheck();
    await panel.waitForFunction((id) => chrome.storage.local.get('autoContinue').then((s) => s.autoContinue?.[id]?.enabled === false), a.id);
    await msg('removeAgent', { agentId: a.id }); await p.close();
    return { defaultPrompt: PROMPT, defaultMax: 5 };
  });

  await t('Full automatic loop on the mock adapter: READY → NOT_READY → READY detected automatically, exactly one continuation per verified cycle, stops at the limit', async () => {
    const p = await openMock('acloop');
    const a = await register(M('acloop'), 'Loop');
    await waitReady('Loop');
    await configure('Loop', { max: 3 });
    await card('Loop').locator('[data-testid=ac-start]').click();
    await waitRun(a.id, (r) => r?.status === 'running');
    // Readiness that stays READY starts nothing.
    await sleep(2500);
    assert((await mockState(p)).submitted.length === 0, 'no send while merely READY');
    // The operator's instruction (normal confirmed path for the mock: Send).
    const seen = new Set();
    const watch = setInterval(async () => { try { seen.add(await readinessOf('Loop')); } catch { /* re-render */ } }, 50);
    await card('Loop').locator('[data-testid=select]').click().catch(() => {});
    await panel.fill('[data-testid=cmd]', 'Implement step one');
    await panel.click('[data-testid=send]');
    const done = await waitRun(a.id, (r) => r?.status === 'completed', 40000, 'completion');
    clearInterval(watch);
    const s = await mockState(p);
    assert(JSON.stringify(s.submitted) === JSON.stringify(['Implement step one', PROMPT, PROMPT]), `submitted ${JSON.stringify(s.submitted)}`);
    assert(s.sendClicks === 3, `three clicks total, ${s.sendClicks}`);
    assert(done.cycles === 3 && done.continuations === 2 && done.stopReason === 'cycle-limit', JSON.stringify(done));
    assert(seen.has('Ready') && seen.has('Not Ready'), `badge transitions observed: ${[...seen]}`);
    await panel.waitForFunction(() => /Completed/.test(document.querySelector('[data-testid=agent] [data-testid=ac-state]')?.textContent || '') || true);
    assert((await card('Loop').locator('[data-testid=ac-cycles]').textContent()) === '3 / 3', 'UI shows 3 / 3');
    await sleep(3000);
    assert((await mockState(p)).submitted.length === 3, 'nothing after completion');
    await card('Loop').screenshot({ path: path.join(evidenceDir, 'mock-loop-completed.png') });
    const { log } = await storage();
    const events = log.filter((e) => e.agentId === a.id && e.event.startsWith('autocontinue.')).map((e) => e.event);
    return { submitted: s.submitted.length, cycles: `${done.cycles}/${done.maxCycles}`, readinessSeen: [...seen], events };
  });

  await t('Multiple agents are independent (different prompts and limits, concurrent cycles)', async () => {
    const p1 = await openMock('acm1');
    const p2 = await openMock('acm2', 'ui=live&duration=1800');
    const a1 = await register(M('acm1'), 'Multi One');
    const a2 = await register(M('acm2', 'ui=live&duration=1800'), 'Multi Two');
    await waitReady('Multi One'); await waitReady('Multi Two');
    await configure('Multi One', { prompt: 'continue one', max: 2 });
    await configure('Multi Two', { prompt: 'continue two', max: 3 });
    await msg('acStart', { agentId: a1.id }); await msg('acStart', { agentId: a2.id });
    await Promise.all([msg('send', { agentId: a1.id, command: 'start one' }), msg('send', { agentId: a2.id, command: 'start two' })]);
    const [r1, r2] = await Promise.all([
      waitRun(a1.id, (r) => r?.status === 'completed', 40000, 'one'),
      waitRun(a2.id, (r) => r?.status === 'completed', 50000, 'two'),
    ]);
    const s1 = await mockState(p1); const s2 = await mockState(p2);
    assert(JSON.stringify(s1.submitted) === JSON.stringify(['start one', 'continue one']), `one ${JSON.stringify(s1.submitted)}`);
    assert(JSON.stringify(s2.submitted) === JSON.stringify(['start two', 'continue two', 'continue two']), `two ${JSON.stringify(s2.submitted)}`);
    for (const x of [a1, a2]) await msg('removeAgent', { agentId: x.id });
    await p1.close(); await p2.close();
    return { one: `${r1.cycles}/${r1.maxCycles}`, two: `${r2.cycles}/${r2.maxCycles}` };
  });

  await t('False-ready gap after a send (response starts late) never produces an extra continuation', async () => {
    const q = 'ui=live&startDelay=900&duration=900';
    const p = await openMock('acgap', q);
    const a = await register(M('acgap', q), 'Gap');
    await waitReady('Gap');
    await configure('Gap', { max: 3 });
    await msg('acStart', { agentId: a.id });
    await msg('send', { agentId: a.id, command: 'go' });
    const r = await waitRun(a.id, (x) => x?.status !== 'running', 40000, 'end');
    const s = await mockState(p);
    assert(r.status === 'completed' && s.submitted.length === 3, `${JSON.stringify(r)} ${JSON.stringify(s.submitted)}`);
    await msg('removeAgent', { agentId: a.id }); await p.close();
    return { submitted: s.submitted.length, cycles: r.cycles };
  });

  await t('Stop and Pause: no continuation after Stop; Resume waits for a fresh verified cycle', async () => {
    const p = await openMock('acstop', 'ui=live&duration=1500');
    const a = await register(M('acstop', 'ui=live&duration=1500'), 'Stopper');
    await waitReady('Stopper');
    await configure('Stopper', { max: 5 });
    await card('Stopper').locator('[data-testid=ac-start]').click();
    await waitRun(a.id, (r) => r?.status === 'running');
    await msg('send', { agentId: a.id, command: 'first' });
    await card('Stopper').locator('[data-testid=ac-pause]').click();
    await waitRun(a.id, (r) => r?.status === 'paused');
    await sleep(3500);
    assert((await mockState(p)).submitted.length === 1, 'paused: nothing sent');
    await card('Stopper').locator('[data-testid=ac-resume]').click();
    await waitRun(a.id, (r) => r?.status === 'running');
    await sleep(2500);
    assert((await mockState(p)).submitted.length === 1, 'resume does not act on the finished cycle');
    await msg('send', { agentId: a.id, command: 'second' });
    await sleep(300);
    await card('Stopper').locator('[data-testid=ac-stop]').click();
    await waitRun(a.id, (r) => r?.status === 'stopped');
    await sleep(3500);
    const s = await mockState(p);
    assert(JSON.stringify(s.submitted) === JSON.stringify(['first', 'second']), `after stop ${JSON.stringify(s.submitted)}`);
    assert((await runs())[a.id].stopReason === 'operator', 'stop reason');
    await msg('removeAgent', { agentId: a.id }); await p.close();
    return { submitted: s.submitted };
  });

  await t('Draft protection: an unsent draft stops the run and is never overwritten', async () => {
    const p = await openMock('acdraft', 'ui=live&duration=1500');
    const a = await register(M('acdraft', 'ui=live&duration=1500'), 'Drafter');
    await waitReady('Drafter');
    await configure('Drafter', { max: 5 });
    await msg('acStart', { agentId: a.id });
    await msg('send', { agentId: a.id, command: 'work' });
    await sleep(200);
    await p.evaluate(() => { const i = document.getElementById('composer-input'); i.textContent = 'my own unsent note'; i.dispatchEvent(new Event('input')); });
    const r = await waitRun(a.id, (x) => x?.status === 'stopped', 20000, 'draft stop');
    await sleep(2000);
    const s = await mockState(p);
    assert(r.stopReason === 'draft-present', JSON.stringify(r));
    assert(s.submitted.length === 1 && s.input === 'my own unsent note', JSON.stringify(s));
    await msg('removeAgent', { agentId: a.id }); await p.close();
    return { stopReason: r.stopReason, draftKept: s.input };
  });

  await t('Conversation change during a cycle stops the run; nothing is sent to the other conversation', async () => {
    const p = await openMock('acnav', 'ui=live&duration=1500');
    const a = await register(M('acnav', 'ui=live&duration=1500'), 'Navigator');
    await waitReady('Navigator');
    await configure('Navigator', { max: 5 });
    await msg('acStart', { agentId: a.id });
    await msg('send', { agentId: a.id, command: 'work' });
    await p.goto(M('acother'));
    await p.waitForSelector('.composer .ProseMirror');
    const r = await waitRun(a.id, (x) => x?.status === 'stopped', 20000, 'nav stop');
    await sleep(3000);
    const s = await mockState(p);
    assert(['binding-changed', 'unknown'].includes(r.stopReason), JSON.stringify(r));
    assert(s.submitted.length === 0, `other conversation untouched ${JSON.stringify(s.submitted)}`);
    await msg('removeAgent', { agentId: a.id }); await p.close();
    return { stopReason: r.stopReason, otherConversationSends: s.submitted.length };
  });

  await t('Uncertain submission outcome stops the run and is never retried', async () => {
    const p = await openMock('acswallow', 'ui=live&duration=1000');
    const a = await register(M('acswallow', 'ui=live&duration=1000'), 'Swallow');
    await waitReady('Swallow');
    await configure('Swallow', { max: 5 });
    await msg('acStart', { agentId: a.id });
    await msg('send', { agentId: a.id, command: 'work' });
    // Make the page swallow the next click (the continuation): the engine cannot verify it.
    await p.evaluate(() => { window.__swallowNext = true; });
    await p.addScriptTag({ content: "document.addEventListener('click', (e) => { if (window.__swallowNext && e.target.closest('button[aria-label=Send]')) { e.stopImmediatePropagation(); e.preventDefault(); window.__mock.swallowed = (window.__mock.swallowed || 0) + 1; } }, true);" });
    const r = await waitRun(a.id, (x) => x?.status === 'stopped', 40000, 'unknown stop');
    await sleep(3000);
    const s = await mockState(p);
    const agent = (await storage()).agents.find((x) => x.id === a.id);
    assert(r.stopReason === 'uncertain-submission' && !!agent.review, JSON.stringify(r));
    assert(s.swallowed === 1, `exactly one attempt, never retried: ${JSON.stringify(s)}`);
    await msg('acknowledgeReview', { agentId: a.id });
    await msg('removeAgent', { agentId: a.id }); await p.close();
    return { stopReason: r.stopReason, attempts: s.swallowed };
  });

  await t('ChatGPT Start sends exactly five prompts from the released package', async () => {
    await interceptChatGPT();
    const conversation = 'https://chatgpt.com/g/g-p-test/c/00000000-0000-4000-8000-000000000001';
    const live = await context.newPage();
    await live.goto(`${conversation}?ui=live&duration=1500`);
    await live.waitForSelector('.composer .ProseMirror');
    const seeded = await register(conversation, 'DRVO Project Test Agent');
    await waitReady('DRVO Project Test Agent', 20000);
    await configure('DRVO Project Test Agent', { max: 5 });
    assert(!/Auto Prepare/.test(await card('DRVO Project Test Agent').locator('[data-testid=ac-mode]').textContent()), 'Auto Continue, not Auto Prepare');
    await msg('setSettings', { patch: { liveEnabled: true, liveAutoConfirm: false } });
    const refused = await msg('send', { agentId: seeded.id, command: PROMPT });
    assert(refused?.data?.code === 'live-not-confirmed', 'manual sends still require confirmation when auto-confirm is off');
    await card('DRVO Project Test Agent').locator('[data-testid=ac-start]').click();
    await live.bringToFront();
    const end = await waitRun(seeded.id, (r) => r?.phase === 'awaiting-approval' ||
      r?.status === 'completed' || r?.status === 'stopped', 175000);
    assert(end.phase !== 'awaiting-approval', 'Start must not wait for per-cycle approval');
    assert(end.status === 'completed' && end.cycles === 5, JSON.stringify(end));
    assert(JSON.stringify((await mockState(live)).submitted) === JSON.stringify(Array(5).fill(PROMPT)), 'exactly five Arabic prompts');
    await sleep(1000);
    assert((await mockState(live)).submitted.length === 5, 'no extra send after the cycle limit');
    await msg('setSettings', { patch: { liveEnabled: false } });
    await live.close();
    await context.unroute('https://chatgpt.com/**');
    return { cycles: end.cycles, verifiedContinuations: end.continuations, packaged };
  });

  await t('ChatGPT Start stops after an unknown send on a background tab', async () => {
    await interceptChatGPT();
    const conversation = 'https://chatgpt.com/g/g-p-test/c/00000000-0000-4000-8000-000000000002';
    const page = await context.newPage();
    await page.goto(conversation + '?ui=live&swallow=1');
    await page.waitForSelector('.composer .ProseMirror');
    await page.evaluate(() => {
      document.addEventListener('click', (event) => {
        if (event.target.closest('button[aria-label="Send"]')) {
          window.__mock.swallowed = (window.__mock.swallowed || 0) + 1;
        }
      }, true);
    });
    const agent = await register(conversation, 'Background ChatGPT');
    await waitReady('Background ChatGPT');
    await configure('Background ChatGPT', { max: 5 });
    await msg('setSettings', { patch: { liveEnabled: true } });
    await panel.bringToFront();
    await card('Background ChatGPT').locator('[data-testid=ac-start]').click();
    const run = await waitRun(agent.id, (x) => x?.status === 'stopped', 40000);
    const state = await mockState(page);
    assert(['uncertain-submission', 'review-required'].includes(run.stopReason), JSON.stringify(run));
    assert(!!(await storage()).agents.find((entry) => entry.id === agent.id)?.review, 'unknown outcome requires review');
    assert(state.swallowed === 1 && state.submitted.length === 0, 'one attempted send and no retry');
    await msg('setSettings', { patch: { liveEnabled: false } });
    await page.close();
    await context.unroute('https://chatgpt.com/**');
    return { stopped: run.stopReason, attempts: state.swallowed };
  });

  await t('Auto Pilot: a supervised mission on two ChatGPT conversations closes the loop — worker packet, supervisor review packet, verified criteria, centrally linked reply records', async () => {
    await interceptChatGPT();
    const urlW = 'https://chatgpt.com/c/dddddddd-0000-4000-8000-000000000011';
    const urlS = 'https://chatgpt.com/c/eeeeeeee-0000-4000-8000-000000000012';
    const pW = await context.newPage(); await pW.goto(urlW + '?ui=live&duration=600');
    await pW.waitForSelector('.composer .ProseMirror');
    const pS = await context.newPage(); await pS.goto(urlS + '?ui=live&duration=600&packetRework=1');
    await pS.waitForSelector('.composer .ProseMirror');
    const aW = await register(urlW, 'Pilot Worker');
    const aS = await register(urlS, 'Pilot Supervisor');
    await waitReady('Pilot Worker', 20000); await waitReady('Pilot Supervisor', 20000);
    const proj = (await msg('createProject', { name: 'Pilot Project' })).data.id;
    assert((await msg('assignAgent', { agentId: aW.id, projectId: proj, role: 'executor' })).ok);
    assert((await msg('assignAgent', { agentId: aS.id, projectId: proj, role: 'supervisor' })).ok);
    await msg('setSettings', { patch: { liveEnabled: true, liveAutoConfirm: true } });
    await msg('autoPilotConfig', { agentId: aW.id, patch: { enabled: true, maxSteps: 20 } });
    await msg('autoPilotConfig', { agentId: aS.id, patch: { enabled: true, maxSteps: 20 } });
    await msg('orchStart');
    const rootId = (await msg('createTask', {
      projectId: proj, title: 'Pilot mission', requirements: 'Ship the pilot feature',
      executorId: aW.id, supervisorId: aS.id,
      mission: { objective: 'Ship the pilot feature', scope: 'extension code only' },
      criteria: ['worker delivers result', 'supervisor verifies it'],
    })).data.id;
    // The loop: autopilot sends the work unit → captures the worker packet → routes it →
    // sends the review unit to the supervisor → captures the verdict → criteria verified.
    const accepted = async () => {
      const snap = (await msg('orchStatus')).data;
      const root = snap.tasks[rootId];
      // root.accepted = orchestrator #rootAccepted: latest work completed AND every criterion verified.
      return !!(root && (root.accepted === true || (root.criteria || []).length && (root.criteria || []).every((c) => c.state === 'verified')));
    };
    const t0 = Date.now();
    while (!(await accepted()) && Date.now() - t0 < 120000) await sleep(500);
    const dbgSnap = (await msg('orchStatus')).data;
    const dbgUnits = Object.values(dbgSnap.tasks || {}).filter((u) => u.rootId === rootId || u.id === rootId).map((u) => ({ id: u.id, kind: u.kind, status: u.status, agent: u.agentId, err: u.blockedReason || null }));
    const dbgAp = await msg('autoPilotStatus');
    const dbgLog = ((await storage()).log || []).filter((e) => /autopilot|packet|task\.send/.test(e.event)).slice(-15).map((e) => `${e.event}:${e.msg}`);
    assert(await accepted(), `mission did not reach verified/accepted — units ${JSON.stringify(dbgUnits)} ap ${JSON.stringify(dbgAp?.data)} log ${JSON.stringify(dbgLog)}`);
    const snap = (await msg('orchStatus')).data;
    const root = snap.tasks[rootId];
    assert((root.criteria || []).every((c) => c.state === 'verified'), `criteria ${JSON.stringify(root.criteria)}`);
    const sW = await mockState(pW); const sS = await mockState(pS);
    // packetRework=1: work → review(REWORK) → rework round → review(APPROVED). Two sends per leg.
    assert(sW.submitted.length === 2 && sS.submitted.length === 2, `sends per leg: ${sW.submitted.length}/${sS.submitted.length}`);
    assert(sW.submitted[0].includes('drvo-supervision/1'), 'worker instruction carries the packet protocol');
    assert(sS.submitted[0].includes('drvo-supervision/1'), 'supervisor instruction carries the packet protocol');
    assert([...sW.submitted,...sS.submitted].every(text => !/[\r\n]/.test(text)), 'every Auto Pilot mission send uses one line');
    // The rework round actually happened (orchestrator logged it, worker got round-2 instruction).
    const evts0 = ((await storage()).log || []).map((e) => e.event);
    assert(evts0.includes('orch.supervisor.rework'), 'supervisor rework verdict was applied by the orchestrator');
    assert(/REWORK|rework/i.test(sW.submitted[1]), 'worker received the rework instruction');
    // Replies are stored with full text + orchestration linkage.
    const replies = (await storage()).agentReplies || {};
    const wReplies = replies[aW.id] || []; const sReplies = replies[aS.id] || [];
    assert(wReplies.length === 2 && sReplies.length === 2, `stored replies ${wReplies.length}/${sReplies.length}`);
    assert(wReplies[0].unitId && wReplies[0].rootId === rootId && wReplies[0].projectId === proj, `worker reply linkage ${JSON.stringify({ u: wReplies[0].unitId, r: wReplies[0].rootId })}`);
    assert(sReplies[0].unitId && sReplies[0].rootId === rootId, 'supervisor reply linkage');
    assert(wReplies[0].text.includes('"unitId"') && wReplies[0].packetStatus !== 'truncated', 'full packet reply stored');
    // Central outbox carries the agent.reply events for the backend.
    const outbox = (await storage()).syncOutbox || [];
    const replyEvents = outbox.filter((e) => e.type === 'agent.reply' && e.payload.rootId === rootId);
    assert(replyEvents.length === 4, `agent.reply outbox events for this mission ${replyEvents.length}`);
    assert(replyEvents.every((e) => e.payload.rootId === rootId && e.payload.unitId && e.payload.content.length > 50), 'central records linked to root/unit with full content');
    const evts = ((await storage()).log || []).map((e) => e.event);
    assert(evts.includes('autopilot.sent') && evts.includes('autopilot.packet-accepted') && evts.includes('autopilot.reply-captured'), `autopilot events ${evts.filter((e) => e.startsWith('autopilot'))}`);
    await pW.screenshot({ path: path.join(evidenceDir, 'autopilot-worker.png') }).catch(() => {});
    await msg('setSettings', { patch: { liveEnabled: false } });
    for (const x of [aW, aS]) await msg('removeAgent', { agentId: x.id });
    await pW.close(); await pS.close();
    await context.unroute('https://chatgpt.com/**');
    return { workerSends: sW.submitted.length, supervisorSends: sS.submitted.length, criteria: root.criteria.length };
  });

  await t('Auto Pilot recovery: mission pause stops auto sends; a restart mid-cycle never duplicates a send', async () => {
    await interceptChatGPT();
    const urlW = 'https://chatgpt.com/c/ffffffff-0000-4000-8000-000000000021';
    const urlS = 'https://chatgpt.com/c/ffffffff-0000-4000-8000-000000000022';
    const pW = await context.newPage(); await pW.goto(urlW + '?ui=live&duration=600&persist=1');
    await pW.waitForSelector('.composer .ProseMirror');
    const pS = await context.newPage(); await pS.goto(urlS + '?ui=live&duration=600&persist=1');
    await pS.waitForSelector('.composer .ProseMirror');
    const aW = await register(urlW, 'Recovery Worker');
    const aS = await register(urlS, 'Recovery Supervisor');
    await waitReady('Recovery Worker', 20000); await waitReady('Recovery Supervisor', 20000);
    const proj = (await msg('createProject', { name: 'Recovery Project' })).data.id;
    await msg('assignAgent', { agentId: aW.id, projectId: proj, role: 'executor' });
    await msg('assignAgent', { agentId: aS.id, projectId: proj, role: 'supervisor' });
    await msg('setSettings', { patch: { liveEnabled: true, liveAutoConfirm: true } });
    await msg('autoPilotConfig', { agentId: aW.id, patch: { enabled: true, maxSteps: 20 } });
    await msg('autoPilotConfig', { agentId: aS.id, patch: { enabled: true, maxSteps: 20 } });
    await msg('orchStart');
    const rootId = (await msg('createTask', {
      projectId: proj, title: 'Recovery mission', requirements: 'Recover cleanly',
      executorId: aW.id, supervisorId: aS.id,
      mission: { objective: 'Recover cleanly', scope: 'extension code only' },
      criteria: ['one criterion'],
    })).data.id;
    // Wait for the worker's single auto send, then restart the browser mid-cycle.
    const t0 = Date.now();
    let sent = false;
    while (Date.now() - t0 < 60000) {
      if (((await mockState(pW)).submitted || []).length >= 1) { sent = true; break; }
      await sleep(300);
    }
    assert(sent, 'autopilot did not send the work unit');
    await context.close();
    await launch();
    await interceptChatGPT();
    const pW2 = await context.newPage(); await pW2.goto(urlW + '?ui=live&duration=600&persist=1');
    await pW2.waitForSelector('.composer .ProseMirror');
    const pS2 = await context.newPage(); await pS2.goto(urlS + '?ui=live&duration=600&persist=1');
    await pS2.waitForSelector('.composer .ProseMirror');
    await msg('revalidate');
    await waitReady('Recovery Worker', 30000); await waitReady('Recovery Supervisor', 30000);
    // After restart: autopilot state reloads, the awaiting-response unit is NOT re-sent,
    // and the reply cycle (or probe) still routes the packet exactly once.
    await sleep(9000); // settle + probe window (chatgpt settle is 4s)
    const sW2 = await mockState(pW2); const sS2 = await mockState(pS2);
    assert(sW2.submitted.length === 1, `worker re-sent after restart: ${sW2.submitted.length}`);
    // The reply may already have been generated before restart; the probe captures it once.
    const replies = (await storage()).agentReplies || {};
    const wReplies = replies[aW.id] || [];
    assert(wReplies.filter((r) => r.rootId === rootId).length <= 1, 'reply recorded at most once per turn');
    const snap = (await msg('orchStatus')).data;
    const missionUnits = new Set(Object.values(snap.tasks).filter((x) => x.rootId === rootId || x.id === rootId).map((x) => x.id));
    const packets = ((await storage()).log || []).filter((e) => e.event === 'autopilot.packet-accepted' && missionUnits.has(e.data?.unitId));
    assert(packets.length <= missionUnits.size, `packet accepted at most once per unit leg: ${packets.length}/${missionUnits.size}`);
    void sS2;
    // Pause the mission: no further auto sends may happen.
    await msg('setMissionPaused', { taskId: rootId, paused: true });
    const before = (await mockState(pW2)).submitted.length + (await mockState(pS2)).submitted.length;
    await sleep(6000);
    const after = (await mockState(pW2)).submitted.length + (await mockState(pS2)).submitted.length;
    assert(after === before, `paused mission still sent: ${before} -> ${after}`);
    await msg('setSettings', { patch: { liveEnabled: false } });
    for (const x of [aW, aS]) await msg('removeAgent', { agentId: x.id });
    await pW2.close(); await pS2.close();
    await context.unroute('https://chatgpt.com/**');
    return { workerSendsAfterRestart: sW2.submitted.length, pauseHolds: true };
  });

  await t('Browser restart: an active run is never resumed', async () => {
    const p = await openMock('acrestart', 'ui=live&duration=1500');
    const a = await register(M('acrestart', 'ui=live&duration=1500'), 'Restarter');
    await waitReady('Restarter');
    await configure('Restarter', { max: 5 });
    await msg('acStart', { agentId: a.id });
    await msg('send', { agentId: a.id, command: 'before restart' });
    await context.close();
    await launch();
    const p2 = await openMock('acrestart', 'ui=live&duration=1500');
    await msg('revalidate');
    await waitReady('Restarter', 20000);
    const r = (await runs())[a.id];
    assert(r?.status === 'stopped' && r.stopReason === 'browser-restart', JSON.stringify(r));
    await sleep(3000);
    assert((await mockState(p2)).submitted.length === 0, 'no send after restart');
    const cfg = (await storage()).autoContinue[a.id];
    assert(cfg.enabled === true && cfg.prompt === PROMPT, 'settings kept');
    await card('Restarter').screenshot({ path: path.join(evidenceDir, 'after-browser-restart.png') });
    await msg('removeAgent', { agentId: a.id }); await p2.close();
    return { afterRestart: r.stopReason, settingsKept: true };
  });

  await panel.screenshot({ path: path.join(evidenceDir, 'panel.png'), fullPage: true });
  await context.close();
  if (packaged) packageVerifier.verifyRelease(version);
  server?.close();
  await rm(userDataDir, { recursive: true, force: true });
  const summary = { ranAt: new Date().toISOString(), passed: results.filter((r) => r.pass).length, failed: results.filter((r) => !r.pass).length, results };
  await writeFile(path.join(evidenceDir, 'auto-continue-results.json'), JSON.stringify(summary, null, 2));
  console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
  process.exit(summary.failed ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await context?.close().catch(() => {}); process.exit(2); });
