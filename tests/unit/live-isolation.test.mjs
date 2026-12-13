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
  assert.equal(canReadResponseText(c2.targetId), false);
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

test('static scan: engine.submit has exactly four call sites, all guarded', () => {
  const files = [];
  const walk = (d) => { for (const e of readdirSync(d)) { const p = path.join(d, e); statSync(p).isDirectory() ? walk(p) : p.endsWith('.js') && files.push(p); } };
  walk(path.join(root, 'src'));
  const sites = [];
  for (const f of files) {
    readFileSync(f, 'utf8').split('\n').forEach((line, i) => { if (/engine\.submit\(/.test(line)) sites.push(`${path.relative(root, f)}:${i + 1}`); });
  }
  assert.equal(sites.length, 4, sites.join(', '));
  const sw = readFileSync(path.join(root, 'src/background/service-worker.js'), 'utf8');
  // 1) operator 'send' from the extension's own pages (live gates in policy.checkSubmissionPolicy);
  //    a prepared task instruction cannot be sent untracked
  assert.match(sw, /async send\(\{ agentId, command, liveConfirmed, relaySupervisorId, relayToken, unitId = null, executionRequestId = null, preparedText = null \}\) \{\s*await storageGuard\(\);/);
  assert.match(sw, /if \(prepared\) throw new Error\('task-step-not-associated'\);\s*const r = await engine\.submit\(agentId, command, \{ liveConfirmed \}, chromeAdapter\);/);
  assert.match(sw, /sender\.id !== chrome\.runtime\.id \|\| !sender\.url\?\.startsWith\(`chrome-extension:\/\/\$\{chrome\.runtime\.id\}\/`\)/);
  // 2) task-associated operator send: association + single-send claim BEFORE the engine, manual confirmation or single-use inbox grant,
  //    and the outcome is always recorded
  const taskStart = sw.indexOf('// Task-associated send');
  const taskSubmit = sw.indexOf('await engine.submit(agentId, command, { liveConfirmed: relayAuthorized || liveConfirmed }, chromeAdapter);', taskStart);
  assert.ok(taskStart >= 0 && taskSubmit > taskStart, 'task send call site exists');
  const block = sw.slice(taskStart, taskSubmit);
  assert.ok(block.length > 100);
  assert.ok(block.includes("grant.token !== relayToken"));
  assert.ok(block.includes("grant.expires <= Date.now()"));
  assert.ok(block.includes("grant.unitId !== unitId"));
  assert.ok(block.includes("step.agentId !== agentId || step.prepared !== command"));
  assert.ok(block.includes("relayGrants.delete(relaySupervisorId)"));
  assert.match(block, /if \(u\.agentId !== agentId\)[^\n]*throw new Error\('wrong-task-association'\)/);
  assert.match(block, /if \(u\.status !== 'awaiting-operator'\) throw new Error\('not-awaiting-send'\)/);
  assert.match(block, /if \(u\.evidenceRefreshRequired && preparedText!==u\.prepared\) throw new Error\('mission-reload-updated-instruction'\);/);
  assert.match(block, /const missionRoot=o\.state\.tasks\[u\.rootId\];\s*const structuredMission = missionRoot\?\.mission && \['work','review','plan'\]\.includes\(u\.kind\);\s*if \(structuredMission\) await assertRegisteredChatPair\(missionRoot\.agentId,missionRoot\.supervisorId\);/);
  assert.match(block, /if \(structuredMission && \(!u\.prepared \|\| preparedText !== u\.prepared \|\| command !== u\.prepared\)\) throw new Error\('mission-instruction-modified'\);\s*if \(o\.state\.tasks\[unitId\]!==u \|\| u\.agentId!==agentId \|\| u\.status!=='awaiting-operator'\) throw Error\('not-awaiting-send'\);\s*if \(structuredMission && \(u\.prepared!==command \|\| u\.prepared!==preparedText\)\)throw Error\('mission-instruction-modified'\);\s*let relayAuthorized = false;/);
  assert.match(block, /await o\.beginOperatorSend\(unitId, agentId\);/);
  assert.match(sw, /\} catch \(e\) \{\s*r = \{ status: 'unknown'[^\n]*\n\s*\}\s*o\.operatorSent\(unitId,/);
  // 3) mock-page transport: liveConfirmed is never passed, so a live target would also fail policy (live-not-confirmed)
  assert.match(sw, /submit: \(id, cmd\) => engine\.submit\(id, cmd, \{\}, chromeAdapter\)/);
  // the orchestrator has no route to the ChatGPT adapter
  assert.match(sw, /const routes = \{ 'mock-virtual': sim \};/);
  assert.doesNotMatch(sw, /'chrome-chatgpt':/);
  // Auto Continue retains its isolated authorization path.
  assert.match(sw, /engine\.submit\(agentId, prompt, authorization, chromeAdapter\)/);
  assert.match(sw, /modeFor: \(agent\) => \(supports\(adapterForTarget\(agent\.targetId\)\?\.id, 'unattendedSubmission'\) \? 'continue' : 'prepare'\)/);
});

test('no test-only code ships: tests/, tools/ and route interception are absent from runtime sources', () => {
  const src = [];
  const walk = (d) => { for (const e of readdirSync(d)) { const p = path.join(d, e); statSync(p).isDirectory() ? walk(p) : src.push(readFileSync(p, 'utf8')); } };
  walk(path.join(root, 'src'));
  const all = src.join('\n');
  assert.ok(!/context\.route|page\.route|playwright|live-harness|__drvoLiveSubmitDone/.test(all));
});
