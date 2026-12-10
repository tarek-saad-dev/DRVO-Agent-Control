// Resource measurement (dev tool, Linux): DRVO's own memory (PSS), CPU time and storage vs Chrome's total.
// Runs a headed Chromium (virtual display) with a fresh profile in three phases:
//   A) baseline: no extension, one about:blank tab
//   B) DRVO loaded, idle (service worker may be asleep)
//   C) DRVO workspace window open with the MOCK demo loaded
// Reports PSS (proportional set size, shared pages split fairly) per Chrome process, read from
// /proc/<pid>/smaps_rollup, and attributes the extension process (--extension-process renderer).
// Usage: node tools/measure-memory.mjs [releaseDir]
import { chromium } from 'playwright';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extDir = process.argv[2] || path.join(root, 'release', `DRVO-Agent-Control-${JSON.parse(readFileSync(path.join(root, 'manifest.json'), 'utf8')).version}`);
const EXT_ID = 'eonbilgoipcmbfneflamndjcbifckpmc';
let xvfb = null;
if (!process.env.DISPLAY) { xvfb = spawn('Xvfb', [':96', '-screen', '0', '1440x950x24'], { stdio: 'ignore' }); process.env.DISPLAY = ':96'; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CLK = Number(execFileSync('getconf', ['CLK_TCK']).toString().trim()) || 100;

function processes(profile) {
  const out = execFileSync('ps', ['-eo', 'pid=,args=']).toString().split('\n');
  return out.map((l) => l.trim()).filter((l) => l.includes(`--user-data-dir=${profile}`)).map((l) => {
    const pid = Number(l.split(/\s+/)[0]);
    const type = (l.match(/--type=([\w-]+)/) || [])[1] || 'browser';
    const ext = /--extension-process/.test(l);
    let pss = 0, cpu = 0;
    try { pss = Number((readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8').match(/^Pss:\s+(\d+)/m) || [])[1] || 0); } catch {}
    try { const f = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' '); cpu = Number(f[11]) + Number(f[12]); } catch {} // utime+stime, clock ticks
    return { pid, type: ext ? 'extension' : type, pssKB: pss, cpuTicks: cpu };
  });
}
const sum = (ps, f = () => true) => ps.filter(f).reduce((n, p) => n + p.pssKB, 0);

async function phase(name, withExt, act) {
  const profile = mkdtempSync(path.join(tmpdir(), 'drvo-mem-'));
  const args = ['--no-sandbox', '--no-first-run', '--no-default-browser-check', '--disable-dev-shm-usage', `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--window-size=1440,950',
    '--disable-component-extensions-with-background-pages']; // so the only extension process is DRVO's
  if (withExt) args.push(`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`);
  const child = spawn(chromium.executablePath(), [...args, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const ws = await new Promise((res, rej) => { let b = ''; child.stderr.on('data', (d) => { b += d; const m = b.match(/DevTools listening on (ws:\/\/\S+)/); if (m) res(m[1]); }); setTimeout(() => rej(new Error('no devtools')), 30000); });
  const browser = await chromium.connectOverCDP(ws);
  await sleep(4000);
  const tick = () => processes(profile).filter((p) => p.type === 'extension').reduce((n, p) => n + p.cpuTicks, 0);
  const cpu0 = tick(), t0 = Date.now();
  let extra = {};
  if (act) extra = await act(browser);
  await sleep(4000);
  const ps = processes(profile);
  extra.extensionCpuSeconds = +((tick() - cpu0) / CLK).toFixed(2);
  extra.wallSeconds = +((Date.now() - t0) / 1000).toFixed(1);
  await browser.close().catch(() => {});
  child.kill('SIGTERM');
  await sleep(1500);
  rmSync(profile, { recursive: true, force: true });
  return { name, processes: ps.length, totalMB: +(sum(ps) / 1024).toFixed(1), extensionMB: +(sum(ps, (p) => p.type === 'extension') / 1024).toFixed(1), byType: Object.fromEntries([...new Set(ps.map((p) => p.type))].map((t) => [t, +(sum(ps, (p) => p.type === t) / 1024).toFixed(1)])), ...extra };
}

const A = await phase('A baseline (no extension)', false);
const B = await phase('B DRVO loaded, idle', true);
const B2 = await phase('B2 DRVO loaded, idle 45 s (service worker allowed to stop)', true, async () => { await sleep(45000); return {}; });
const C = await phase('C DRVO workspace window + MOCK coordination demo run to completion', true, async (browser) => {
  const ctx = browser.contexts()[0];
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${EXT_ID}/src/ui/sidepanel.html?view=workspace`);
  await page.waitForSelector('[data-testid=orch-load-demo]');
  await page.click('[data-testid=orch-load-demo]');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid=orch-project]').length >= 2);
  await page.click('[data-testid=orch-start]');
  await page.waitForSelector('[data-testid=orch-approval][data-task-id="demo-cs-int"] [data-testid=orch-approve]', { timeout: 180000 });
  await page.click('[data-testid=orch-approval][data-task-id="demo-cs-int"] [data-testid=orch-approve]');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-testid=orch-project-progress]')].every((e) => e.textContent.startsWith('100%')), null, { timeout: 120000 });
  const storageBytes = await page.evaluate(() => chrome.storage.local.getBytesInUse(null));
  const perKey = await page.evaluate(async () => { const o = {}; for (const k of Object.keys(await chrome.storage.local.get(null))) o[k] = await chrome.storage.local.getBytesInUse(k); return o; });
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('HeapProfiler.collectGarbage');
  await cdp.send('Performance.enable');
  const m = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((x) => [x.name, x.value]));
  return { workspaceJsHeapMB: +(m.JSHeapUsedSize / 1048576).toFixed(2), workspaceDomNodes: m.Nodes, storageBytes, storagePerKey: perKey };
});
if (xvfb) xvfb.kill();

const report = {
  measuredAt: new Date().toISOString(),
  environment: `Linux container, Chromium ${execFileSync(chromium.executablePath(), ['--version']).toString().trim()}, headed on a virtual display; numbers on Windows Chrome will differ`,
  method: 'PSS from /proc/<pid>/smaps_rollup for every process of the test profile; component background extensions disabled in all phases, so "extension" = the DRVO extension process (hosts the DRVO service worker and DRVO pages: side panel / workspace). Each phase is a fresh profile; total-Chrome deltas include run-to-run noise of a few MB.',
  phases: [A, B, B2, C],
  attribution: {
    drvoExtensionProcessIdleMB: B.extensionMB,
    drvoExtensionProcessIdleAfter45sMB: B2.extensionMB,
    drvoExtensionProcessWorkspaceMB: C.extensionMB,
    chromeTotalDeltaIdleMB: +(B.totalMB - A.totalMB).toFixed(1),
    chromeTotalDeltaIdleAfter45sMB: +(B2.totalMB - A.totalMB).toFixed(1),
    chromeTotalDeltaWorkspaceMB: +(C.totalMB - A.totalMB).toFixed(1),
    drvoCpuSecondsIdle45s: B2.extensionCpuSeconds,
    drvoCpuSecondsFullDemoRun: C.extensionCpuSeconds,
    demoRunWallSeconds: C.wallSeconds,
    storageAfterDemoKB: +(C.storageBytes / 1024).toFixed(1),
  },
};
mkdirSync(path.join(root, 'docs', 'evidence', 'release'), { recursive: true });
writeFileSync(path.join(root, 'docs', 'evidence', 'release', 'memory.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
