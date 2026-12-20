// End-to-end tests: load the unpacked extension in Chromium and drive it against the local mock page.
// Usage: npm run test:e2e   (needs the `playwright` package and its Chromium)
import { chromium } from 'playwright';
import { mkdtemp, mkdir, writeFile, rm, stat, readdir, readFile, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockServer } from '../mock/server.mjs';
import { buildHarness } from '../../tools/live-harness.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const evidenceDir = path.join(root, 'docs', 'evidence', 'e2e'); // wiped on each run; live evidence lives one level up
const PORT = 4173;
const M = (id, q = '') => `http://127.0.0.1:${PORT}/mock/c/${id}${q ? `?${q}` : ''}`;
const CMD = 'Respond with DRVO_CONTROL_TEST_OK only.';

const results = [];
let context, extId, panel, userDataDir, fixtureDir;
let LE = null, LS = null, LIVE_PROJECT = null; // Phase 02 live-path agents (checked again after the restart)

async function launch() {
  context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',
    headless: true,
    viewport: { width: 1200, height: 900 },
    args: [`--disable-extensions-except=${fixtureDir}`, `--load-extension=${fixtureDir}`],
  });
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker');
  extId = new URL(sw.url()).host;
  panel = await openPanel();
}

async function openPanel() {
  const p = await context.newPage();
  await p.setViewportSize({ width: 400, height: 1100 });
  await p.goto(`chrome-extension://${extId}/src/ui/sidepanel.html`);
  await p.waitForSelector('[data-testid=version]');
  return p;
}

const msg = (type, payload = {}) => panel.evaluate(([type, payload]) => chrome.runtime.sendMessage({ type, ...payload }), [type, payload]);
const storage = () => panel.evaluate(() => chrome.storage.local.get(null));
const agentByName = async (name) => (await storage()).agents.find((a) => a.name === name);
const mockState = (page) => page.evaluate(() => ({ ...window.__mock, input: (document.getElementById('composer-input') || document.getElementById('prompt-textarea')).innerText, hiddenComposer: window.__hiddenText() }));

async function openMock(id, q) {
  const p = await context.newPage();
  await p.goto(M(id, q));
  await p.waitForSelector('.composer .ProseMirror');
  return p;
}

async function register(canonicalUrl, name, project = 'Phase01') {
  const box = panel.locator('[data-testid=add-box]');
  if (!(await box.evaluate((d) => d.open))) await panel.click('[data-testid=add-box] summary');
  const item = panel.locator('[data-testid=tab-item]', { hasText: canonicalUrl }).first();
  await item.waitFor();
  await item.locator('[data-testid=use-tab]').click();
  await panel.fill('[data-testid=add-name]', name);
  await panel.fill('[data-testid=add-project]', project);
  await panel.click('[data-testid=add-submit]');
  const deadline = Date.now() + 15000;
  let agent = null;
  while (Date.now() < deadline) {
    agent = await agentByName(name);
    if (agent) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!agent) throw new Error('Agent registration timed out: ' + name);
  await panel.locator(`[data-testid=agent][data-agent-id="${agent.id}"]`).waitFor();
  return agent;
}

async function selectAgent(name) {
  const agent=await agentByName(name);
  assert(agent, 'agent registered: '+name);
  const card = panel.locator(`[data-testid=agent][data-agent-id="${agent.id}"]`);
  const btn = card.locator('[data-testid=select]');
  if (await btn.isEnabled()) await btn.click();
  await panel.waitForFunction((n) => document.querySelector('[data-testid=workspace] strong')?.textContent === n, name);
}

async function sendViaUI(name, command = CMD) {
  await selectAgent(name);
  if (command === CMD) await panel.click('[data-testid=insert-test]');
  else await panel.fill('[data-testid=cmd]', command);
  if ((await panel.inputValue('[data-testid=cmd]')) !== command) throw new Error('command not in textarea');
  await panel.click('[data-testid=send]');
  await panel.waitForFunction(() => {
    const t = document.querySelector('[data-testid=status]').textContent;
    return t && t !== 'Validating…';
  }, null, { timeout: 20000 });
  await panel.waitForFunction(() => document.querySelector('[data-testid=phase]').textContent === 'idle');
  return panel.textContent('[data-testid=status]');
}

async function lastLog(agentId) {
  const { log } = await storage();
  return log.filter((e) => !agentId || e.agentId === agentId).at(-1);
}

function assert(cond, what) { if (!cond) throw new Error(`Assertion failed: ${what}`); }

async function t(name, fn) {
  if (process.env.DRVO_E2E_FILTER && !name.includes(process.env.DRVO_E2E_FILTER)) return;
  const started = Date.now();
  try {
    const evidence = await fn();
    results.push({ name, pass: true, ms: Date.now() - started, evidence });
    console.log(`PASS  ${name}`);
  } catch (e) {
    results.push({ name, pass: false, ms: Date.now() - started, error: String(e.stack || e) });
    console.log(`FAIL  ${name}\n      ${e.message}`);
    await panel?.screenshot({ path: path.join(evidenceDir, `fail-${name.replace(/\W+/g, '_')}.png`) }).catch(() => {});
  }
}

// ------------------------------------------------------------------ tests
async function main() {
  await rm(evidenceDir, { recursive: true, force: true });
  await mkdir(evidenceDir, { recursive: true });
  const server = await startMockServer(PORT);
  userDataDir = await mkdtemp(path.join(tmpdir(), 'drvo-e2e-'));
  // Exercise the real seeding path using only a disposable copy of the extension.
  // Never mutate the production seed configuration or the working tree.
  fixtureDir = await mkdtemp(path.join(tmpdir(), 'drvo-e2e-extension-'));
  for (const entry of ['manifest.json','src','icons','config']) await cp(path.join(root,entry),path.join(fixtureDir,entry),{recursive:true});
  // The fixture grants the optional Gemini origin at install time: the headless browser cannot answer Chrome's permission prompt.
  const fixtureManifest = JSON.parse(await readFile(path.join(fixtureDir, 'manifest.json'), 'utf8'));
  fixtureManifest.host_permissions = [...new Set([...(fixtureManifest.host_permissions || []), 'https://gemini.google.com/*'])];
  fixtureManifest.optional_host_permissions = (fixtureManifest.optional_host_permissions || []).filter((h) => h !== 'https://gemini.google.com/*');
  await writeFile(path.join(fixtureDir, 'manifest.json'), JSON.stringify(fixtureManifest, null, 2));
  await writeFile(path.join(fixtureDir,'config','agents.seed.json'),JSON.stringify({agents:[
    {name:'DRVO Test Agent',project:'Fixture',environment:'Test',conversationUrl:'https://chatgpt.com/c/00000000-0000-4000-8000-000000000001'},
    {name:'DRVO Project Test Agent',project:'Fixture',environment:'Test',conversationUrl:'https://chatgpt.com/g/g-p-fixture-drvo-test/c/00000000-0000-4000-8000-000000000002'}
  ]}));
  await launch();
  await panel.waitForFunction(async ()=>(await chrome.storage.local.get('agents')).agents?.some(a=>a.name==='DRVO Test Agent'&&a.source==='seed'));
  await msg('setSettings', { patch: { armDelayMs: 500 } });

  const alpha = await openMock('alpha');
  const beta = await openMock('beta');
  let A, B;

  await t('Stable extension id (manifest key) matches the Windows launcher', async () => {
    const launcher = await readFile(path.join(root, 'desktop', 'DRVO-Workspace.cmd'), 'utf8');
    assert(launcher.includes(`set "EXT_ID=${extId}"`), `loaded id ${extId} not in launcher`);
    return { extensionId: extId };
  });

  await t('Agent registration and correct target binding', async () => {
    A = await register(M('alpha'), 'Alpha');
    B = await register(M('beta'), 'Beta');
    assert(A.conversationUrl === M('alpha') && A.tabId !== B.tabId, 'agents bound to their own tabs');
    assert(A.connection === 'connected', 'connected');
    return { alpha: { id: A.id, tabId: A.tabId, url: A.conversationUrl }, beta: { id: B.id, tabId: B.tabId } };
  });

  await t('Correct agent selection', async () => {
    await selectAgent('Beta');
    assert((await storage()).settings.selectedAgentId === B.id, 'Beta selected');
    await selectAgent('Alpha');
    assert((await storage()).settings.selectedAgentId === A.id, 'Alpha selected');
    return { selected: 'Alpha' };
  });

  await t('Input detection, command insertion and single verified submission (target is not the active tab)', async () => {
    await beta.bringToFront(); // active tab is Beta; the command must still go to Alpha
    const status = await sendViaUI('Alpha');
    const a = await mockState(alpha), b = await mockState(beta);
    assert(status.includes('verified'), `status: ${status}`);
    assert(a.sendClicks === 1 && a.submitted.length === 1 && a.submitted[0] === CMD, 'alpha received exactly one correct command');
    assert(b.sendClicks === 0 && b.submitted.length === 0, 'beta (active tab) received nothing');
    assert(!a.decoyClicks, 'a "Send" button outside the composer was never clicked');
    assert(a.hiddenComposer === '', 'hidden (inactive) composer untouched');
    assert(a.input === '', 'composer cleared');
    await alpha.bringToFront();
    await alpha.screenshot({ path: path.join(evidenceDir, 'mock-after-submit.png') });
    await panel.screenshot({ path: path.join(evidenceDir, 'panel-after-submit.png') });
    return { status, alpha: a, beta: b, log: await lastLog(A.id) };
  });

  await t('Duplicate submission prevention (concurrent sends to same agent)', async () => {
    const before = (await mockState(alpha)).submitted.length;
    const [r1, r2] = await Promise.all([msg('send', { agentId: A.id, command: 'dup test' }), msg('send', { agentId: A.id, command: 'dup test' })]);
    const statuses = [r1.data.status, r2.data.status].sort();
    const after = await mockState(alpha);
    assert(statuses[0] === 'rejected' && statuses[1] === 'verified', `statuses ${statuses}`);
    assert(after.submitted.length === before + 1, 'exactly one submission');
    return { statuses, submittedDelta: after.submitted.length - before };
  });

  await t('Concurrent submissions to the same conversation are impossible (one agent per conversation)', async () => {
    await panel.click('[data-testid=add-box] summary').catch(() => {});
    const item = panel.locator('[data-testid=tab-item]', { hasText: M('alpha') }).first();
    const btn = item.locator('[data-testid=use-tab]');
    assert(await btn.isDisabled(), 'add button disabled for registered conversation');
    const tabId = A.tabId;
    const r = await msg('addAgent', { tabId, name: 'Alpha2' });
    assert(!r.ok && r.error === 'conversation-already-registered', JSON.stringify(r));
    return { uiDisabled: true, swResponse: r };
  });

  await t('Existing draft protection', async () => {
    const p = await openMock('draft', 'draft=keep%20this%20draft');
    const D = await register(M('draft'), 'Drafty');
    const r = await msg('send', { agentId: D.id, command: CMD });
    const s = await mockState(p);
    assert(r.data.code === 'draft-present', JSON.stringify(r.data));
    assert(s.input === 'keep this draft' && s.sendClicks === 0, 'draft untouched, nothing sent');
    return { result: r.data.code, input: s.input, sendClicks: s.sendClicks };
  });

  await t('Non-text draft protection (attachment only, enabled Send, empty text)', async () => {
    const p = await openMock('attach', 'attachment=1');
    const X = await register(M('attach'), 'Attachy');
    const r = await msg('send', { agentId: X.id, command: CMD });
    const s = await mockState(p);
    assert(r.data.code === 'draft-present' && s.sendClicks === 0 && s.input === '', JSON.stringify(r.data));
    await p.close();
    return { result: r.data.code, detail: r.data.detail };
  });

  await t('Conversation mismatch protection (tab navigated to another conversation)', async () => {
    await alpha.goto(M('other'));
    await panel.waitForFunction(() => [...document.querySelectorAll('[data-testid=agent]')].some((e) => e.textContent.includes('Alpha') && e.textContent.includes('Conversation changed')));
    const before = await mockState(alpha); // this is now /mock/c/other
    const r = await msg('send', { agentId: A.id, command: CMD });
    const after = await mockState(alpha);
    assert(r.data.code === 'url-changed', JSON.stringify(r.data));
    assert(after.sendClicks === 0 && before.sendClicks === 0, 'other conversation received nothing');
    await alpha.goto(M('alpha'));
    await panel.waitForFunction(() => [...document.querySelectorAll('[data-testid=agent]')].some((e) => e.textContent.includes('Alpha') && e.textContent.includes('Connected')));
    return { result: r.data.code, otherConversationClicks: after.sendClicks, reconnectedAfterReturn: true };
  });

  await t('Tab closure handling and binding restore with a new tab id', async () => {
    const oldTab = (await agentByName('Beta')).tabId;
    await beta.close();
    await panel.waitForFunction(() => [...document.querySelectorAll('[data-testid=agent]')].some((e) => e.textContent.includes('Beta') && e.textContent.includes('Tab closed')));
    const r = await msg('send', { agentId: B.id, command: CMD });
    assert(r.data.code === 'tab-closed', JSON.stringify(r.data));
    const opened = context.waitForEvent('page');
    const recovery = await msg('focusAgentTab', { agentId: B.id });
    assert(recovery.ok && recovery.data.opened, JSON.stringify(recovery));
    const beta2 = await opened;
    await beta2.waitForURL(M('beta'));
    await beta2.waitForSelector('.composer .ProseMirror');
    await panel.waitForFunction(id => chrome.storage.local.get('agents').then(({agents}) => agents.find(a=>a.id===id)?.connection==='connected'), B.id);
    const again = await msg('focusAgentTab', { agentId: B.id });
    assert(again.ok && !again.data.opened && again.data.tabId===recovery.data.tabId, 'existing tab reused');
    assert((await mockState(beta2)).submitted.length===0, 'opening never sends');
    const r2 = await msg('send', { agentId: B.id, command: CMD });
    const newTab = (await agentByName('Beta')).tabId;
    const s = await mockState(beta2);
    assert(r2.data.status === 'verified' && newTab !== oldTab && s.submitted.length === 1, `restore: ${JSON.stringify(r2.data)} ${oldTab}->${newTab}`);
    return { closedResult: r.data.code, oldTab, newTab, afterRestore: r2.data.status };
  });

  await t('Browser permission failure handling (site access withdrawn from a bound tab)', async () => {
    // DRVO has no site access to http://localhost (optional permission never granted), so Chrome
    // hides that tab's URL. Simulate a binding created while access existed, then send.
    const p = await context.newPage();
    await p.goto(`http://localhost:${PORT}/mock/c/perm`);
    const tabId = await panel.evaluate(async () => Math.max(...(await chrome.tabs.query({})).map((t) => t.id)));
    const hidden = await panel.evaluate(async (id) => (await chrome.tabs.get(id)).url === undefined, tabId);
    assert(hidden, 'URL of a tab without site access is hidden from DRVO');
    const agentId = await panel.evaluate(async ({ tabId, url }) => {
      const { agents = [] } = await chrome.storage.local.get('agents');
      const id = crypto.randomUUID();
      agents.push({ id, name: 'NoPermission', project: 'Phase01', environment: 'Test', targetId: 'mock', conversationUrl: url, conversationId: 'perm', tabId, connection: 'connected', review: null, lastAction: null, lastLiveSubmitAt: null, createdAt: Date.now() });
      await chrome.storage.local.set({ agents });
      return id;
    }, { tabId, url: `http://localhost:${PORT}/mock/c/perm` });
    const r = await msg('send', { agentId, command: CMD });
    const s = await p.evaluate(() => window.__mock);
    assert(r.data.code === 'permission-denied' && s.sendClicks === 0, JSON.stringify(r.data));
    return { result: r.data.code, urlHidden: hidden };
  });

  await t('Stop control cancels a prepared command before submission', async () => {
    await msg('setSettings', { patch: { armDelayMs: 4000 } });
    await selectAgent('Alpha');
    const before = (await mockState(alpha)).submitted.length;
    await panel.fill('[data-testid=cmd]', 'should never arrive');
    await panel.click('[data-testid=send]');
    await panel.waitForFunction(() => document.querySelector('[data-testid=phase]').textContent.startsWith('armed'));
    await panel.click('[data-testid=stop]');
    await panel.waitForFunction(() => document.querySelector('[data-testid=phase]').textContent === 'idle');
    const status = await panel.textContent('[data-testid=status]');
    await new Promise((r) => setTimeout(r, 1500));
    const after = await mockState(alpha);
    await msg('setSettings', { patch: { armDelayMs: 500 } });
    assert(/stopped/i.test(status) && after.submitted.length === before, `status ${status}`);
    return { status, submittedDelta: after.submitted.length - before };
  });

  await t('Unknown submission outcome is reported honestly and never resent', async () => {
    const p = await openMock('swallow', 'swallow=1');
    const U = await register(M('swallow'), 'Unverifiable');
    const status = await sendViaUI('Unverifiable', CMD);
    await new Promise((r) => setTimeout(r, 2000));
    const s = await mockState(p);
    assert(/could not be verified/.test(status), status);
    assert(s.sendClicks === 1, `clicks ${s.sendClicks}`);
    assert(await panel.isVisible('[data-testid=review]'), 'review banner visible');
    assert(await panel.isDisabled('[data-testid=send]'), 'send disabled until acknowledged');
    const blocked = await msg('send', { agentId: U.id, command: CMD });
    assert(blocked.data.code === 'needs-review', 'blocked before ack');
    await panel.screenshot({ path: path.join(evidenceDir, 'panel-unknown-outcome.png') });
    await panel.click('[data-testid=ack]');
    await panel.waitForSelector('[data-testid=review]', { state: 'detached' });
    const s2 = await mockState(p);
    assert(s2.sendClicks === 1, 'still exactly one click');
    return { status, sendClicks: s2.sendClicks, blockedCode: blocked.data.code };
  });

  const pageStates = [
    ['signed-out', 'signedout=1'],
    ['usage-limit', 'limit=usage'],
    ['conversation-limit', 'limit=conversation'],
    ['input-unavailable', 'disabled=1'],
    ['submit-unavailable', 'nosend=1'],
  ];
  for (const [code, q] of pageStates) {
    await t(`Page state handled safely: ${code}`, async () => {
      const id = `st-${code}`;
      const p = await openMock(id, q);
      const S = await register(M(id), `State ${code}`);
      const r = await msg('send', { agentId: S.id, command: CMD });
      const clicks = await p.evaluate(() => window.__mock.sendClicks);
      assert(r.data.code === code && clicks === 0, JSON.stringify(r.data));
      await p.close();
      return { result: r.data.code, sendClicks: clicks };
    });
  }

  await t('Network failure handled safely', async () => {
    await context.setOffline(true);
    const r = await msg('send', { agentId: A.id, command: CMD });
    await context.setOffline(false);
    assert(r.data.code === 'network-offline', JSON.stringify(r.data));
    return { result: r.data.code };
  });

  await t('Insertion fallback (no paste handler → execCommand) still single, verified', async () => {
    const p = await openMock('nopaste', 'nopaste=1');
    const N = await register(M('nopaste'), 'NoPaste');
    await p.bringToFront();
    const r = await msg('send', { agentId: N.id, command: CMD });
    const s = await mockState(p);
    assert(r.data.status === 'verified' && s.submitted.length === 1 && s.submitted[0] === CMD, JSON.stringify(r.data));
    await p.close();
    return { result: r.data.status, insertMethods: r.data.detail.insertMethods };
  });

  await t('Older ChatGPT markup still supported (legacy selectors)', async () => {
    const p = await openMock('legacy', 'legacy=1');
    const L = await register(M('legacy'), 'Legacy');
    const r = await msg('send', { agentId: L.id, command: CMD });
    const s = await mockState(p);
    assert(r.data.status === 'verified' && s.submitted.length === 1, JSON.stringify(r.data));
    await p.close();
    return { result: r.data.status };
  });

  await t('Live ChatGPT path (https://chatgpt.com URL, intercepted locally): seed, binding, gating, single verified send, rate limit', async () => {
    // No request reaches the internet: Playwright serves the mock for chatgpt.com in this test browser only.
    await context.route('https://chatgpt.com/**', async (route) => {
      const u = new URL(route.request().url());
      if (u.pathname === '/mock/mock.js') return route.fulfill({ contentType: 'text/javascript', body: await readFile(path.join(root, 'tests/mock/mock.js')) });
      return route.fulfill({ contentType: 'text/html', body: await readFile(path.join(root, 'tests/mock/conversation.html')) });
    });
    const seeded = await agentByName('DRVO Test Agent');
    assert(seeded && seeded.source === 'seed' && seeded.environment === 'Test' && seeded.targetId === 'chatgpt', 'seeded agent present');
    const live = await context.newPage();
    await live.goto(seeded.conversationUrl);
    await live.waitForSelector('.composer .ProseMirror');
    await panel.waitForFunction(() => [...document.querySelectorAll('[data-testid=agent]')].some((e) => e.textContent.includes('DRVO Test Agent') && e.textContent.includes('Connected')));
    // Automatic readiness: the injected observer updates the badge with NO Refresh Status click.
    const readinessSel = `[data-agent-id="${seeded.id}"] [data-testid=prompt-readiness]`;
    await live.locator('#composer').evaluate((root) => {
      const voice = document.createElement('button');
      voice.setAttribute('aria-label', 'Start Voice');
      root.append(voice);
    });
    await panel.waitForFunction((sel) => document.querySelector(sel)?.textContent === 'Ready', readinessSel, { timeout: 20000 });
    await live.locator('#composer').evaluate((root) => {
      const stop = document.createElement('button');
      stop.setAttribute('aria-label', 'Stop generating response');
      root.append(stop);
    });
    await panel.waitForFunction((sel) => document.querySelector(sel)?.textContent === 'Not Ready', readinessSel, { timeout: 20000 });
    await live.locator('button[aria-label="Stop generating response"]').evaluate((button) => button.remove());
    await panel.waitForFunction((sel) => document.querySelector(sel)?.textContent === 'Ready', readinessSel, { timeout: 20000 });
    assert((await mockState(live)).sendClicks === 0, 'automatic readiness checks never click Send');
    const r1 = await msg('send', { agentId: seeded.id, command: CMD, liveConfirmed: true });
    assert(r1.data.code === 'live-disabled', `r1 ${JSON.stringify(r1.data)}`);
    await panel.check('[data-testid=live-enabled]');
    await panel.waitForFunction(async () => (await chrome.storage.local.get('settings')).settings.liveEnabled === true);
    // Explicit-confirmation path is verified with auto-confirm OFF.
    await msg('setSettings', { patch: { liveAutoConfirm: false } });
    const r2 = await msg('send', { agentId: seeded.id, command: CMD, liveConfirmed: false });
    assert(r2.data.code === 'live-not-confirmed', `r2 ${JSON.stringify(r2.data)}`);
    await selectAgent('DRVO Test Agent');
    await panel.click('[data-testid=insert-test]');
    assert(await panel.isDisabled('[data-testid=send]'), 'send disabled until confirmed');
    await panel.check('[data-testid=live-confirm]');
    await panel.click('[data-testid=send]');
    await panel.waitForFunction(() => /verified|failed|could not|stopped/i.test(document.querySelector('[data-testid=status]').textContent));
    const status = await panel.textContent('[data-testid=status]');
    const st = await mockState(live);
    assert(/verified/.test(status) && st.submitted.length === 1 && st.submitted[0] === CMD && st.sendClicks === 1 && !st.decoyClicks, `status ${status} ${JSON.stringify(st)}`);
    assert(!(await panel.isChecked('[data-testid=live-confirm]')), 'confirmation is single-use');
    const r3 = await msg('send', { agentId: seeded.id, command: CMD, liveConfirmed: true });
    assert(r3.data.code === 'live-rate-limited', `r3 ${JSON.stringify(r3.data)}`);
    // Auto-confirm ON: a live send needs no per-send tick and no liveConfirmed flag. Proven on the
    // seeded PROJECT conversation (project-path binding) — all other guards still apply.
    await msg('setSettings', { patch: { liveAutoConfirm: true } });
    const proj = await agentByName('DRVO Project Test Agent');
    assert(proj && proj.targetId === 'chatgpt', 'seeded project agent present');
    const live2 = await context.newPage();
    await live2.goto(`${proj.conversationUrl}?ui=live`);
    await live2.waitForSelector('.composer .ProseMirror');
    await panel.waitForFunction((id) => [...document.querySelectorAll('[data-testid=agent]')].some((e) => e.dataset.agentId === id && e.textContent.includes('Connected')), proj.id, { timeout: 20000 });
    await panel.waitForFunction((sel) => document.querySelector(sel)?.textContent === 'Ready', `[data-agent-id="${proj.id}"] [data-testid=prompt-readiness]`, { timeout: 20000 });
    const r4 = await msg('send', { agentId: proj.id, command: CMD });
    assert(r4.data?.status === 'verified', `auto-confirm send ${JSON.stringify(r4.data)}`);
    const st2 = await mockState(live2);
    assert(st2.submitted.length === 1 && st2.submitted[0] === CMD, `auto-confirm submitted ${JSON.stringify(st2.submitted)}`);
    await live2.close();
    await panel.uncheck('[data-testid=live-enabled]');
    await panel.screenshot({ path: path.join(evidenceDir, 'panel-live-path-intercepted.png') });
    await live.close();
    await context.unroute('https://chatgpt.com/**');
    return { gating: [r1.data.code, r2.data.code], status, submitted: st.submitted, rateLimit: r3.data.code };
  });

  await t('Self-verifying live harness: identity check, probe, single submit, refusals', async () => {
    await context.route('https://chatgpt.com/**', async (route) => {
      const u = new URL(route.request().url());
      if (u.pathname === '/mock/mock.js') return route.fulfill({ contentType: 'text/javascript', body: await readFile(path.join(root, 'tests/mock/mock.js')) });
      return route.fulfill({ contentType: 'text/html', body: await readFile(path.join(root, 'tests/mock/conversation.html')) });
    });
    const P = '/c/0f0f0f0f-1111-2222-3333-444444444444';
    const page = await context.newPage();
    await page.goto(`https://chatgpt.com${P}`);
    await page.waitForSelector('.composer .ProseMirror');
    const run = (snip) => page.evaluate(`(async () => { ${snip.replace(/await __drvoRun\(\);$/, 'return await __drvoRun();')} })()`);
    const probe = await run(buildHarness({ path: P, probe: true }).snippet);
    assert(probe.identity.fnMatch && probe.identity.selMatch && probe.result.status === 'ok', `probe ${JSON.stringify(probe)}`);
    const tampered = buildHarness({ path: P }).snippet.replace('// exactly once', '// exactly once (tampered)');
    const t1 = await run(tampered);
    assert(t1.status === 'refused' && t1.reason === 'engine identity mismatch', `tampered ${JSON.stringify(t1)}`);
    const wrong = await run(buildHarness({ path: '/c/99999999-0000-0000-0000-000000000000' }).snippet);
    assert(wrong.status === 'refused' && wrong.reason === 'wrong conversation', `wrong ${JSON.stringify(wrong)}`);
    const sub = await run(buildHarness({ path: P }).snippet);
    const again = await run(buildHarness({ path: P }).snippet);
    const st = await mockState(page);
    assert(sub.result.status === 'verified' && again.status === 'refused' && st.submitted.length === 1 && st.sendClicks === 1, `sub ${JSON.stringify(sub)} again ${JSON.stringify(again)} ${JSON.stringify(st)}`);
    await page.close();
    await context.unroute('https://chatgpt.com/**');
    return { probe: probe.result.status, identity: probe.identity, tampered: t1.reason, wrongConversation: wrong.reason, submit: sub.result.status, secondRun: again.reason };
  });

  await t('Phase 02 workspace on local mock pages: project, roles via UI, task with acceptance criteria, automatic run with supervisor rework, verified progress, pause/resume, checkpoint', async () => {
    const pa = await openMock('orch-a'), ps = await openMock('orch-sup', 'rework=1');
    const OA = await register(M('orch-a'), 'Exec A', 'Sim Project');
    const OS = await register(M('orch-sup'), 'Supervisor', 'Sim Project');
    const ws = await context.newPage();
    await ws.setViewportSize({ width: 1600, height: 1100 });
    await ws.goto(`chrome-extension://${extId}/src/ui/sidepanel.html?view=workspace`);
    await ws.locator('#workspace-advanced').click();
    await ws.evaluate(`document.getElementById('advanced-workspace').open = true`);
    await ws.waitForSelector('[data-testid=orchestration]', { state: 'visible' });
    await ws.fill('[data-testid=project-name]', 'Sim Project');
    await ws.click('[data-testid=project-create]');
    await ws.waitForFunction(() => [...document.querySelectorAll('[data-testid=orch-project] strong')].some((e) => e.textContent.includes('Sim Project')));
    await ws.click('[data-testid=assign-box] summary');
    for (const [agent, role] of [[OA, 'executor'], [OS, 'supervisor']]) {
      await ws.selectOption('[data-testid=assign-agent]', agent.id);
      await ws.selectOption('[data-testid=assign-role]', role);
      await ws.click('[data-testid=assign-submit]');
      await ws.waitForSelector(`[data-testid=team-agent][data-agent-id="${agent.id}"]`);
    }
    await ws.click('[data-testid=task-form-box] summary');
    await ws.fill('[data-testid=tf-title]', 'Login form');
    await ws.fill('[data-testid=tf-req]', 'Email + password with validation');
    await ws.selectOption('[data-testid=tf-exec]', OA.id);
    await ws.selectOption('[data-testid=tf-sup]', OS.id);
    await ws.fill('[data-testid=tf-crit]', 'form renders\nvalidation errors shown');
    await ws.click('[data-testid=tf-create]');
    await ws.waitForSelector('[data-testid=task] >> text=Login form');
    const prog0 = await ws.textContent('[data-testid=task] [data-testid=task-progress]');
    assert(/^0\/2 verified/.test(prog0), `initial progress ${prog0}`);
    await ws.click('[data-testid=orch-start]');
    await ws.waitForFunction(() => document.querySelector('[data-testid=orch-run]').textContent === 'running');
    await ws.click('[data-testid=orch-pause]');
    await ws.waitForFunction(() => document.querySelector('[data-testid=orch-run]').textContent === 'paused');
    await ws.click('[data-testid=orch-resume]');
    await ws.waitForSelector('[data-testid=task][data-status=accepted]', { timeout: 90000 });
    const prog = await ws.textContent('[data-testid=task] [data-testid=task-progress]');
    assert(/^2\/2 verified/.test(prog), `final progress ${prog}`);
    await ws.click('[data-testid=task] [data-testid=task-toggle]');
    const crit = await ws.$$eval('[data-testid=criterion]', (els) => els.map((e) => e.dataset.state + ' ' + e.textContent));
    assert(crit.length === 2 && crit.every((c) => c.startsWith('verified') && /evidence/.test(c)), `criteria ${crit}`);
    const sa = await mockState(pa), ss = await mockState(ps);
    assert(sa.submitted.length === 2 && /REWORK NOTES/.test(sa.submitted[1]), `executor got work + one rework round: ${sa.submitted.length}`);
    assert(ss.submitted.length === 2 && ss.submitted.every((x) => x.startsWith('REVIEW ')), 'supervisor reviewed twice');
    const snap = (await msg('orchStatus')).data;
    const monitor = ws.locator(`[data-testid=conversation-monitor-agent][data-agent-id="${OA.id}"]`);
    await monitor.getByText(/2 verified this session/).waitFor();
    assert(snap.conversationMonitor[OA.id].state === 'READY' && snap.conversationMonitor[OS.id].completed === 2,
      'independent mock cycle summaries reach Workspace');
    const t0 = Object.values(snap.tasks).find((x) => x.title === 'Login form' && x.id === x.rootId);
    assert(t0.criteria.every((c) => c.evidence.some((e) => e.kind === 'supervisor-rework')) && t0.criteria.every((c) => c.state === 'verified'), 'rework evidence preserved');
    const cp = (await storage())['orchestrator.v2'];
    assert(cp && cp.schema === 2 && cp.tasks[t0.id], 'checkpoint persisted (schema 2)');
    assert(!(await storage()).orchestratorCheckpoint, 'v0.1.0 checkpoint key untouched (absent in a fresh profile)');
    await ws.screenshot({ path: path.join(evidenceDir, 'workspace-mock-pages-task.png'), fullPage: true });
    await ws.click('[data-testid=orch-stop]');
    await ws.close(); await pa.close(); await ps.close();
    return { progress: prog, executorMessages: sa.submitted.length, supervisorMessages: ss.submitted.length };
  });

  await t('Phase 02 ChatGPT agents (chatgpt.com URLs intercepted locally): multiple bindings incl. a Project conversation, prepared instruction, task-associated confirmed send, duplicate/wrong-association refusal, operator result + review, verified progress, handover, conversation replacement keeps identity', async () => {
    await context.route('https://chatgpt.com/**', async (route) => {
      const u = new URL(route.request().url());
      if (u.pathname === '/mock/mock.js') return route.fulfill({ contentType: 'text/javascript', body: await readFile(path.join(root, 'tests/mock/mock.js')) });
      return route.fulfill({ contentType: 'text/html', body: await readFile(path.join(root, 'tests/mock/conversation.html')) });
    });
    const urlE = 'https://chatgpt.com/c/aaaaaaaa-0000-4000-8000-000000000001';
    const urlS = 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef-drvo-test/c/bbbbbbbb-0000-4000-8000-000000000002';
    const urlR = 'https://chatgpt.com/c/cccccccc-0000-4000-8000-000000000003';
    const open = async (u) => { const p = await context.newPage(); await p.goto(u); await p.waitForSelector('.composer .ProseMirror'); return p; };
    const pE = await open(urlE), pS = await open(urlS);
    LE = await register(urlE, 'ChatGPT Executor', 'Live P');
    LS = await register(urlS, 'ChatGPT Supervisor (project chat)', 'Live P');
    assert(LS.conversationUrl === urlS && LS.connection === 'connected', 'project conversation bound by its own URL');
    const proj = (await msg('createProject', { name: 'Live P' })).data.id;
    LIVE_PROJECT = proj;
    assert((await msg('assignAgent', { agentId: LE.id, projectId: proj, role: 'executor' })).ok);
    assert((await msg('assignAgent', { agentId: LS.id, projectId: proj, role: 'supervisor' })).ok);
    const workerCard = panel.locator('[data-testid=agent][data-agent-id="' + LE.id + '"]');
    await workerCard.locator('[data-testid=supervisor-summary]').waitFor();
    await workerCard.locator('[data-testid=configure-supervisor]').click();
    await panel.selectOption('[data-testid=supervisor-picker]', LS.id);
    await panel.click('[data-testid=dlg-ok]');
    await panel.waitForFunction((id) => document.querySelector('[data-testid=agent][data-agent-id="' + id + '"] [data-testid=supervisor-summary]')?.textContent.includes('ChatGPT Supervisor'), LE.id);
    assert((await msg('orchStatus')).data.agents[LE.id].defaultSupervisorId === LS.id, 'primary Agents card persisted supervisor');
    await msg('setSettings', { patch: { liveEnabled: true, liveAutoConfirm: false } });
    await msg('orchStart'); // the previous test ended with "Stop all": nothing new is prepared until started again
    const task = (await msg('createTask', { projectId: proj, title: 'Checkout page', requirements: 'Card payments', executorId: LE.id, criteria: ['card form', 'error states'] })).data.id;
    let snap = (await msg('orchStatus')).data;
    assert(snap.tasks[task].status === 'awaiting-operator' && /Checkout page/.test(snap.tasks[task].prepared), 'instruction prepared, nothing sent');
    assert((await mockState(pE)).submitted.length === 0, 'engine sent nothing on its own');
    const untracked = await msg('send', { agentId: LE.id, command: snap.tasks[task].prepared, liveConfirmed: true });
    assert(!untracked.ok && untracked.error === 'task-step-not-associated', `prepared text cannot be sent untracked: ${JSON.stringify(untracked)}`);

    const ws = await context.newPage();
    await ws.setViewportSize({ width: 1600, height: 1100 });
    await ws.goto(`chrome-extension://${extId}/src/ui/sidepanel.html?view=workspace`);
    await ws.locator('#workspace-advanced').click();
    await ws.evaluate(`document.getElementById('advanced-workspace').open = true`);
    await ws.waitForSelector('[data-testid=orchestration]', { state: 'visible' });
    await ws.click(`[data-testid=orch-project][data-project-id="${proj}"] strong`);
    await ws.waitForSelector(`[data-testid=task][data-task-id="${task}"] [data-testid=act-load]`);
    await ws.click(`[data-testid=task][data-task-id="${task}"] [data-testid=act-load]`);
    await ws.waitForFunction(() => /Checkout page/.test(document.querySelector('[data-testid=cmd]').value) && !document.querySelector('[data-testid=task-step]').hidden);
    assert(await ws.isDisabled('[data-testid=send]'), 'send disabled until the single live send is confirmed');
    await ws.check('[data-testid=live-confirm]');
    await ws.click('[data-testid=send]');
    await ws.waitForFunction(() => /verified|failed|could not/i.test(document.querySelector('[data-testid=status]').textContent));
    const st1 = await ws.textContent('[data-testid=status]');
    const mE = await mockState(pE);
    assert(/verified/.test(st1) && mE.submitted.length === 1 && /Checkout page/.test(mE.submitted[0]) && mE.sendClicks === 1, `task send ${st1} ${JSON.stringify(mE.submitted)}`);
    const dup = await msg('send', { agentId: LE.id, command: 'x', liveConfirmed: true, unitId: task });
    assert(!dup.ok && dup.error === 'not-awaiting-send', `duplicate refused: ${JSON.stringify(dup)}`);
    const wrong = await msg('send', { agentId: LS.id, command: 'x', liveConfirmed: true, unitId: task });
    assert(!wrong.ok && wrong.error === 'wrong-task-association', `wrong association refused: ${JSON.stringify(wrong)}`);
    assert((await mockState(pE)).submitted.length === 1 && (await mockState(pS)).submitted.length === 0, 'refusals sent nothing');

    // operator records the executor's result (claims are not progress)
    await ws.click(`[data-testid=task][data-task-id="${task}"] [data-testid=act-record]`);
    await ws.check('[data-testid=dlg-claimed] input >> nth=0');
    await ws.check('[data-testid=dlg-claimed] input >> nth=1');
    await ws.fill('[data-testid=dlg-summary]', 'Implemented card form and error states');
    await ws.fill('[data-testid=dlg-commits]', 'abc1234');
    await ws.click('[data-testid=dlg-ok]');
    await ws.waitForFunction((id) => /0\/2 verified · 2 awaiting verification/.test(document.querySelector(`[data-testid=task][data-task-id="${id}"] [data-testid=task-progress]`)?.textContent || ''), task);
    snap = (await msg('orchStatus')).data;
    const rev = snap.awaitingOperator.find((x) => x.kind === 'review');
    assert(rev && rev.agentId === LS.id && /abc1234/.test(snap.tasks[rev.taskId].prepared), 'review prepared for the supervisor with the evidence refs');
    await ws.click(`[data-testid=q-op][data-task-id="${rev.taskId}"] [data-testid=q-load]`);
    await ws.waitForFunction(() => /Criteria claimed complete/.test(document.querySelector('[data-testid=cmd]').value));
    await ws.check('[data-testid=live-confirm]');
    await ws.click('[data-testid=send]');
    await ws.waitForFunction(() => /Submitted once and verified/.test(document.querySelector('[data-testid=status]').textContent));
    assert((await mockState(pS)).submitted.length === 1, 'supervisor (project conversation) received the review once');
    await ws.click(`[data-testid=q-op][data-task-id="${rev.taskId}"] [data-testid=q-record]`);
    await ws.selectOption('[data-testid=dlg-verdict]', 'approved');
    await ws.fill('[data-testid=dlg-evidence]', 'Supervisor replied APPROVED at 10:41');
    await ws.click('[data-testid=dlg-ok]');
    await ws.waitForSelector(`[data-testid=task][data-task-id="${task}"][data-status=accepted]`);
    const prog = await ws.textContent(`[data-testid=orch-project][data-project-id="${proj}"] [data-testid=orch-project-progress]`);
    assert(/^100% verified · 2\/2 criteria/.test(prog), `project progress ${prog}`);
    await ws.screenshot({ path: path.join(evidenceDir, 'workspace-chatgpt-operator-flow.png'), fullPage: true });

    // availability: closing the supervisor tab is detected
    await pS.close();
    await ws.waitForFunction((id) => /unavailable \(tab-closed\)/.test(document.querySelector(`[data-testid=team-agent][data-agent-id="${id}"] [data-testid=agent-state]`)?.textContent || ''), LS.id);

    // handover + replacement conversation: same identity, project, tasks
    await ws.click(`[data-testid=team-agent][data-agent-id="${LE.id}"] [data-testid=agent-handover]`);
    await ws.waitForFunction(() => /DRVO CONTEXT HANDOVER/.test(document.querySelector('[data-testid=handover]').textContent));
    const handover = await ws.textContent('[data-testid=handover]');
    assert(/Checkout page/.test(handover) && /Verified completed work: card form; error states/.test(handover) && /commits: abc1234/.test(handover), 'handover content');
    const pR = await open(urlR);
    const tabR = await panel.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u).id, urlR);
    const rep = await msg('replaceConversation', { agentId: LE.id, tabId: tabR, reason: 'conversation too long' });
    assert(rep.ok, JSON.stringify(rep));
    const regE = await agentByName('ChatGPT Executor');
    assert(regE.id === LE.id && regE.conversationUrl === urlR && regE.previousConversations[0].conversationUrl === urlE, 'registry identity kept, conversation replaced');
    snap = (await msg('orchStatus')).data;
    const ctx = Object.values(snap.tasks).find((x) => x.kind === 'context' && x.agentId === LE.id);
    assert(ctx.status === 'awaiting-operator' && /DRVO CONTEXT HANDOVER/.test(ctx.prepared), 'handover prepared first for the new conversation');
    assert(snap.tasks[task].agentId === LE.id && snap.agents[LE.id].conversations.length === 1, 'tasks stay with the same agent');
    assert((await msg('operatorSentManually', { unitId: ctx.id, agentId: LE.id })).ok, 'manual-send path recorded');
    assert((await msg('operatorResult', { unitId: ctx.id, result: {} })).ok);
    await msg('setSettings', { patch: { liveEnabled: false, liveAutoConfirm: true } });
    assert((await storage()).settings.liveEnabled === false, 'live setting restored to disabled');
    await ws.close(); await pE.close(); await pR.close();
    await context.unroute('https://chatgpt.com/**');
    return { projectProgress: prog, handoverChars: handover.length, refusals: [untracked.error, dup.error, wrong.error] };
  });

  await t('Phase 02 MOCK coordination demo: independent vs dependent subtasks, contract, direct request, conflict, rework, context handover, approval, delivery, searchable history + audit export', async () => {
    const ws = await context.newPage();
    await ws.setViewportSize({ width: 1600, height: 1100 });
    await ws.goto(`chrome-extension://${extId}/src/ui/sidepanel.html?view=workspace`);
    await ws.locator('#workspace-advanced').click();
    await ws.evaluate(`document.getElementById('advanced-workspace').open = true`);
    await ws.waitForSelector('[data-testid=orchestration]', { state: 'visible' });
    const cells = await ws.$$eval('[data-testid=cap-cell]', (els) => els.map((e) => ({ a: e.dataset.adapter, c: e.dataset.cap, av: e.dataset.available, t: e.textContent })));
    const cell = (a, c) => cells.find((x) => x.a === a && x.c === c);
    // ChatGPT stays non-autonomous; only bounded last-reply capture (Auto Pilot) is readable.
    assert(cell('chrome-chatgpt', 'autonomousExecution').av === 'false' && cell('chrome-chatgpt', 'readResponse').av === 'true' && cell('chrome-chatgpt', 'taskContext').av === 'false', 'ChatGPT autonomy / task reading not available');
    assert(/per-send/.test(cell('chrome-chatgpt', 'preparedInstructions').t), 'prepared instructions need per-send approval');
    assert(cells.filter((x) => x.a === 'official-api').every((x) => x.av === 'false'), 'official API shows nothing as available');
    await msg('orchStop'); // the demo is loaded into a stopped engine, then started explicitly
    await ws.click('[data-testid=orch-load-demo]');
    await ws.waitForFunction(() => document.querySelectorAll('[data-testid=orch-project][data-project-id^="demo-"]').length === 2);
    const names = await ws.$$eval('[data-testid=orch-project][data-project-id^="demo-"] strong', (els) => els.map((e) => e.textContent));
    assert(names.every((n) => n.includes('[MOCK]')), `demo projects clearly marked: ${names}`);
    await ws.click('[data-testid=orch-project][data-project-id="demo-cut-salon"] strong');
    await ws.click('[data-testid=orch-start]');
    await ws.waitForSelector('[data-testid=orch-approval][data-task-id="demo-cs-int"] [data-testid=orch-approve]', { timeout: 120000 });
    const progText = async (pid) => ws.textContent(`[data-testid=orch-project][data-project-id="${pid}"] [data-testid=orch-project-progress]`);
    const csMid = await progText('demo-cut-salon');
    assert(/^87% verified · 13\/15 criteria/.test(csMid), `Cut Salon progress before approval: ${csMid}`);
    const ctxRows = await ws.$$eval('[data-testid=orch-context]', (els) => els.map((e) => e.textContent));
    assert(ctxRows.some((r) => /Executor A/.test(r) && /previous: 1/.test(r)), `conversation replaced, identity kept: ${ctxRows}`);
    await ws.click('[data-testid=tab-comms]');
    await ws.waitForSelector('[data-testid=contract][data-state=agreed]');
    const comms = await ws.$$eval('[data-testid=comm]', (els) => els.map((e) => `${e.dataset.kind}/${e.dataset.state}: ${e.textContent}`));
    assert(comms.some((c) => c.startsWith('request/answered')) && comms.some((c) => c.startsWith('answer/')), `request answered: ${comms}`);
    assert((await ws.$$('[data-testid=decision]')).length >= 1, 'decision recorded');
    await ws.screenshot({ path: path.join(evidenceDir, 'workspace-demo-communication.png'), fullPage: true });
    await ws.click('[data-testid=tab-delivery]');
    const conflicts = await ws.$$eval('[data-testid=conflict]', (els) => els.map((e) => e.textContent));
    assert(conflicts.some((c) => /db:customers/.test(c)), `conflict listed: ${conflicts}`);
    assert((await ws.getAttribute('[data-testid=delivery-state]', 'data-ready')) === 'false', 'not ready before integration tests');
    await ws.click('[data-testid=tab-tasks]');
    await ws.screenshot({ path: path.join(evidenceDir, 'workspace-demo-awaiting-approval.png'), fullPage: true });
    const { log } = await storage();
    const evs = log.map((e) => e.event + ' ' + e.msg);
    assert(evs.some((e) => /orch.context.restored/.test(e)), 'context handover logged');
    assert(evs.some((e) => /orch.supervisor.rework/.test(e) && /tiers/.test(e)), 'supervisor rework on Cut Club tiers logged');
    await ws.click('[data-testid=orch-approval][data-task-id="demo-cs-int"] [data-testid=orch-approve]');
    await ws.waitForFunction(() => {
      const t = (pid) => document.querySelector(`[data-testid=orch-project][data-project-id="${pid}"] [data-testid=orch-project-progress]`)?.textContent || '';
      return t('demo-cut-salon').startsWith('100%') && t('demo-opal-poolside').startsWith('100%');
    }, null, { timeout: 60000 });
    await ws.click('[data-testid=tab-delivery]');
    await ws.waitForFunction(() => document.querySelector('[data-testid=delivery-state]')?.dataset.ready === 'true');
    await ws.click('[data-testid=tab-history]');
    // Two overlapping requests: an empty search and the intended filtered search.
    // A response for the first must not repopulate or mix into the second.
    await ws.evaluate(() => {
      const field=document.querySelector('[data-testid=hist-text]');
      const form=document.querySelector('[data-testid=hist-form]');
      field.value='';
      form.requestSubmit();
      field.value='rewards-ledger-api';
      form.requestSubmit();
    });
    await ws.waitForSelector('[data-testid=hist-item]');
    const hits = await ws.$$eval('[data-testid=hist-item]', (els) => els.map((e) => e.dataset.cls + ' ' + e.textContent));
    assert(hits.length >= 1 && hits.every((h) => /rewards-ledger-api/i.test(h)), `history search: ${hits.length}`);
    const exp = (await msg('historyExport', {})).data;
    assert(exp.format === 'drvo-audit/1' && exp.count > 5, `audit export ${exp.count}`);
    await ws.screenshot({ path: path.join(evidenceDir, 'workspace-demo-history.png'), fullPage: true });
    const snap = (await msg('orchStatus')).data;
    await ws.click('[data-testid=tab-tasks]');
    await ws.screenshot({ path: path.join(evidenceDir, 'workspace-demo-complete.png'), fullPage: true });
    await ws.click('[data-testid=orch-stop]');
    await ws.waitForFunction(() => document.querySelector('[data-testid=orch-run]').textContent.startsWith('stopped'));
    await ws.click('[data-testid=orch-delete-demo]');
    await ws.waitForFunction(() => document.querySelectorAll('[data-testid=orch-project][data-project-id^="demo-"]').length === 0);
    await ws.close();
    return { midProgress: csMid, overall: snap.progress.overall, conflicts: conflicts.length, historyHits: hits.length, auditRecords: exp.count };
  });

  await t('Activity log (bounded rolling list) and execution history (retention-managed) record controller events', async () => {
    const { log } = await storage();
    assert(log.length <= 200, 'side-panel log stays bounded');
    const h = (await msg('historyQuery', { limit: 500 })).data;
    let items = h.items, cursor = h.nextCursor;
    while (cursor) { const r = (await msg('historyQuery', { limit: 500, before: cursor })).data; items = items.concat(r.items); cursor = r.nextCursor; }
    const events = new Set(items.map((e) => e.type));
    for (const e of ['agent.seeded', 'agent.added', 'agent.selected', 'tab.validated', 'command.prepared', 'submission.attempted', 'submission.verified', 'submission.failed', 'connection.lost', 'operation.stopped', 'submission.unknown', 'task.send.verified', 'agent.conversation-replaced'])
      assert(events.has(e), `history has ${e}`);
    assert(items.filter((e) => e.type.startsWith('submission.')).every((e) => e.cls === 'audit'), 'submissions are audit records');
    const st = (await msg('historyStats')).data;
    return { logEntries: log.length, historyRecords: items.length, audit: st.audit, diag: st.diag, dedupFolded: st.removed.dedup, historyKB: +(st.bytes / 1024).toFixed(1) };
  });

  await t('Persistence after reopening the controller and after browser restart', async () => {
    const before = await storage();
    await panel.close();
    panel = await openPanel();
    const reopened = await storage();
    assert(reopened.agents.length === before.agents.length && reopened.settings.selectedAgentId === before.settings.selectedAgentId, 'panel reopen');
    await context.close();
    await launch();
    await panel.waitForFunction(() => document.querySelectorAll('[data-testid=agent]').length > 0);
    const restarted = await storage();
    assert(restarted.agents.length === before.agents.length, 'agents survive restart');
    assert(restarted.agents.map((a) => a.id).join() === before.agents.map((a) => a.id).join(), 'same agent ids');
    // Restore binding after restart: reopen Alpha's conversation in a new tab and send.
    const alpha2 = await openMock('alpha');
    const r = await msg('send', { agentId: A.id, command: CMD });
    const s = await mockState(alpha2);
    assert(r.data.status === 'verified' && s.submitted.length === 1, `post-restart send ${JSON.stringify(r.data)}`);
    // Phase 02: identities, roles, projects and bindings (incl. the ChatGPT Project conversation) survive the restart
    const o = (await msg('orchStatus')).data;
    assert(o.projects[LIVE_PROJECT] && o.agents[LE.id].role === 'executor' && o.agents[LS.id].role === 'supervisor' && o.agents[LS.id].projectId === LIVE_PROJECT, 'roles and project survive');
    assert(['idle', 'paused', 'stopped'].includes(o.run), 'nothing auto-resumed');
    await context.route('https://chatgpt.com/**', async (route) => route.fulfill({ contentType: 'text/html', body: await readFile(path.join(root, 'tests/mock/conversation.html')) }));
    const sAgent = restarted.agents.find((a) => a.id === LS.id);
    const pS2 = await context.newPage();
    await pS2.goto(sAgent.conversationUrl);
    await msg('revalidate');
    const after = (await storage()).agents.find((a) => a.id === LS.id);
    assert(after.connection === 'connected' && after.tabId !== sAgent.tabId, `project conversation rebound after restart: ${after.connection}`);
    await context.unroute('https://chatgpt.com/**');
    await panel.screenshot({ path: path.join(evidenceDir, 'panel-after-restart.png') });
    return { agents: restarted.agents.length, connectionsAfterRestart: restarted.agents.map((a) => `${a.name}:${a.connection}`), postRestartSend: r.data.status, projectConversationRebound: after.connection };
  });


  await t('Agent Loop UI: three workers, manual Supervisor dispatch, parallel reports, fourth worker and persisted links', async () => {
    const pages=await Promise.all(['supervisor','a','b','c','d'].map(id=>openMock('relay-e2e-'+id)));
    const [s,a,b,c,d]=pages;
    const loop=await context.newPage();
    const status=async()=>{const r=await msg('relayStatus');assert(r.ok,JSON.stringify(r));return r.data;};
    const wait=async(fn,label)=>{const end=Date.now()+45000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timed out: '+label+' '+JSON.stringify(await status()));};
    const next=async(page,text)=>page.evaluate(value=>{window.__mockNextReply=value;},text);
    try {
      await msg('setSettings',{patch:{liveEnabled:true}});
      await loop.goto('chrome-extension://'+extId+'/src/ui/agent-loop.html');
      await loop.waitForFunction(()=>!document.getElementById('add-worker').disabled);
      await loop.fill('#supervisor',M('relay-e2e-supervisor'));
      await loop.locator('[data-worker]').nth(0).fill(M('relay-e2e-a'));
      for(const name of ['b','c']){await loop.click('#add-worker');await loop.locator('[data-worker]').last().fill(M('relay-e2e-'+name));}
      await loop.click('#action');
      await wait(async()=>{const r=await status();return r?.status==='running'&&r.workers.length===3&&r.supervisor.phase==='idle';},'kickoff complete');
      await loop.reload();await loop.waitForFunction(()=>document.getElementById('action').textContent==='Stop'&&document.querySelectorAll('[data-worker]').length===3);
      assert(await loop.inputValue('#supervisor')===M('relay-e2e-supervisor'),'active links restored');
      const roster=(await status()).workers;
      await next(s,JSON.stringify({action:'dispatch',tasks:[{workerId:roster[0].id,text:'task A'},{workerId:roster[1].id,text:'task B'}]}));
      await s.locator('#composer-input').fill('Owner: execute two tasks');
      await s.locator('#btn-slot button[type=submit]').click();
      await wait(async()=> (await mockState(a)).submitted.includes('task A')&&(await mockState(b)).submitted.includes('task B'),'manual dispatch');
      assert((await mockState(c)).submitted.length===0,'third worker stays idle');
      await wait(async()=>{const r=await status();return r.rounds>=2&&r.supervisor.phase==='idle';},'parallel reports delivered');
      await next(s,JSON.stringify({action:'request_workers',count:1,reason:'review'}));
      await s.locator('#composer-input').fill('Owner: request review worker');
      await s.locator('#btn-slot button[type=submit]').click();
      await wait(async()=> (await status()).workerRequests?.length===1,'worker requested');
      await loop.waitForFunction(()=>document.getElementById('requests').textContent.includes('Workers Requested'));
      await loop.click('#add-worker');await loop.locator('[data-worker]').last().fill(M('relay-e2e-d'));await loop.click('#add-worker');
      await wait(async()=>{const r=await status();return r.workers.length===4&&r.supervisor.phase==='idle';},'fourth registered');
      let closed=c;
      for(let i=0;i<2;i++){
        await closed.close();
        await wait(async()=>{const registry=(await storage()).agents;return context.pages().some(p=>p.url()===M('relay-e2e-c'))&&registry.some(a=>a.conversationId==='relay-e2e-c'&&a.connection==='connected');},'closed worker reopened '+(i+1));
        closed=context.pages().find(p=>p.url()===M('relay-e2e-c'));await closed.waitForSelector('.composer .ProseMirror');
        assert((await mockState(closed)).submitted.length===0,'idle worker receives no replay');
      }
      await next(s,'DRVO_DONE');
      await s.locator('#composer-input').fill('Owner: finish');
      await s.locator('#btn-slot button[type=submit]').click();
      await wait(async()=> (await status()).status==='completed','completion');
      await loop.waitForFunction(()=>document.getElementById('status').textContent==='Completed');
      await loop.reload();await loop.waitForFunction(()=>document.querySelectorAll('[data-worker]').length===4);
      assert(await loop.inputValue('#supervisor')===M('relay-e2e-supervisor'),'links persisted');
      await loop.screenshot({path:path.join(evidenceDir,'agent-loop-four-workers.png')});
      const rounds=(await status()).rounds;
      await loop.click('#action');await wait(async()=>{const r=await status();return r?.status==='running'&&r.supervisor.phase==='idle';},'restart kickoff complete');
      await loop.click('#action');await wait(async()=> (await status()).status==='stopped','Stop persisted');
      await loop.reload();await loop.waitForFunction(()=>document.getElementById('status').textContent==='Stopped'&&document.querySelectorAll('[data-worker]').length===4);
      await loop.click('#add-worker');
      await loop.locator('.worker-type').last().selectOption('opencode');
      const projectDir=path.join(root,'tests','mock');
      const projectInput=loop.locator('[data-opencode-project]').last();
      await projectInput.waitFor();
      await projectInput.fill(projectDir);
      await loop.waitForFunction(async expected=>{
        const config=(await chrome.storage.local.get('agentLoop.links'))['agentLoop.links'];
        return config?.workers?.some(w=>w.type==='opencode'&&w.projectDir===expected);
      },projectDir);
      await loop.reload();
      await loop.waitForFunction(()=>document.querySelectorAll('.worker').length===5);
      assert(await loop.locator('[data-opencode-project]').last().inputValue()===projectDir,'OpenCode project directory persisted');
      const storedLinks=await loop.evaluate(async()=>(await chrome.storage.local.get('agentLoop.links'))['agentLoop.links']);
      assert(storedLinks.workers.some(w=>w.type==='opencode'&&w.projectDir===projectDir),'OpenCode project directory stored per worker');
      await loop.click('#add-worker');
      await loop.locator('.worker-type').last().selectOption('kilo');
      const kiloDir=path.join(root,'tests','mock');
      await loop.locator('[data-opencode-project]').last().fill(kiloDir);
      const modelInput=loop.locator('[data-cli-model]').last();
      assert(await modelInput.inputValue()==='kilo/upstage/solar-mini-4-5-free','Kilo default free model shown');
      await modelInput.fill('kilo/z-ai/glm-5.3:free');
      await loop.waitForFunction(async expected=>{
        const config=(await chrome.storage.local.get('agentLoop.links'))['agentLoop.links'];
        return config?.workers?.some(w=>w.type==='kilo'&&w.projectDir===expected&&w.model==='kilo/z-ai/glm-5.3:free');
      },kiloDir);
      await loop.reload();
      await loop.waitForFunction(()=>document.querySelectorAll('.worker').length===6);
      assert(await loop.locator('[data-cli-model]').last().inputValue()==='kilo/z-ai/glm-5.3:free','Kilo model persisted');
      await loop.click('#add-worker');
      await loop.locator('.worker-type').last().selectOption('claude');
      const claudeDir=path.join(root,'tests','mock');
      await loop.locator('[data-opencode-project]').last().fill(claudeDir);
      const claudeModel=loop.locator('[data-cli-model]').last();
      assert(await claudeModel.inputValue()==='sonnet','Claude default model shown');
      await claudeModel.fill('opus');
      await loop.waitForFunction(async expected=>{
        const config=(await chrome.storage.local.get('agentLoop.links'))['agentLoop.links'];
        return config?.workers?.some(w=>w.type==='claude'&&w.projectDir===expected&&w.model==='opus');
      },claudeDir);
      await loop.reload();
      await loop.waitForFunction(()=>document.querySelectorAll('.worker').length===7);
      assert(await loop.locator('[data-cli-model]').last().inputValue()==='opus','Claude model persisted');
      await loop.locator('#supervisor-type').selectOption('claude');
      await loop.locator('#supervisor-project').fill(claudeDir);
      const supModel=loop.locator('#supervisor-model');
      assert(await supModel.inputValue()==='sonnet','Claude supervisor default model shown');
      await supModel.fill('opus');
      await loop.waitForFunction(async expected=>{
        const config=(await chrome.storage.local.get('agentLoop.links'))['agentLoop.links'];
        return config?.supervisor?.type==='claude'&&config?.supervisor?.projectDir===expected&&config?.supervisor?.model==='opus'&&!config?.supervisorUrl;
      },claudeDir);
      await loop.reload();
      await loop.waitForFunction(()=>document.getElementById('supervisor-type')?.value==='claude'&&document.getElementById('supervisor-state')?.textContent==='Ready');
      assert(await loop.locator('#supervisor-project').inputValue()===claudeDir,'Claude supervisor project persisted');
      assert(await loop.locator('#supervisor-model').inputValue()==='opus','Claude supervisor model persisted');
      assert(await loop.locator('#supervisor-chat').isHidden(),'chat URL hidden for CLI supervisor');
      return {workers:4,rounds,manualDispatch:true,reconnectedTwice:true,completed:true,stopped:true,openCodeProjectPersisted:true,kiloModelPersisted:true,claudeModelPersisted:true,claudeSupervisorPersisted:true};
    }finally{await msg('relayStop').catch(()=>{});await msg('setSettings',{patch:{liveEnabled:false}}).catch(()=>{});await loop.close().catch(()=>{});for(const p of context.pages())if(p.url().includes('/mock/c/relay-e2e-'))await p.close().catch(()=>{});}
  });

  await t('Agent Loops dashboard: create tasks, filters, notes, duplicate/archive and independent run controls', async () => {
    const mockIds=['lt-a-sup','lt-a-w','lt-b-sup','lt-b-w'];
    const pages=await Promise.all(mockIds.map(id=>openMock(id)));
    const dash=await context.newPage();
    const waitFor=async(fn,label)=>{const end=Date.now()+45000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timed out: '+label+' '+JSON.stringify((await msg('agentTasksList')).data));};
    try {
      await msg('setSettings',{patch:{liveEnabled:true}});
      await dash.goto('chrome-extension://'+extId+'/src/ui/agent-loops.html');
      await dash.waitForFunction(()=>!!document.getElementById('new-task'));
      await dash.click('#new-task');
      await dash.waitForURL(/agent-loop\.html\?task=/);
      await dash.waitForFunction(()=>!document.getElementById('task-meta').hidden&&!document.getElementById('supervisor').disabled);
      await dash.fill('#task-name','Salon outreach');
      await dash.selectOption('#task-business','Cut Salon');
      await dash.selectOption('#task-priority','high');
      await dash.fill('#task-notes','Remember the launch offer');
      await dash.fill('#supervisor',M('lt-a-sup'));
      await dash.locator('[data-worker]').first().fill(M('lt-a-w'));
      await waitFor(async()=>{const t=(await msg('agentTasksList')).data.find(x=>x.name==='Salon outreach');return t?.business==='Cut Salon'&&t?.priority==='high'&&t?.notes==='Remember the launch offer'&&t?.links?.supervisorUrl===M('lt-a-sup')&&t?.links?.workers?.[0]?.url===M('lt-a-w');},'task A saved');
      const taskA=(await msg('agentTasksList')).data.find(x=>x.name==='Salon outreach');
      await dash.goto('chrome-extension://'+extId+'/src/ui/agent-loops.html');
      await dash.waitForFunction(id=>!!document.querySelector(`.card[data-task-id="${id}"]`),taskA.id);
      await dash.click('#new-task');
      await dash.waitForURL(/agent-loop\.html\?task=/);
      await dash.waitForFunction(()=>!document.getElementById('task-meta').hidden&&!document.getElementById('supervisor').disabled);
      await dash.fill('#task-name','DRVO patch');
      await dash.fill('#supervisor',M('lt-b-sup'));
      await dash.locator('[data-worker]').first().fill(M('lt-b-w'));
      await waitFor(async()=>{const t=(await msg('agentTasksList')).data.find(x=>x.name==='DRVO patch');return t?.supervisorUrl===M('lt-b-sup')&&t?.links?.workers?.[0]?.url===M('lt-b-w');},'task B saved');
      const taskB=(await msg('agentTasksList')).data.find(x=>x.name==='DRVO patch');
      await dash.goto('chrome-extension://'+extId+'/src/ui/agent-loops.html');
      await dash.waitForFunction(ids=>ids.every(id=>!!document.querySelector(`.card[data-task-id="${id}"]`)),[taskA.id,taskB.id]);
      const cardA=dash.locator(`.card[data-task-id="${taskA.id}"]`);
      assert((await cardA.locator('[data-field=name]').textContent())==='Salon outreach','task name shown');
      assert((await cardA.textContent()).includes('Cut Salon'),'business shown');
      assert((await cardA.locator('[data-field=priority]').textContent())==='high','priority shown');
      assert((await cardA.locator('[data-field=workers]').textContent())==='1','worker count shown');
      assert(/^\d+:\d\d$/.test(await cardA.locator('[data-field=elapsed]').textContent()),'elapsed shown');
      assert((await cardA.locator('[data-field=last-activity]').textContent()).length>0,'last activity shown');
      await dash.selectOption('#business-filter','Cut Salon');
      await dash.waitForFunction(id=>document.querySelectorAll('.card').length===1&&!!document.querySelector(`.card[data-task-id="${id}"]`),taskA.id);
      await dash.selectOption('#business-filter','');
      await dash.fill('#search','DRVO patch');
      await dash.waitForFunction(()=>document.querySelectorAll('.card').length===1&&document.querySelector('.card h2').textContent==='DRVO patch');
      await dash.fill('#search','');
      await dash.click('.tab[data-tab=completed]');
      await dash.waitForFunction(()=>document.getElementById('empty').hidden===false&&document.querySelectorAll('.card').length===0);
      await dash.click('.tab[data-tab=all]');
      await dash.waitForFunction(ids=>ids.every(id=>!!document.querySelector(`.card[data-task-id="${id}"]`)),[taskA.id,taskB.id]);
      await cardA.locator('[data-action=start]').click();
      await waitFor(async()=>{const t=(await msg('agentTasksList')).data.find(x=>x.id===taskA.id);return t?.status==='running';},'task A running');
      await dash.waitForFunction(id=>document.querySelector(`.card[data-task-id="${id}"]`)?.dataset.status==='running',taskA.id);
      assert((await msg('agentTasksList')).data.find(x=>x.id===taskB.id)?.status==='idle','task B stays idle');
      await dash.locator(`.card[data-task-id="${taskA.id}"] [data-action=pause]`).click();
      await waitFor(async()=> (await msg('agentTasksList')).data.find(x=>x.id===taskA.id)?.status==='paused','task A paused');
      await dash.locator(`.card[data-task-id="${taskA.id}"] [data-action=resume]`).click();
      await waitFor(async()=> (await msg('agentTasksList')).data.find(x=>x.id===taskA.id)?.status==='running','task A resumed');
      await dash.locator(`.card[data-task-id="${taskA.id}"] [data-action=stop]`).click();
      await waitFor(async()=> (await msg('agentTasksList')).data.find(x=>x.id===taskA.id)?.status==='stopped','task A stopped');
      await dash.locator(`.card[data-task-id="${taskA.id}"] [data-action=open]`).click();
      await dash.waitForURL(url=>url.pathname.endsWith('agent-loop.html')&&url.searchParams.get('task')===taskA.id);
      await dash.waitForFunction(()=>document.getElementById('task-name')?.value==='Salon outreach'&&document.getElementById('task-notes')?.value==='Remember the launch offer');
      assert(await dash.inputValue('#task-business')==='Cut Salon','task business restored');
      assert(await dash.inputValue('#task-priority')==='high','task priority restored');
      await dash.waitForFunction(()=>document.querySelectorAll('#activity-log li').length>1);
      await dash.click('#duplicate-task');
      await dash.waitForURL(url=>url.pathname.endsWith('agent-loop.html')&&url.searchParams.get('task')!==taskA.id);
      const dupId=new URL(dash.url()).searchParams.get('task');
      await dash.waitForFunction(()=>document.getElementById('task-name')?.value==='Salon outreach (copy)');
      await dash.click('#archive-task');
      await dash.waitForURL(/agent-loops\.html/);
      await dash.waitForFunction(([dupId,idA,idB])=>{const cards=[...document.querySelectorAll('.card')].map(c=>c.dataset.taskId);return !cards.includes(dupId)&&cards.includes(idA)&&cards.includes(idB);},[dupId,taskA.id,taskB.id]);
      await dash.locator(`.card[data-task-id="${taskB.id}"] [data-action=open]`).click();
      await dash.waitForURL(url=>url.pathname.endsWith('agent-loop.html')&&url.searchParams.get('task')===taskB.id);
      await dash.waitForFunction(()=>document.getElementById('task-name')?.value==='DRVO patch');
      await dash.click('#archive-task');
      await dash.waitForURL(/agent-loops\.html/);
      await dash.waitForFunction(ids=>{const cards=[...document.querySelectorAll('.card')].map(c=>c.dataset.taskId);return cards.includes(ids[0])&&!cards.includes(ids[1]);},[taskA.id,taskB.id]);
      await dash.screenshot({path:path.join(evidenceDir,'agent-loops-dashboard.png')});
      return {tasksCreated:2,filters:true,notes:true,pauseResumeStop:true,duplicate:true,archived:true};
    } finally {
      const list=(await msg('agentTasksList',{includeArchived:true})).data||[];
      for(const task of list){try{await msg('agentTaskStop',{taskId:task.id});}catch{}}
      await msg('setSettings',{patch:{liveEnabled:false}}).catch(()=>{});
      await dash.close().catch(()=>{});
      for(const p of pages)await p.close().catch(()=>{});
    }
  });

  await t('Freebuff Agent Loop: Freebuff DOM selectors, readiness, verified sends, reply capture and completion', async () => {
    await context.route('https://freebuff.com/**', async (route) => {
      const u = new URL(route.request().url());
      if (u.pathname === '/freebuff.js') return route.fulfill({ contentType: 'text/javascript', body: await readFile(path.join(root, 'tests/mock/freebuff.js')) });
      return route.fulfill({ contentType: 'text/html', body: await readFile(path.join(root, 'tests/mock/freebuff.html')) });
    });
    const supUrl = 'https://freebuff.com/?thread=fb-supervisor-e2e';
    const workerUrl = 'https://freebuff.com/?thread=fb-worker-e2e';
    const openFb = async (url) => {
      const p = await context.newPage();
      await p.goto(url);
      await p.waitForSelector('[data-composer-input]');
      return p;
    };
    const supPage = await openFb(supUrl + '&project=test');
    const workerPage = await openFb(workerUrl);
    const S = await register(supUrl, 'FB Supervisor');
    const W = await register(workerUrl, 'FB Worker');
    assert(S.targetId === 'freebuff' && W.targetId === 'freebuff', 'Freebuff URL classified as freebuff target');
    assert(S.conversationUrl === supUrl && W.conversationUrl === workerUrl, 'canonical Freebuff ?thread= URLs bound');
    for (const id of [S.id, W.id]) {
      await panel.waitForFunction((agentId) => document.querySelector(`[data-agent-id="${agentId}"] [data-testid=prompt-readiness]`)?.textContent === 'Ready', id, { timeout: 20000 });
    }
    assert(/Freebuff/.test(await panel.textContent(`[data-agent-id="${S.id}"]`)), 'Freebuff target label shown');
    const waitUntil = async (fn, label, timeout = 90000) => {
      const end = Date.now() + timeout;
      while (Date.now() < end) { if (await fn()) return; await new Promise(r => setTimeout(r, 100)); }
      throw Error('Timed out: ' + label + ' ' + JSON.stringify((await msg('relayStatus')).data));
    };
    await msg('setSettings', { patch: { liveEnabled: true, liveAutoConfirm: true } });
    // Start from one clean worker row, independent of links left by earlier Agent Loop tests.
    await panel.evaluate(() => chrome.storage.local.set({ 'agentLoop.links': { supervisorUrl: '', workers: [{ type: 'chatgpt', url: '' }], workerUrls: [] } }));
    const loop = await context.newPage();
    await loop.goto('chrome-extension://' + extId + '/src/ui/agent-loop.html');
    await loop.fill('#supervisor', supUrl);
    await loop.locator('.worker-type').first().selectOption('freebuff');
    await loop.locator('[data-worker]').first().fill(workerUrl);
    await waitUntil(async () => (await storage())['agentLoop.links']?.workers?.some(w => w.type === 'freebuff' && w.url.startsWith('https://freebuff.com/')), 'Freebuff worker type saved');
    await loop.reload();
    await loop.waitForFunction(() => document.querySelector('.worker-type')?.value === 'freebuff');
    assert(await loop.locator('.worker-type').first().inputValue() === 'freebuff', 'Freebuff worker type persisted');
    await loop.click('#action');
    await waitUntil(async () => (await msg('relayStatus')).data?.status === 'running', 'Freebuff relay start');
    await waitUntil(async () => (await msg('relayStatus')).data?.status === 'completed', 'Freebuff relay completion');
    const status = (await msg('relayStatus')).data;
    assert(status && status.status === 'completed' && status.sends === 3, `relay completed with 3 sends: ${JSON.stringify({ status: status.status, sends: status.sends, reason: status.reason })}`);
    const local = await storage();
    assert((local.agentReplies?.[W.id] || []).some(r => /Freebuff worker done/.test(r.text)), 'Freebuff worker prose captured');
    assert((local.agentReplies?.[S.id] || []).some(r => /DRVO_DONE/.test(r.text)), 'Freebuff supervisor final reply captured');
    const supSent = await supPage.evaluate(() => window.__fb.submitted);
    const workerSent = await workerPage.evaluate(() => window.__fb.submitted);
    assert(supSent.length === 2 && workerSent.length === 1 && workerSent[0] === 'Freebuff task', `Freebuff fixture sends: sup=${JSON.stringify(supSent)} worker=${JSON.stringify(workerSent)}`);
    await msg('relayStop').catch(() => {});
    await msg('setSettings', { patch: { liveEnabled: false, liveAutoConfirm: true } }).catch(() => {});
    await loop.close(); await supPage.close(); await workerPage.close();
    await context.unroute('https://freebuff.com/**');
    return { sends: status.sends, supervisorSends: supSent.length, workerSends: workerSent.length, completed: true };
  });

  await t('Gemini Agent Loop: Gemini DOM selectors, readiness, verified sends, reply capture and completion', async () => {
    await context.route('https://gemini.google.com/**', async (route) => {
      const u = new URL(route.request().url());
      if (u.pathname === '/gemini.js') return route.fulfill({ contentType: 'text/javascript', body: await readFile(path.join(root, 'tests/mock/gemini.js')) });
      return route.fulfill({ contentType: 'text/html', body: await readFile(path.join(root, 'tests/mock/gemini.html')) });
    });
    const supUrl = 'https://gemini.google.com/app/a1b2c3d4e5f60718';
    const workerUrl = 'https://gemini.google.com/app/b1b2c3d4e5f60728';
    const openGm = async (url) => {
      const p = await context.newPage();
      await p.goto(url);
      await p.waitForSelector('rich-textarea .ql-editor');
      return p;
    };
    const supPage = await openGm(supUrl);
    const workerPage = await openGm(workerUrl);
    const S = await register(supUrl, 'Gemini Supervisor');
    const W = await register(workerUrl, 'Gemini Worker');
    assert(S.targetId === 'gemini' && W.targetId === 'gemini', 'Gemini URL classified as gemini target');
    assert(S.conversationUrl === supUrl && W.conversationUrl === workerUrl, 'canonical Gemini URLs bound');
    for (const id of [S.id, W.id]) {
      await panel.waitForFunction((agentId) => document.querySelector(`[data-agent-id="${agentId}"] [data-testid=prompt-readiness]`)?.textContent === 'Ready', id, { timeout: 20000 });
    }
    assert(/Gemini/.test(await panel.textContent(`[data-agent-id="${S.id}"]`)), 'Gemini target label shown');
    const waitUntil = async (fn, label, timeout = 90000) => {
      const end = Date.now() + timeout;
      while (Date.now() < end) { if (await fn()) return; await new Promise(r => setTimeout(r, 100)); }
      throw Error('Timed out: ' + label + ' ' + JSON.stringify((await msg('relayStatus')).data));
    };
    await msg('setSettings', { patch: { liveEnabled: true, liveAutoConfirm: true } });
    // Start from one clean worker row, independent of links left by earlier Agent Loop tests.
    await panel.evaluate(() => chrome.storage.local.set({ 'agentLoop.links': { supervisorUrl: '', workers: [{ type: 'chatgpt', url: '' }], workerUrls: [] } }));
    const loop = await context.newPage();
    await loop.goto('chrome-extension://' + extId + '/src/ui/agent-loop.html');
    await loop.fill('#supervisor', supUrl);
    await loop.locator('.worker-type').first().selectOption('gemini');
    await loop.locator('[data-worker]').first().fill(workerUrl);
    await waitUntil(async () => (await storage())['agentLoop.links']?.workers?.some(w => w.type === 'gemini' && w.url.startsWith('https://gemini.google.com/')), 'Gemini worker type saved');
    await loop.reload();
    await loop.waitForFunction(() => document.querySelector('.worker-type')?.value === 'gemini');
    assert(await loop.locator('.worker-type').first().inputValue() === 'gemini', 'Gemini worker type persisted');
    await loop.click('#action');
    await waitUntil(async () => (await msg('relayStatus')).data?.status === 'running', 'Gemini relay start');
    await waitUntil(async () => (await msg('relayStatus')).data?.status === 'completed', 'Gemini relay completion');
    const status = (await msg('relayStatus')).data;
    assert(status && status.status === 'completed' && status.sends === 3, `relay completed with 3 sends: ${JSON.stringify({ status: status.status, sends: status.sends, reason: status.reason })}`);
    const local = await storage();
    assert((local.agentReplies?.[W.id] || []).some(r => /Gemini worker done/.test(r.text)), 'Gemini worker prose captured');
    assert((local.agentReplies?.[S.id] || []).some(r => /DRVO_DONE/.test(r.text)), 'Gemini supervisor final reply captured');
    const supSent = await supPage.evaluate(() => window.__gm.submitted);
    const workerSent = await workerPage.evaluate(() => window.__gm.submitted);
    assert(supSent.length === 2 && workerSent.length === 1 && workerSent[0] === 'Gemini task', `Gemini fixture sends: sup=${JSON.stringify(supSent)} worker=${JSON.stringify(workerSent)}`);
    assert((await supPage.evaluate(() => document.querySelectorAll('.conversation-container[id]').length)) === 2, 'Gemini supervisor turn containers created');
    await msg('relayStop').catch(() => {});
    await msg('setSettings', { patch: { liveEnabled: false, liveAutoConfirm: true } }).catch(() => {});
    await loop.close(); await supPage.close(); await workerPage.close();
    await context.unroute('https://gemini.google.com/**');
    return { sends: status.sends, supervisorSends: supSent.length, workerSends: workerSent.length, completed: true };
  });

  // ---------------- resource measurements
  const resources = {};
  try {
    resources.storageBytes = await panel.evaluate(() => chrome.storage.local.getBytesInUse(null));
    const cdp = await context.newCDPSession(panel);
    await cdp.send('HeapProfiler.collectGarbage');
    await cdp.send('Performance.enable');
    const { metrics } = await cdp.send('Performance.getMetrics');
    const m = Object.fromEntries(metrics.map((x) => [x.name, x.value]));
    resources.panelJsHeapUsedMB = +(m.JSHeapUsedSize / 1048576).toFixed(2);
    resources.panelDomNodes = m.Nodes;
    resources.extensionSourceBytes = await dirSize(path.join(root, 'src')) + (await stat(path.join(root, 'manifest.json'))).size + await dirSize(path.join(root, 'icons'));
    resources.runtimeDependencies = 0;
    resources.backgroundTimers = 'none (event-driven service worker)';
  } catch (e) { resources.error = String(e); }

  await context.close();
  server.close();
  await rm(userDataDir, { recursive: true, force: true });
  await rm(fixtureDir, { recursive: true, force: true });

  const browserVersion = (await chromium.executablePath());
  const summary = { ranAt: new Date().toISOString(), browser: browserVersion, passed: results.filter((r) => r.pass).length, failed: results.filter((r) => !r.pass).length, results, resources };
  await writeFile(path.join(evidenceDir, 'e2e-results.json'), JSON.stringify(summary, null, 2));
  console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
  console.log('Resources:', resources);
  process.exit(summary.failed ? 1 : 0);
}

async function dirSize(d) {
  let total = 0;
  for (const e of await readdir(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    total += e.isDirectory() ? await dirSize(p) : (await stat(p)).size;
  }
  return total;
}

main().catch(async (e) => { console.error(e); await context?.close().catch(() => {}); for(const dir of [userDataDir,fixtureDir])if(dir)await rm(dir,{recursive:true,force:true}).catch(()=>{}); process.exit(2); });
