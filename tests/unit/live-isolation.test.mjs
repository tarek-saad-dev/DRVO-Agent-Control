// Proof that test-only / simulation code paths cannot act on a live ChatGPT conversation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockPageTransport } from '../../src/orchestrator/mock-page-transport.js';
import { SimulatedTransport } from '../../src/orchestrator/sim-transport.js';
import { Orchestrator, RoutingTransport } from '../../src/orchestrator/orchestrator.js';
import { ENGINEERING_DEMO } from '../fixtures/engineering-demo.js';
import { canOrchestrate, canReadResponseText, classifyUrl } from '../../src/lib/policy.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const liveAgent = { id: 'live-1', targetId: 'chatgpt', tabId: 7, conversationUrl: 'https://chatgpt.com/c/00000000-0000-4000-8000-000000000001' };

test('mock-page transport refuses a live ChatGPT agent BEFORE calling the engine, and never reads its page', async () => {
  let submitCalls = 0, scriptCalls = 0;
  const t = new MockPageTransport({
    getAgent: async () => liveAgent,
    submit: async () => { submitCalls += 1; return { status: 'verified' }; },
    adapter: { getTab: async () => ({ id: 7 }), findTabsByCanonicalUrl: async () => [], runInTab: async () => { scriptCalls += 1; return 0; } },
  });
  const r = await t.dispatch('live-1', { id: 'x', command: 'hi', checklist: [] });
  assert.deepEqual([r.status, r.sent, r.code], ['failed', false, 'orchestration-live-disabled']);
  const resp = await t.awaitResponse('live-1', { id: 'x' });
  assert.equal(resp.state, 'error');
  assert.equal(submitCalls, 0, 'engine never invoked');
  assert.equal(scriptCalls, 0, 'no script injected into the live tab');
});

test('a mock agent spoofing a chatgpt.com URL is still classified as ChatGPT (target comes from the URL, not from labels)', () => {
  const c = classifyUrl('https://chatgpt.com/mock/c/abc');
  assert.notEqual(c.targetId, 'mock');
  const c2 = classifyUrl('https://chatgpt.com/c/00000000-0000-4000-8000-000000000001');
  assert.equal(c2.targetId, 'chatgpt');
  assert.equal(canOrchestrate(c2.targetId), false);
  // Bounded last-reply capture (Auto Pilot) is the single declared ChatGPT read.
  assert.equal(canReadResponseText(c2.targetId), true);
  assert.equal(classifyUrl('http://127.0.0.1:4173/mock/c/x').targetId, 'mock');
});

test('the routing transport has no route for the ChatGPT adapter; the orchestrator rejects any non-simulated transport', async () => {
  const rt = new RoutingTransport({ 'mock-virtual': new SimulatedTransport() });
  assert.throws(() => rt.dispatch('a', { id: 't' }, { adapterId: 'chrome-chatgpt' }), /no transport/);
  assert.throws(() => new Orchestrator({ transport: new RoutingTransport({ 'chrome-chatgpt': { simulated: false } }) }), /simulated/);
});

test('the MOCK demo scenario only creates virtual agents with no conversation URL', () => {
  const text = JSON.stringify(ENGINEERING_DEMO);
  assert.ok(!/https?:\/\//.test(text), 'no URLs in the demo');
  assert.ok(ENGINEERING_DEMO.projects.every((p) => p.id.startsWith('demo-') && p.name.includes('[MOCK]')));
  assert.ok(ENGINEERING_DEMO.agents.every((a) => a.id.startsWith('demo-')));
});

test('static scan: engine.submit has exactly five call sites, all guarded', () => {
  const files = [];
  const walk = (d) => { for (const e of readdirSync(d)) { const p = path.join(d, e); statSync(p).isDirectory() ? walk(p) : p.endsWith('.js') && files.push(p); } };
  walk(path.join(root, 'src'));
  const sites = [];
  for (const f of files) {
    readFileSync(f, 'utf8').split('\n').forEach((line, i) => { if (/engine\.submit\(/.test(line)) sites.push(`${path.relative(root, f)}:${i + 1}`); });
  }
  assert.equal(sites.length, 5, sites.join(', '));
  assert.ok(sites.every(s=>s.startsWith(path.join('src','background','service-worker.js')+':')),sites.join(', '));
  const sw = readFileSync(path.join(root, 'src/background/service-worker.js'), 'utf8');
  // 1) operator 'send' from the extension's own pages (live gates in policy.checkSubmissionPolicy);
  //    a prepared task instruction cannot be sent untracked
  assert.match(sw, /async send\(\{ agentId, command, liveConfirmed, unitId = null, executionRequestId = null, preparedText = null \}\) \{\s*pendingOperatorSends\.set\(agentId,[^\n]+\);\s*try\{\s*await assertRelayFree\(agentId\);\s*await storageGuard\(\);/);
  assert.match(sw, /if \(prepared\) throw new Error\('task-step-not-associated'\);\s*const r = await engine\.submit\(agentId, command, \{ liveConfirmed \}, chromeAdapter\);/);
  assert.match(sw, /sender\.id !== chrome\.runtime\.id \|\| !sender\.url\?\.startsWith\(`chrome-extension:\/\/\$\{chrome\.runtime\.id\}\/`\)/);
  // 2) task-associated send: ONE shared guarded dispatch (dispatchUnitSend) used by both the
  //    operator 'send' handler and Auto Pilot's internal sendUnit — association + single-send
  //    claim BEFORE the engine, same per-send confirmation, outcome always recorded.
  const taskStart = sw.indexOf('async function dispatchUnitSend(');
  const taskSubmit = sw.indexOf('await engine.submit(agentId, command, { liveConfirmed, preparedMission: !!structuredMission, singleLineMission: !!structuredMission && source === \'autopilot\' }, chromeAdapter);', taskStart);
  assert.ok(taskStart >= 0 && taskSubmit > taskStart, 'task send call site exists');
  const block = sw.slice(taskStart, taskSubmit);
  assert.ok(block.length > 100);
  assert.match(block, /if \(u\.agentId !== agentId\)[^\n]*throw new Error\('wrong-task-association'\)/);
  assert.match(block, /if \(u\.status !== 'awaiting-operator'\) throw new Error\('not-awaiting-send'\)/);
  assert.match(block, /if \(u\.evidenceRefreshRequired && preparedText!==u\.prepared\) throw new Error\('mission-reload-updated-instruction'\);/);
  assert.match(block, /const missionRoot=o\.state\.tasks\[u\.rootId\];\s*const structuredMission = missionRoot\?\.mission && \['work','review','plan'\]\.includes\(u\.kind\);\s*if \(structuredMission\) await assertRegisteredChatPair\(missionRoot\.agentId,missionRoot\.supervisorId\);/);
  assert.match(block, /if \(structuredMission && \(!u\.prepared \|\| preparedText !== u\.prepared \|\| command !== u\.prepared\)\) throw new Error\('mission-instruction-modified'\);\s*if \(o\.state\.tasks\[unitId\]!==u \|\| u\.agentId!==agentId \|\| u\.status!=='awaiting-operator'\) throw Error\('not-awaiting-send'\);\s*if \(structuredMission && \(u\.prepared!==command \|\| u\.prepared!==preparedText\)\)throw Error\('mission-instruction-modified'\);\s*await o\.beginOperatorSend\(unitId, agentId\);/);
  assert.match(block, /await o\.beginOperatorSend\(unitId, agentId\);/);
  assert.match(sw, /\} catch \(e\) \{\s*r = \{ status: 'unknown'[^\n]*\n\s*\}\s*o\.operatorSent\(unitId,/);
  // the operator handler routes unit sends through the same dispatch
  assert.match(sw, /const r = await dispatchUnitSend\(\{ agentId, unitId, command, preparedText, liveConfirmed, source: 'operator' \}\)/);
  // 3) mock-page transport: liveConfirmed is never passed, so a live target would also fail policy (live-not-confirmed)
  assert.match(sw, /submit: \(id, cmd\) => engine\.submit\(id, cmd, \{\}, chromeAdapter\)/);
  // the orchestrator has no route to the ChatGPT adapter
  assert.match(sw, /const routes = \{ 'mock-virtual': sim \};/);
  assert.doesNotMatch(sw, /'chrome-chatgpt':/);
  // Auto Continue still uses the existing isolated policy and unchanged authorization.
  assert.match(sw, /engine\.submit\(agentId, prompt, authorization, chromeAdapter\)/);
  assert.match(sw, /modeFor: \(agent\) => \(supports\(adapterForTarget\(agent\.targetId\)\?\.id, 'unattendedSubmission'\) \? 'continue' : 'prepare'\)/);
  // 4) Auto Pilot sendUnit: internal callback only — it delegates to the SAME guarded
  //    dispatchUnitSend with the exact prepared instruction; it has no engine.submit of its own
  //    and runtime messages cannot reach it.
  const apStart = sw.indexOf('sendUnit: async (unitId) => {');
  assert.ok(apStart >= 0, 'autopilot sendUnit call site exists');
  const apBlock = sw.slice(apStart, apStart + 1200);
  assert.match(apBlock, /dispatchUnitSend\(\{ agentId: u\.agentId, unitId, command: u\.prepared, preparedText: u\.prepared, liveConfirmed: true, source: 'autopilot' \}\)/);
  assert.ok(!/engine\.submit/.test(apBlock), 'autopilot sendUnit must not call the engine directly');
  // Auto Pilot packet routing stays separate; Agent Loop cannot enter the task engine.
  assert.match(sw, /packetResult: async \(unitId, raw\) => \{\s*const o = await getOrch\(\);\s*const status = o\.operatorPacket\(unitId, raw\);/);
  // 5) Agent Loop: only the internal relay callback calls the same engine, after explicit
  // extension-page Start, exact team binding, capabilities, live toggle and ownership.
  const relayStart=sw.indexOf('const relay = createRelay({');
  const relayEnd=sw.indexOf('return relay;',relayStart);
  assert.ok(relayStart>=0&&relayEnd>relayStart);
  const relay=sw.slice(relayStart,relayEnd);
  assert.match(relay,/await currentUpdateHold\(\)\|\|inlineUpdateAction/);
  assert.match(relay,/await relayConflict\(peer\.id\)/);
  assert.match(relay,/resolveBinding\(a,chromeAdapter\)/);
  assert.match(relay,/sameConversation\(b\.canonicalUrl,peer\.url\)/);
  assert.match(relay,/LIMITS\.liveMinIntervalMs/);
  assert.match(relay,/send:async\(id,command,attemptId\)=>\{\s*await storageGuard\(\);\s*if\(!relay\.owns\(id\)\|\|!relay\.canSend\(id\)\)/);
  assert.match(relay,/await relayConflict\(id\)/);
  assert.match(relay,/supports\(adapter\?\.id,c\)/);
  assert.match(relay,/isLiveTarget\(a\.targetId\)&&!\(await getSettings\(\)\)\.liveEnabled/);
  assert.match(relay,/if\(!relay\.owns\(id\)\|\|!relay\.canSend\(id\)\)return \{status:'stopped',code:'operator'\};\s*\/\/[^\n]*\n\s*return engine\.submit\(id,command,\{liveConfirmed:true,preparedMission:true,relayPaste:true,relayAttemptId:attemptId\},chromeAdapter\);/);
  assert.doesNotMatch(relay,/singleLineMission|operatorPacket|dispatchUnitSend/);
  assert.match(sw,/async relayStart\(\{supervisorUrl,supervisor,workerUrl,workerUrls,taskId\}=\{\}\)\{\s*const id=taskId\|\|DEFAULT_TASK_ID;\s*await agentTasks\.ready\(\);if\(agentTasks\.activeTask\(id\)\)throw Error/);
  assert.match(sw,/const \[preparedSupervisor,\.\.\.prepared\]=await prepareRelayTeam\(supInput,rawWorkers\);\s*return await agentTasks\.start\(id,\{supervisor:preparedSupervisor,workers:prepared,links\}\);/);
  assert.match(sw,/async function assertRelayFree\(id\)\{\s*await agentTasks\.ready\(\);\s*if\(relayPreparing\.has\(id\)\|\|agentTasks\.owns\(id\)\)/);
  assert.match(sw,/for\(const u of urls\.slice\(1\)\)assertChatProjectPair\(urls\[0\]\.canonicalUrl,u\.canonicalUrl\)/);
  assert.match(sw,/await chromeAdapter\.hasPermission\(u\.canonicalUrl\)/);
  assert.match(sw,/async function dispatchUnitSend\([^\n]*\{\s*await assertRelayFree\(agentId\)/);
  assert.doesNotMatch(sw,/const missionModeCommands = new Set\(\[[^\n]*'send'/);
  assert.match(sw,/if\(relayPreparing\.has\(id\)\|\|agentTasks\.owns\(id\)\)/);
  assert.match(sw,/pendingOperatorSends\.has\(id\)/);
  assert.match(sw,/finally\{relayPreparing\.clear\(\);\}/);
  assert.match(sw,/async function requireNoMission\(agentId\) \{\s*await assertRelayFree\(agentId\)/);
  assert.match(relay,/x\.event==='submission\.verified'&&x\.agentId===peer\.id&&x\.data\?\.relayAttemptId===attemptId/);
  assert.match(relay,/!a\|\|a\.review\|\|a\.conversationId!==peer\.conversationId/);
  const impl=readFileSync(path.join(root,'src/lib/relay.js'),'utf8');
  assert.match(impl,/if\(result\?\.status!=='verified'\)\{await fail\(r,p,/);
  assert.match(impl,/const canSend=id=>owns\(id\)&&find\(id\)\.phase==='sending'/);
  assert.match(impl,/p\.phase='sending';await persist\(\);if\(!valid\(r,p\)\)return;/);
  assert.match(impl,/capture\(p\.id,p\.submittedUserTurnId\)/);
  assert.match(impl,/reply\?\.afterUserTurnId!==p\.submittedUserTurnId/);
  assert.doesNotMatch(impl,/engine\.submit|operatorPacket|dispatchUnitSend|chrome\.scripting/);
});

test('no test-only code ships: tests/, tools/ and route interception are absent from runtime sources', () => {
  const src = [];
  const walk = (d) => { for (const e of readdirSync(d)) { const p = path.join(d, e); statSync(p).isDirectory() ? walk(p) : src.push(readFileSync(p, 'utf8')); } };
  walk(path.join(root, 'src'));
  const all = src.join('\n');
  assert.ok(!/context\.route|page\.route|playwright|live-harness|__drvoLiveSubmitDone/.test(all));
});
