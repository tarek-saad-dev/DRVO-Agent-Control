import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
import { startMockServer } from '../mock/server.mjs';
import { MockPageTransport } from '../../src/orchestrator/mock-page-transport.js';
import { Orchestrator, MemoryStore } from '../../src/orchestrator/orchestrator.js';
import { pageAgent, SELECTORS } from '../../src/adapters/page-agent.js';

const server = await startMockServer(0);
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
const context = await browser.newContext();
const tabs = new Map();
const agents = new Map();
const transitions = [];
const drive = (page, fn, args) => page.evaluate(({ source, args }) =>
  new Function('return (' + source + ')')()(...args), { source: String(fn), args });
const transport = new MockPageTransport({
  getAgent: (id) => agents.get(id),
  adapter: {
    getTab: (id) => {
      const tab = tabs.get(id);
      return tab && !tab.page.isClosed() ? { id, url: tab.page.url(), discarded: tab.discarded } : null;
    },
    findTabsByCanonicalUrl: () => [],
    runInTab: (id, fn, args) => drive(tabs.get(id).page, fn, args),
  },
  submit: async (id, command) => {
    const a = agents.get(id);
    const out = await drive(tabs.get(a.tabId).page, pageAgent, ['submit', {
      expectedPath: new URL(a.conversationUrl).pathname, selectors: SELECTORS, command, verifyTimeoutMs: 350,
    }]);
    return out.status === 'unverified' ? { ...out, status: 'unknown' } : out;
  },
  stableMs: 90,
  responseTimeoutMs: 1600,
  onState: (event) => transitions.push(event),
});

async function open(id, options = '') {
  const conversationUrl = `${origin}/mock/c/${id}`;
  const page = await context.newPage();
  await page.goto(conversationUrl + options);
  agents.set(id, { tabId: id, targetId: 'mock', conversationUrl });
  tabs.set(id, { page });
  return page;
}

const task = (id) => ({ id, command: 'كمل تنفيذ', checklist: [] });
const mockState = (page) => page.evaluate(() => window.__mock);
const metrics = async (session) => (await session.send('SystemInfo.getProcessInfo')).processInfo;

try {
  const scenarios = ['duration=0', 'startDelay=120&duration=80', 'duration=440', 'duration=75', 'duration=125'];
  const pages = await Promise.all(scenarios.map((q, i) => open(`agent-${i}`, '?' + q)));
  const cdp = await browser.newBrowserCDPSession();
  const before = await metrics(cdp);
  const start = Date.now();
  await Promise.all(pages.map(async (page, i) => {
    const id = `agent-${i}`;
    const expected = [];
    for (let n = 0; n < 10; n++) {
      const instruction = task(`${id}-${n}`);
      instruction.command += ` ${instruction.id}`;
      expected.push(instruction.command);
      assert.equal((await transport.dispatch(id, instruction)).status, 'sent');
      const result = await transport.awaitResponse(id, instruction);
      assert.equal(result.state, 'complete', JSON.stringify(result));
      const state = await mockState(page);
      assert.equal(state.sendClicks, n + 1);
      assert.deepEqual(state.submitted, expected);
      assert.equal(transport.monitor.snapshot()[id].completed, n + 1);
    }
  }));
  assert.equal(transitions.filter((e) => e.state === 'READY').length, 50);
  const cycles = new Map();
  for (const e of transitions) {
    const seq = cycles.get(e.cycleId) || [];
    seq.push(e.state);
    cycles.set(e.cycleId, seq);
  }
  assert.equal(cycles.size, 50);
  for (const seq of cycles.values()) assert.deepEqual(seq, [
    'SUBMITTING', 'SUBMITTED', 'WAITING_FOR_RESPONSE', 'WORKING', 'VERIFYING_COMPLETION', 'READY',
  ]);
  const after = await metrics(cdp);
  const cpu = after.reduce((sum, p) => sum + Math.max(0, p.cpuTime - (before.find((b) => b.id === p.id)?.cpuTime ?? 0)), 0);
  let rssMB = null;
  if (process.platform === 'win32') {
    const ids = after.map((p) => Number(p.id)).filter(Number.isSafeInteger).join(',');
    const bytes = execFileSync('powershell.exe', ['-NoProfile', '-Command',
      `(Get-Process -Id ${ids} -ErrorAction SilentlyContinue | Measure-Object -Property WorkingSet64 -Sum).Sum`]);
    rssMB = Math.round(Number(bytes.toString().trim()) / 1048576);
  }
  console.log(JSON.stringify({ completed: 50, agents: pages.length, wallMs: Date.now() - start, chromiumCpuSeconds: +cpu.toFixed(2), chromiumWorkingSetMB: rssMB }));

  for (const [id, flags, reason, setup] of [
    ['busy', '?generating=1', 'response-in-progress'],
    ['draft', '?draft=unsent', 'draft-present'],
    ['no-send', '?nosend=1', 'composer-or-send-unavailable'],
    ['discarded', '', 'tab-discarded', () => { tabs.get('discarded').discarded = true; }],
    ['approval', '', 'approval-required', (page) => page.locator('#composer').evaluate((e) => { e.dataset.approval = 'required'; })],
    ['network', '', 'network-offline', (page) => page.locator('#composer').evaluate((e) => { e.dataset.online = 'false'; })],
    ['error', '', 'conversation-error', (page) => page.locator('#composer').evaluate((e) => { e.dataset.error = 'mock-error'; })],
  ]) {
    const page = await open(id, flags);
    await setup?.(page);
    assert.equal((await transport.dispatch(id, task(id))).code, reason);
    assert.equal((await mockState(page)).sendClicks, 0);
  }

  const paused = await open('paused');
  assert.equal((await transport.dispatch('paused', task('pause'), { canDispatch: () => false })).status, 'deferred');
  assert.equal((await mockState(paused)).sendClicks, 0);

  const closed = await open('closed', '?duration=900');
  assert.equal((await transport.dispatch('closed', task('close'))).status, 'sent');
  await closed.close();
  assert.equal((await transport.awaitResponse('closed', task('close'))).state, 'needs-review');
  assert.equal(transport.monitor.snapshot()['agent-0'].completed, 10);

  const navigated = await open('navigate', '?duration=900');
  assert.equal((await transport.dispatch('navigate', task('navigate'))).status, 'sent');
  await navigated.goto(`${origin}/mock/c/other`);
  assert.equal((await transport.awaitResponse('navigate', task('navigate'))).state, 'needs-review');
  assert.equal((await mockState(navigated)).sendClicks, 0);

  const reloaded = await open('reload', '?duration=900');
  assert.equal((await transport.dispatch('reload', task('reload'))).status, 'sent');
  await reloaded.reload();
  assert.equal((await transport.awaitResponse('reload', task('reload'))).state, 'needs-review');
  assert.equal((await mockState(reloaded)).sendClicks, 0);

  const unknown = await open('unknown', '?swallow=1');
  assert.equal((await transport.dispatch('unknown', task('unknown'))).status, 'unknown');
  assert.equal((await mockState(unknown)).sendClicks, 1);
  assert.equal(transport.monitor.snapshot().unknown.state, 'NEEDS_REVIEW');

  const unstable = await open('unstable', '?duration=0');
  assert.equal((await transport.dispatch('unstable', task('unstable'))).status, 'sent');
  await unstable.locator('#composer').evaluate((e) => {
    e.dataset.busy = 'true';
    setTimeout(() => { e.dataset.busy = 'false'; }, 60);
    setTimeout(() => { e.dataset.busy = 'true'; }, 105);
    setTimeout(() => { e.dataset.busy = 'false'; }, 250);
  });
  const readySince = Date.now();
  assert.equal((await transport.awaitResponse('unstable', task('unstable'))).state, 'complete');
  assert.ok(Date.now() - readySince >= 200, 'temporary false readiness must not finish the cycle');

  const timeout = await open('timeout', '?duration=3000');
  assert.equal((await transport.dispatch('timeout', task('timeout'))).status, 'sent');
  assert.equal((await transport.awaitResponse('timeout', task('timeout'))).state, 'needs-review');
  assert.equal((await mockState(timeout)).sendClicks, 1);
  // One start, two local browser conversations, complete plan/work/review cycle.
  // Use the existing full prepared instruction for this isolated fixture, not
  // a new transport or any real chat endpoint.
  const supervisor = await open('relay-supervisor', '?relay=1&duration=80');
  const worker = await open('relay-worker', '?relay=1&duration=80');
  const store = new MemoryStore();
  const sent = [];
  const relay = {
    simulated: true,
    async dispatch(id, task, meta) {
      assert.ok(['relay-supervisor','relay-worker'].includes(id));
      // Every dispatch must have a matching saved pre-dispatch checkpoint.
      const snap = await store.load();
      assert.equal(snap.tasks[task.id].status, 'dispatching');
      if (task.kind === 'review') {
        const work = snap.tasks[snap.tasks[task.id].parentId];
        assert.match(work.response.text, /TEST relay-evidence: PASS/);
        assert.match(task.instruction, /relay-evidence/);
      }
      sent.push({id, unitId: task.id, kind: task.kind});
      return transport.dispatch(id, {...task, command: task.instruction}, meta);
    },
    awaitResponse: (id, task, meta) => transport.awaitResponse(id, task, meta),
  };
  const o = new Orchestrator({transport: relay, store, limits:{maxConcurrent:1,maxDispatches:6}});
  o.addProject({id:'relay-project'});
  o.addAgent({id:'relay-supervisor',role:'supervisor',adapterId:'mock-page',projectId:'relay-project'});
  o.addAgent({id:'relay-worker',role:'executor',adapterId:'mock-page',projectId:'relay-project'});
  o.setAgentSupervisor('relay-worker','relay-supervisor');
  o.createTask({id:'relay-workflow',projectId:'relay-project',title:'Relay fixture',
    executorId:'relay-worker',plan:true,
    mission:{objective:'Demonstrate a local response relay',scope:'Local mock conversations only'}});
  o.start();
  await o.idle();
  await o.flush();
  assert.equal(o.rootStatus('relay-workflow'),'accepted');
  assert.deepEqual(sent.map(s=>s.kind),['plan','work','review']);
  assert.deepEqual(sent.map(s=>s.id),['relay-supervisor','relay-worker','relay-supervisor']);
  const saved = await store.load();
  for(const item of sent){
    assert.equal(saved.tasks[item.unitId].response.state,'complete');
    assert.equal(saved.tasks[item.unitId].response.simulated,true);
    assert.ok(saved.tasks[item.unitId].response.text);
  }
  const svState = await mockState(supervisor), workerState = await mockState(worker);
  assert.equal(svState.sendClicks,2);
  assert.equal(workerState.sendClicks,1);
  assert.match(svState.submitted[1],/relay-evidence/);
  const restored = await Orchestrator.restore({transport:relay,store});
  restored.resume();
  await restored.idle();
  assert.equal(restored.rootStatus('relay-workflow'),'accepted');
  assert.equal(sent.length,3);
  console.log('Mock supervisor-worker relay: 3 automatic sends, 3 saved fixture replies, no replay');
  console.log('Mock conversation acceptance passed');
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
