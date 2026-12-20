# Test Report - DRVO Agent Control 0.6.1

## Gemini browser target (Phase 1, DOM verified 2026-12-19)

- Added target `gemini` (`https://gemini.google.com/app/<8-64 hex>`; `/app` without an id is rejected) and adapter `chrome-gemini` with the same capability declarations as ChatGPT/Freebuff. Turn identity is generalized through `selectors.turnIdentity` (Gemini: `.conversation-container[id]`) and composer containment through `selectors.composerRoot` (`input-area-v2`); ChatGPT/Freebuff defaults are unchanged.
- Live probe (read-only + one authorized trial message in a cloud browser, then a console DOM dump in the operator's Chrome): Quill composer paste works without typing; send button exists only with text, has no `data-test-id`, and its aria-label is localized (English "Send message" / Arabic); generating shows the stop control instead of send/mic; turns are `.conversation-container[id]` with `user-query` / `model-response` children; replies are `.markdown.markdown-main-panel`.
- Added Gemini mock fixture (`tests/mock/gemini.html` / `gemini.js`: Quill composer in `input-area-v2`, send button only with text, stop control while running, `.conversation-container[id]` turns with `user-query` / `model-response`) and e2e case "Gemini Agent Loop" (target classification, readiness, 3 confirmed sends with a Gemini worker, reply capture, completion). The e2e fixture manifest grants the optional Gemini origin at install because headless Chromium cannot answer the permission prompt.
- E2E stabilisation found during the full run: the Gemini and Freebuff relay waits now require a fresh `running` status before `completed` (a prior run's completed snapshot was read too early); the Agent Loops dashboard test now also waits for the worker URL to be saved (pre-existing race).
- Not yet verified: stop-button markup during streaming (selector pending), `.markdown[aria-busy="true"]` during real generation, signed-out/quota banners, and a live message from the extension. No live message was sent from the extension.
- Agent Loop Gemini Supervisor and Worker links: fixed `relayAddWorkers` (a Gemini worker added while a loop is running was saved as ChatGPT) and `supervisorLink` when only `supervisorUrl` is passed; legacy `workerUrls` in `normalizeLinks` now classify Gemini URLs too. New unit test `Gemini supervisor and worker links are kept as gemini` in `tests/unit/agent-tasks.test.mjs`.
- Local checks (v0.7.4): unit 326/326, browser 20/20, conversation passed, Auto Continue 13/13, e2e 32/32 (includes the Gemini case), release check 7/7 (run with Windows bsdtar; Git Bash GNU tar breaks the zip extraction), `build:release` 0.7.4.

## Selectable Supervisor (v0.7.3)

- The Supervisor row in Agent Loop now accepts any supported type: ChatGPT, Freebuff, OpenCode, Kilo or Claude. CLI Supervisors use a project folder, model and the existing shared CLI job lifecycle; chat Supervisors keep URL links. Legacy `supervisorUrl` tasks still load and new links store `supervisor` too.
- Backend bridge changes: `prepareRelayTeam`, `relayStart`, `agentTaskStart`, `relayAddWorkers`, `agentTaskAddWorkers` accept CLI Supervisor descriptors and mix CLI with chat peers; task link normalization reserves a CLI Supervisor project directory.
- New unit coverage: CLI Supervisor resuming its session, dispatching to a CLI worker, receiving the worker report and completing on DRVO_DONE (`tests/unit/relay.test.mjs`); CLI Supervisor link normalization, link keys and cross-task project conflict (`tests/unit/agent-tasks.test.mjs`). E2E: Agent Loop UI test saves and reloads a Claude Supervisor (default `sonnet`, changed to `opus`) and hides the chat URL row.
- Local checks: unit 322/322, `build:release` 0.7.3, full `npm test` (browser, conversation, Auto Continue, e2e and release check) run before handoff. Live Claude Supervisor run is not exercised by local fixtures; the CLI login itself was verified separately.

## Claude Code CLI Worker (v0.7.2 / backend 0.3.14)

- Added a Claude Code CLI provider (`backend/src/claude.ts`) on the shared durable CLI job lifecycle: `POST/GET /claude/jobs`, `/claude/pick-directory`, `/claude/worktrees/cleanup`, ext-role only, with the same receipts, cancellation, restart, rate-limit and per-Worker worktree/branch rules.
- Runs the installed `claude` CLI with `-p --output-format stream-json --verbose --model <alias-or-name> --permission-mode bypassPermissions`, resumes with `--resume <session-id>`, sends the prompt over stdin and parses stream-json events (session id, final result, tokens, cost, rate limit). Default model alias is `sonnet`. Authentication is the operator's own Claude Code CLI login; DRVO stores no Claude credentials.
- Agent Loop supports Claude workers beside ChatGPT, Freebuff, OpenCode and Kilo; relay, task normalization, dashboard readiness and the Worker type selector include `claude`.
- Local checks: backend build passed; `tests/backend/opencode.test.mjs` 13/13 (includes new Claude provider and route tests); unit suite 320/320; browser reliability 20/20; mock conversation, Auto Continue (13/13) and full e2e passed, including the new Claude worker selection/model-persistence check in the Agent Loop UI e2e test; release check 7/7 (ran with Windows `tar.exe` first on PATH; Git Bash GNU tar cannot read the zip); `build:release` produced the 0.7.2 dev build. Live Claude run not tested because the CLI is not signed in on this machine.

## Freebuff Agent Loop identity-churn recovery (v0.6.22)

- Readiness now transports the latest assistant turn's bounded opaque identity and aliases alongside the existing user-turn identity (still no reply text).
- Relay manual-turn detection reconciles user-marker identity changes when the latest assistant reply is unchanged, and defers the `relay.manual-turn` log until a new reply is actually captured. Repeated/churned identities therefore do not emit duplicate manual-turn events.
- Re-capturing an already stored reply turn is still never stored or forwarded twice, but now returns the lane to idle/queued work instead of terminating the unattended Agent Loop. OpenCode duplicate receipts use the same non-terminal rule.
- Local regression coverage: relay identity-churn/no-duplicate-manual-turn, duplicate-reply continuation, readiness assistant-identity transport, and browser fixture assistant identity assertions. Full browser/live validation remains pending.

## Updater lock recovery and build/release separation (v0.6.19)

- Abandoned updater locks are recovered safely: the lock records its owner PID and time; a lock is removed only when its owner process is gone or it is older than 15 minutes. An active lock is never removed, and leftover .download-* directories are cleared only after the lock is held.
- Development builds now go to build/, and release/ is reserved for verified signed packages staged by the updater. build-release rejects writing to release/, so a local build of a version can no longer collide with an approved signed release.
- Regression tests cover dead-owner lock recovery, legacy lock age recovery, active-lock refusal, leftover download cleanup, default build path, reserved release/ guard, signed staging ignoring a same-version local build, and extension install from a signed package while a dev build exists in build/.
- Local: tests/updates pass (24/24) before the version bump; CI validates the full suite on the release PR.
## Freebuff Agent Loop verified-send identity fix (v0.6.18)

- Scoped Freebuff reads to the thread named in the URL (`#workspace-chat-<threadId>`): hidden threads stay mounted with their own composer and turns (`article.msg.user[data-msg-id]`), so page-wide counts and the last user-turn ID could come from a hidden thread.
- After a verified relay send without a new user-turn identity, the submit verifier now waits (bounded, event-driven, at most 8 s) for the new turn to receive `data-msg-id` / `data-run-id`; the live page renders the optimistic turn without an ID first.
- Freebuff mock now mirrors the live markup: composer inside the thread wrapper, a hidden second thread with its own composer and turn, and a new turn that gets its ID 120 ms after send.
- Local: `npm run test:unit` 303/303, `npm run test:browser` 20/20, `npm run test:e2e` 30/30 (incl. Freebuff Agent Loop). No live signed-in Freebuff session was tested.
## Freebuff Worker candidate (v0.6.17)

- Added the `freebuff` live-browser target/adapter and `Freebuff` worker type in Agent Loop, mirroring ChatGPT behavior with Freebuff DOM selectors.
- Unit: 303/303 passed (`npm run test:unit`), including URL policy, readiness, relay compatibility and capability tests.
- E2E: the new Freebuff Agent Loop case passed alone and after the existing Agent Loop UI case; all 29 existing E2E cases passed in the full run before this case, and the paired Agent Loop run passed 2/2.
- Auto Continue owner-lock verification passed; the full `test:autocontinue` command did not finish within the timeout after 8 passing cases.
- No live signed-in Freebuff session was tested; DOM behavior was verified against the local Freebuff fixture.

## Windows backend update activation fix candidate (v0.6.16 / backend 0.3.12)

- Updater tests cover a staged backend that is not the running runtime (pending until `/health` reports the catalog version and commit), active backend no-op, automatic selection including `windows-backend`, and staging rename retry.
- Host verification after install: `/health` reports the selected backend version and runtime commit; automatic policy includes `windows-backend`; previous backend remains in `current.json` for rollback; SQL schema and credentials untouched.


## v0.6.1 Auto Relay + auto-confirm (this branch)

Ported the bounded Auto Relay onto the 0.6.0 supervised-mission architecture and shipped it as 0.6.1. Verified locally on this machine:

- Unit: 249/249 (incl. 9 relay tests: turn-key dedupe, full-reply storage, hop limit, AC/mission yield, unknown-outcome no-retry, rate-limit retry).
- Auto Continue E2E: 12/12 — new "Auto Relay" case drives two mock agents through a full hop-limited chain (6 sends A-side, 5 B-side, replies stored per turn).
- Main E2E: 28/28 — Live ChatGPT path now proves auto-confirm: a live send on the seeded project conversation verifies with NO per-send tick and no liveConfirmed flag; explicit-confirm path still verified with auto-confirm OFF.
- Browser reliability: 20 checks; conversation-state acceptance: passed.
- Release: build:release produced DRVO-Agent-Control-0.6.1 (57 files runtime-only, no mock/localhost); test:release 7/7 incl. 0.1.0 and 0.6.0 upgrade/rollback with data preserved.

Behavior notes: capture reads the FULL last reply (was ~3.5k); dedupe is by turn identity so identical reply text in a new turn relays normally; relay yields sends (still captures/stores) while Auto Continue or a supervised mission is active; liveAutoConfirm defaults ON and can be switched off in Settings.
## v0.6.0 required result acknowledgement candidate — PR #36

Added persistent checkpoint failure/recovery fixture for a validated plan: no duplicate child or command, explicit acknowledgement failure, later successful save and restore. Previous 6208a98011f980c9af3601e87c8c01ea2c070fe9 unit and release-build steps passed in run 49063742929 at observation. New exact-commit CI pending. Local checkpoint confirmation does not establish SQL delivery or unattended live communication.

## v0.6.0 pre-send checkpoint candidate — PR #36

Added fault-injection coverage for rejected pre-send persistence, no submission callback, scoped agent pause, restart recovery and a later successful durable claim. Previous 8e5640109140ab38dc6874fb05f8264591836ce4 unit, backend tests and release-build steps passed on run 49063628087 at observation; full regression pending. New candidate CI pending. No live send or production changes.

## v0.6.0 accepted plan evidence candidate — PR #36

Exact previous candidate d96f5bb0282fdced204eafef25696748f459a1eb passed Clean build 49062302435 including full regression and Windows backend. Expanded fixtures cover accepted plan evidence, rejected/duplicate packets, cancelled-plan restore and SQL task JSON projection. New candidate checks pending. No live reply collection or deployment demonstrated.

## v0.6.0 snapshot projection retry candidate — PR #36

Added isolated coverage for a rejected snapshot write followed by recovery from the latest source without another storage notification. Previous a66939c3ccca9e70e8e33602a8a14b7727f42325 unit, central/update and release-build steps passed on run 49062193674 at last observation. Full regression and new candidate CI pending. No actual SQL or automatic live conversation transport demonstrated.

## v0.6.0 mutable projection receipt candidate — PR #36

Added isolated A→B→A snapshot identity and failed-write fingerprint tests. Earlier 843631d72abf5f60ed937de473bac8c8181c1c7d unit, central/update and release-build steps passed on run 49062081553 at last observation; full regression pending. New candidate CI pending. No live SQL or automatic conversation transport demonstrated.

## v0.6.0 outbox receipt recovery candidate — PR #36

Added isolated local storage read and post-receipt write failure fixtures. Verify that committed events retain their keys and duplicate receipts clear them on recovery, with no command replay. Exact candidate CI pending; real SQL/Chrome integration and automatic conversation transport remain unverified.

## v0.6.0 structured cycle and late review candidate — PR #36

Added isolated structured plan/worker/review checkpoint lifecycle and late decision audit tests. Active failed-test approvals remain rejected; stopped missions may retain identity-validated decisions for audit only with no progress or new dispatch. Previous candidate 766121dee1a5fb66a0e1c0f766a7b0b8203696b7 Clean build 49061423554 was in progress at this checkpoint. New candidate CI pending; no live conversation integration or deployment claimed.

## v0.6.0 stopped-send recovery candidate — PR #36

Exact baseline 8551b7050d6532ab66d3ed7e1e730cfba44d3104 Clean build 49060208217 succeeded, including full regression and Windows backend. Added focused-card recovery of uncertain sends and tests for cancelled plan reconciliation and isolation of outstanding results; new CI pending. No actual live transfer or installation established.

## v0.6.0 workflow recovery candidate — PR #36

Exact baseline 89f037d66e23fef9c257d32460309e7bfb34ba51 Clean build 49050155789 succeeded (extension full regression and Windows backend). Added regression coverage for interrupted supervisor-plan recovery and a prepared sibling alongside an independently paused child. New commit CI pending; no installed-device test or automatic live conversation result transfer established.

## Project-chat supervision candidate (verification pending)

Clean build 48934064295 succeeded on a85997860369bc2c7153f42d2fd9e514b8954885: 191 unit tests passed, 29 central/update tests passed and packaged direct-chat registration, linking, reopen, project mismatch and supervised lifecycle passed. The prior modal test incorrectly entered a draft behind a native modal; the corrected fixture enters it before opening. Added supervisor default persistence, version-conflict, project isolation and new mission prefill tests in subsequent commits; final candidate verification pending.

Added unit coverage for stable visible project IDs, renamed slugs, same conversation aliases, different projects and unknown URL forms. Packaged workspace fixture now exercises role registration, linking from the supervisor card, opening the saved supervisor conversation, project-path mismatch refusal and existing operator-mediated mission review. These are intercepted local pages, not actual ChatGPT sessions. Exact candidate CI and full regression still required; no installation or live supervision claim.


## v0.5.7 queue and instruction integrity candidate

Exact branch CI 48927697597 passed before version/docs changes: 188 unit passed, one skipped, zero failed; 29 central/update passed; packaged lifecycle passed including rejection of changed and stale structured command before claim. Earlier CI 48926888203 exposed missing final preparation checkpoint after resume; the corrected test passed in 48927036336. v0.5.6 full suite 48926500149 passed with 187 unit, 11 Auto Continue, 28 browser E2E, release suite 7 recorded passes (0.1.0 fixture absent), and explicit v0.5.5 rollback/v0.5.6 upgrade evidence. Final candidate CI and actual installation pending.


## v0.5.6 instruction budget candidate — PR #32

CI 48926035091 passed before the version/docs changes: 187 unit tests passed, one skipped, zero failed; 29 central/update tests passed; packaged supervised lifecycle passed. Overflow retains required content and blocks before dispatch; current worker report and independent observation cannot silently disappear. Full regression of final candidate and installed verification pending. No live conversation sends.

## v0.5.5 final verification — PR #31

Run 48925340284: 28 browser E2E passed; release suite recorded 7 passed, zero failed (old 0.1.0 fixture unavailable/skipped). Explicit non-skipped prior-release rollback evidence verified v0.5.4 -> v0.5.5 and back, preserving agents, settings and Auto Continue configuration. Disposable fixtures cleaned. Merged 036364d8977a90f1fe245fa367e48bd77b5719b3; exact main Clean build 48925899662 and unified artifacts 48925899676 succeeded. Owner release receipt recorded; local installation and actual publication not established at this checkpoint.


## v0.5.5 targeted correction candidate

PR #31 baseline Clean build 48923181446 passed: 184 unit tests passed, one skipped, zero failed; 29 central/update tests passed; packaged supervised lifecycle passed. Named rework preserves unaffected claims pending review across restoration. v0.5.4 full regression 48922309045 failed one obsolete Auto Continue label assertion; isolated rollback 48922814589 failed three scenarios relying on production seed agents no longer shipped. Updated test-only fixtures and assertions; no production seed change. Final v0.5.5 CI and prior-version rollback/full-suite re-run pending. No real conversation sends or installed device verification.

## Exact-commit Actions evidence and freshness checkpoint

Baseline v0.5.4 CI 48921275529 passed. Subsequent CI 48921535869 failed the static live-isolation scan due to the added preparedText argument. Updated the assertion to require the new signature, actual task-associated submit location and freshness guard; retained the four-call-site and live authorization assertions. Added tests for bounded exact-SHA Actions results, mismatched repository/commit, unavailable Actions results, and supervisor evidence refresh. Latest combined candidate CI pending. No real repository, production deployment, or local install verification.

## Independent GitHub commit evidence candidate

v0.5.3 PR #29 Clean build 48920576013 and main Clean build 48920717518 passed; isolated packaged supervision lifecycle passed. Unit run 48920538846: 180 passed, one skipped, zero failed; central/update 29 passed. New v0.5.4/backend 0.3.8 candidate adds regression tests for exact commit identity, registered-repository restriction, read-only role, stale-round protection and no criterion approval. Baseline candidate Clean build 48921275529 passed. Subsequent tests cover refreshing unsent review instructions while retaining already sent instructions. Latest exact candidate CI pending; no external repository check or installed test performed.

## Supervisor evidence and import candidate

v0.5.2 combined Clean build 48919486857 and main Clean build 48919638012 passed. Evidence gate Clean build 48919781499 passed before fenced-packet/import-dialog changes. Added regression coverage for whole fenced JSON and identity mismatch. Latest CI and packaged dialog-specific verification remain pending. No real ChatGPT messages sent.

## Shared supervisor review queue candidate

Session recovery PR #27 Clean build 48918874560 passed at 244618e6dca4642be257d696a3fdee7d068e6c40. Multi-worker candidate adds an isolated three-worker test for FIFO, paused queue entries, restart, packet mismatch rejection and independent acceptance. Final combined CI and packaged review queue UI verification pending. No live sends.

## Supervisor session recovery candidate

v0.5.1 PR #26 Clean build 48918419080 passed before merge. New session recovery tests cover mission-scoped pause/resume, late results, restart, shared-agent isolation, unresolved-result replacement refusal and stopped send outcomes; packaged browser test exercises both Agents cards and reload. Latest candidate CI not yet verified. No live sends.

## v0.5.1 — Supervisor control candidate

Clean build 48917902598 passed for ad405cfd6dbe6e12e217a385e9552139cf159e57 before the Agents control changes. Added isolated packaged browser assertions for mission creation, worker/supervisor visibility, verified progress, persistence, confirmed cancellation and refusal of standalone Auto Continue during active missions. Latest CI and full release verification remain pending. No live message sent.

## Supervisor decision engine — PR #26 candidate

Baseline Clean build 48917505898 passed on a74adb13b2b7d24780000be2bd91914d727c62e0. Subsequent lifecycle hardening adds tests for packet-only mission results, immutable criteria, blocked in-flight reassignment, exclusive review, and current-round evidence. Latest CI and full npm test results must be verified separately; no live conversations were used in these changes. The release tag and installation are separate gates.

## v0.2.8 — Auto Continue startup

v0.2.7 created ChatGPT runs in waiting-cycle and offered initial preparation only for Auto Prepare. With no prior verified send, an idle ChatGPT agent never entered its first cycle. The ChatGPT Auto Continue Start button now schedules the configured initial prompt through the existing command engine when the exact conversation is Ready and Live sends is on. Enabling Live sends after Start triggers a fresh readiness check. Completed responses queue the next prompt up to Maximum execution cycles. A short response waits for the existing 30-second live-send interval before the next attempt. Stop, pause, drafts, review holds, binding checks and uncertain-outcome handling remain in effect.

Verification: 120 unit checks, 9 browser-reliability checks, 10 Auto Continue E2E checks and 7 release checks passed. The focused Chromium run intercepted the ChatGPT Project locally, clicked Start while live sends were off, enabled them, and observed exactly two configured prompts and two completed cycles. The five-cycle unit test observed exactly five sends. The same-ID v0.2.7 upgrade and rollback preserved agents, settings and Auto Continue config in isolation. No messages were sent through the real Chrome profile.


## Auto Continue without per-send approval — v0.2.7

`chrome-chatgpt` now declares `unattendedSubmission`, so Auto Continue runs in `continue` mode on ChatGPT too: after each verified cycle the continuation prompt is submitted automatically — exactly once — through the existing engine. The per-send confirmation is passed only on this auto path; **the global Live sends toggle is still required**, and the 30 s rate limit, draft protection, armed Stop window, binding checks and never-retried unknown outcomes all still apply. Live-policy refusals now stop the run with clear reasons (`live-disabled`, `live-rate-limited`). Manual Send Command keeps its per-send confirmation unchanged. Prepare mode remains for adapters that do not declare the capability.

Also restored the v0.2.5 workspace-UX changes that an intermediate edit had reverted in `sidepanel.js` (agent cards, blocking reasons, Show conversation, live badge, review colours).

Verified: **119/119 unit**, **10/10 Auto Continue e2e** (incl. the rewritten ChatGPT test: automatic continuation submitted with zero approvals, exactly once, cycle limit respected), **28/28 run e2e**, **7/7 release checks** — runtime-only zip (38 files, 368.5 KB), fixed id, launcher, crash recovery, 0.1.0 and **0.2.6 → 0.2.7 → 0.2.6** upgrade/rollback (same id, all data kept, no run resumes). `release/SHA256SUMS.txt` records all v0.2.7 hashes; `release/DRVO-Agent-Control-0.2.6` (and 0.2.5) preserved for rollback. Install: `Load unpacked` → `release\DRVO-Agent-Control-0.2.7`.

---

# Test Report — DRVO Agent Control 0.2.6

## Auto Prepare initial-prompt fix — v0.2.6

Fix: starting Auto Prepare on an already-READY conversation with zero completed cycles now stages the initial continuation prompt immediately for operator approval (previously it waited in `waiting-cycle` for a cycle that could never start). Implemented in `src/lib/auto-continue.js` (`start()` triggers an immediate readiness resample; `handleSample` stages once when `phase === 'waiting-cycle' && cycles === 0 && mode !== 'continue'`). Remaining READY samples while `awaiting-approval` return early — no duplicate prompts. Mandatory approvals unchanged: staging never sends; every send still goes through the existing engine with per-send confirmation.

Verified on this tree: **119/119 unit**, **7/7 release checks** — runtime-only zip (38 files, 365.2 KB unpacked), fixed extension id, launcher workspace, crash recovery, 0.1.0 upgrade/rollback, and **0.2.5 → 0.2.6 upgrade/rollback** (same id, agents/settings/Auto Continue config kept both ways, no run resumes). `release/SHA256SUMS.txt` records all 38 v0.2.6 hashes. `release/DRVO-Agent-Control-0.2.5` is preserved untouched as the rollback copy. Install: `Load unpacked` → `release\DRVO-Agent-Control-0.2.6`.

---

# Test Report — DRVO Agent Control 0.2.5 (Auto Continue)

## Workspace UX simplification — v0.2.5 update

The workspace window now treats the agent controller as the primary interface: agent cards (name, connection, composer readiness, needs-review warning, Auto Continue/Auto Prepare checkbox labelled by adapter capability, continuation prompt, max/current cycles, Start/Pause/Resume/Stop, last action, blocking reason, Show conversation) fill the central area in a responsive grid; clicking a card selects the agent and the selected card is unmistakable (accent border, tint, Selected badge). Projects, Project agents, Tasks/Communication/Delivery/History, the conversation monitor, checkpoints and the capability matrix moved into a collapsed **Advanced Workspace** — no project or task is needed for standalone agent control. Needs attention now lists **Agent warnings** (review flags, lost connections with the reconnection hint, stopped Auto runs) separately from task warnings. Live sends status is a prominent header badge in both views. Needs review renders in warning colour (was green when connected). Enabled-but-not-started Auto runs read "Enabled — not started (press Start)", distinct from a running cycle. Uncertain submission outcomes are still never cleared automatically.

Regression on this tree: **118/118 unit**, **10/10 Auto Continue e2e**, **28/28 run e2e** (incl. automatic READY → NOT_READY → READY with zero clicks), **9/9 browser reliability**, **50/50 mock conversation cycles**, **7/7 release checks** (runtime-only zip 38 files / 366.9 KB, fixed id, launcher workspace, crash recovery, 0.1.0 and 0.2.4 upgrade+rollback). `release/SHA256SUMS.txt` records all v0.2.5 hashes; v0.2.4 remains the rollback copy.

**Live ChatGPT verification status:** not performed — the bound test tab was discarded and this session has no Chrome DevTools attachment; waking the tab and any live send require the operator. The intercepted chatgpt.com e2e covers the same transitions and the Auto Prepare staging path. Manual check on the dedicated non-production conversation: open the conversation tab → badge should show Ready automatically (no Refresh Status) → send any message → badge flips Not Ready during generation → Ready after; enable Auto Prepare on the card → after a verified cycle the prompt is staged once with "Awaiting approval" and the toolbar badge counts it.

## Auto Continue — v0.2.5

### v0.2.4 verification

The v0.2.4 release was verified statically in this session: all 39 file checksums in `release/SHA256SUMS.txt` matched, **92/92 unit tests** passed, **9/9 browser reliability**, **28/28 e2e**, and **6/6 release checks** (including upgrade/rollback from 0.1.0). The extension ID `eonbilgoipcmbfneflamndjcbifckpmc` matches across the manifest key and Windows launcher.

**Live readiness verification blocker:** The DRVO Project Test Agent's bound tab (conversation …4d5a0ea68d31) was discarded ("Tab asleep") in Chrome. Waking it requires a mouse click in Chrome, which computer-use read-tier permissions do not allow. Claude in Chrome cannot act on tabs outside its own group, and a second tab would not rebind while the old one exists. Sending a ChatGPT message to trigger NOT_READY → READY transitions requires explicit operator authorization. Live READY → NOT_READY → READY therefore remains unverified in v0.2.5. The v0.2.3 live acceptance (documented below) previously confirmed these transitions on the same conversation.

### v0.2.5 implementation — Auto Continue

Adds per-agent Auto Continue with a full state machine (waiting-cycle → in-cycle → settling → submitting or awaiting-approval → completed/stopped). Mode is derived from the adapter's `unattendedSubmission` capability: mock-page → `continue` (fully automatic), chrome-chatgpt → `prepare` (stage and wait for operator approval).

### Auto Continue test results

| Suite | Result |
|---|---|
| Unit tests | **118/118 pass** (23 new Auto Continue unit tests, 2 new readiness-monitor tests, 1 new readiness test) |
| Auto Continue e2e | **10/10 pass** |
| Run e2e | **28/28 pass** |
| Browser reliability | **9/9 pass** |
| Conversation state | **50 cycles pass** |
| Release check | **7/7 pass** (includes 0.2.4 → 0.2.5 upgrade/rollback) |

**Total: 222 automated checks, 0 failures.**

Auto Continue e2e detail:
1. Defaults: disabled by default, prompt "كمل تنفيذ", max 5 cycles, mode follows adapter capability.
2. Full mock loop: READY → NOT_READY → READY detected automatically, exactly one continuation per verified cycle, stops at the cycle limit (3 cycles: 1 instruction + 2 continuations).
3. Multiple agents independent: different prompts and limits, concurrent cycles.
4. False-ready gap: response starts late after a send; no extra continuation produced.
5. Stop and Pause: no continuation after Stop; Resume waits for a fresh verified cycle.
6. Draft protection: an unsent draft stops the run and is never overwritten.
7. Conversation change: changes during a cycle stop the run; nothing sent to another conversation.
8. Uncertain submission: outcome stops the run and is never retried.
9. ChatGPT adapter (intercepted locally): Auto Prepare only — prompt staged, "Awaiting approval", badge shows '1', nothing sent until operator confirms via Load prompt → Confirm → Send; live turned off afterward.
10. Browser restart: an active run is never resumed; stopped with reason 'browser-restart'.

Release check detail (7th check): upgrade from 0.2.4 → 0.2.5 candidate and rollback — same extension ID, same agents, live forced off, Auto Continue disabled by default after upgrade, config kept through rollback and re-upgrade, no active runs after re-upgrade.

### Stop conditions verified

- Disable checkbox → immediate stop
- Pause → no continuation; Resume → waits for new cycle
- UNKNOWN (confirmed after 1500 ms) → stop
- Binding change → stop
- Uncertain submission → stop, never retried
- Unsent draft → stop, draft preserved
- Cycle limit → completed
- Conversation change → stop
- Browser restart → stopped 'browser-restart'

### Limitations

- **ChatGPT: Auto Prepare only.** The `chrome-chatgpt` adapter does not declare `unattendedSubmission`. Each continuation is staged and requires operator approval (Load prompt → Confirm → Send).
- **Live readiness not verified in v0.2.5.** The bound test tab is discarded; waking it and sending a live message both require actions outside current permissions.
- **UNKNOWN confirmed after 1500 ms.** A single UNKNOWN sample triggers a resample after 1500 ms; if still UNKNOWN, the run stops.
- **Cycle count definition.** Cycles count every completed response cycle including the first operator instruction. With max 5 there are at most 4 automatic continuations.
- **Stable `installed/` folder upgrades remain unvalidated on Windows.** Use `Load unpacked` from versioned release folders.
- **Evidence timeout.** If no NOT_READY 'response-in-progress' is observed within 120 seconds of a READY state in-cycle, the run stops with 'cycle-not-observed'.

### Checksums

Built by `tools/build-release.mjs`; recorded in `release/SHA256SUMS.txt`. The 0.2.4 release folder remains intact for rollback.

### Evidence screenshots

- `docs/evidence/auto-continue/mock-loop-completed.png` — full mock loop completed at cycle limit
- `docs/evidence/auto-continue/chatgpt-awaiting-approval.png` — ChatGPT prepare mode awaiting operator approval
- `docs/evidence/auto-continue/after-browser-restart.png` — stopped after browser restart

Date: 2026-12-09

---

## Automatic prompt readiness — v0.2.4 candidate

v0.2.4 replaces the manual Refresh Status sampling with automatic, event-driven readiness detection. For every connected agent the service worker injects one self-contained `readiness-observer` into the exact bound tab (`src/adapters/readiness-observer.js`, `src/lib/readiness-monitor.js`). The observer watches only permitted composer/control UI, emits a hint when its UI fingerprint changes, and never reads message text, types or clicks. Hints are accepted only from this extension, with the session token, the exact tab id and the bound conversation; each accepted hint triggers one read-only `readiness` sample through the existing page agent, and `READY` / `NOT_READY` / `UNKNOWN` is published to `chrome.storage.session.promptReadiness` for the agent-list badge. Tab `loading` drops the session so no stale state survives a reload; `complete` re-attaches on the fresh document; injection is idempotent per token and retried on the next sync; in-flight samples are deduplicated per agent; observers self-disconnect on origin/path change, `pagehide` and token replacement, so there is at most one observer per document and no polling.

Defects found and fixed in the interrupted implementation: the injected observer functions were not self-contained (Chrome serializes only the function source, so module-scope helpers would have thrown `ReferenceError` in the page); a failed injection was never retried because the duplicate-attach path skipped re-injection; a tab reload destroyed the observer with no re-attach path; the workspace `renderMonitor` targeted a `#conversation-monitor` element missing from `sidepanel.html`, which aborted `initWorkspaceUI` and left the workspace unrendered; and the release check clicked Load demo before the workspace finished wiring its controls.

Regression results on this tree: **92/92 unit** (incl. 6 new readiness-monitor tests: READY → NOT_READY → READY via hints, independent multi-agent monitoring, stale-token/foreign-sender rejection, idempotent re-inject, injection-failure retry, sync/detach cleanup), **9/9 browser reliability**, **50/50 mock conversation cycles**, **28/28 extension E2E** — including automatic badge transitions Ready → Not Ready → Ready on the intercepted ChatGPT page with **zero clicks and no Refresh Status use** — and **6/6 release checks**: runtime-only zip (37 files, 323.8 KB unpacked, 109.4 KB zipped), release channel with no mock target or local permissions, fixed extension id, launcher workspace window with state persisted across a restart, crash recovery, and same-id upgrade/rollback. `release/SHA256SUMS.txt` records all 39 v0.2.4 hashes; earlier releases remain untouched for rollback. The installed v0.2.3 was not modified. Live ChatGPT submissions remain off by default and every send keeps its existing confirmations; readiness never authorizes a send.

## Simplified prompt readiness — v0.2.3 maintenance candidate

The maintenance candidate is based on the verified v0.2.2 source release. It adds only a read-only Ready / Not Ready / Unknown check and a Refresh Status control in the existing agent list. The separate P0 state-machine source experiment below is outside this package.

A known live idle layout requires an empty enabled composer, a visible enabled Start Voice control in its composer container, and no visible generation or busy control. A recognized generation control, draft, review hold, submission in progress, loading tab or other known blocker returns Not Ready. Unrecognized controls, changed bindings or unavailable inspection return Unknown. Refresh is a sampled check. DRVO invalidates the badge when it observes tab, binding or submission changes and expires unused samples after 12 seconds. Unknown calls for direct inspection of the bound conversation.

All 127 automated checks passed: 84 unit, 9 browser reliability, 28 extension E2E and 6 package checks. The extension E2E verified the badge through Unknown, Ready, Not Ready while a generation control was present, and Ready after it disappeared. Refresh caused zero clicks and no composer edits. A separate isolated upgrade from the actual v0.2.2 release to v0.2.3 and rollback retained the same extension ID and a stored verification marker. All 36 candidate files and archives matched the staged checksums. The versioned candidate is staged beside the recoverable v0.2.2 release.

**Live acceptance passed in installed v0.2.3.** Chrome reported the same extension ID and the versioned v0.2.3 folder. In the dedicated non-production Project conversation ending in 4d5a0ea68d31, Refresh Status showed Ready with an empty composer and Start Voice, Not Ready while the Stop control was visible and ChatGPT was responding, and Ready after Stop disappeared and the empty composer and Start Voice returned. A single operator-authorized test prompt was sent directly in ChatGPT at 19:31 local time, with DRVO live sending left off. The conversation showed two user turns afterward, up from one. All three registered agents and the prior activity log were present after the upgrade. Production Referral Code remained in Needs review and received no new command. The badge reports a refreshed snapshot and expires when stale.



## P0 Conversation State Engine — source and isolated verification

- A five-tab Chromium scenario completed 50 mock cycles with zero duplicate clicks, wrong-target sends or false-ready transitions. It exercised a short response finishing immediately, delayed generation, longer generation with an editable composer, and concurrent foreground/background tabs. Separate cases covered a temporary false-ready interval, unavailable Send, draft, busy, discarded tab, approval, network, error, pause, close, navigation, reload, unknown send and verification timeout.
- The five-tab run took 9.50 seconds, about 1.00 aggregate Chromium CPU-seconds, and 536 MB summed Chromium working set on Windows. Working set includes browser and renderer overhead and can count shared pages more than once. The observer adds no runtime dependencies or recurring background polling.
- The installed v0.2.2 Workspace showed live sends OFF, DRVO Project Test Agent connected, and Referral Code in Needs review. Using Show conversation tab opened the exact non-production Project conversation. It showed an empty composer and no visible generation control. These were read-only observations of one moment, with no live submission and no live completion transition verified.
- Fresh source verification passed 85 unit checks (83 baseline plus 2 new), 9 browser reliability checks, 28 extension E2E checks including Agent Monitor and scheduler continuation, and the dedicated 50-cycle mock test. The six release checks remain historical for the unchanged v0.2.2 package. All 101 existing release and rollback checksums matched.
- The source changes were exercised as an unpacked development extension in isolated Chromium. The release was not rebuilt, the active installation was not edited, and the verified v0.2.2 release remains recoverable. Package-level checks on the source changes and real ChatGPT response transitions remain unverified.



Date: 2026-12-09 · Regression baseline kept: all of Phase 01's 71 checks are still in the suite; a few were adapted to intentional Phase 02 behaviour (see §2), the rest are unchanged.

## Browser reliability maintenance — v0.2.2, 2026-12-09

**Production incident.** Chrome showed the enabled v0.1.0 extension loaded from `release/DRVO-Agent-Control-0.1.0`. The Production agent stayed in Needs review. The log shows two uncertain attempts (17:48:41 and 17:52:08 local time) and two pre-send Send-unavailable results (17:49:40 and 17:49:46). Chrome Find located two distinct user bubbles with the exact command `كمل تنفيذ` on the bound Project URL. The first showed 17:48; the second was later, without a separate visible timestamp. Both messages exist in the conversation, and attribution of the second to a particular click remains circumstantial. No additional production command was submitted and no review was acknowledged during investigation.

**Failing stages.** Binding and URL validation passed. The unknown cases reached the submission script and lacked the evidence v0.1.0 required to mark success. Its old attempt event was emitted before injection and cannot establish a click on its own. In the two Send-unavailable cases the old engine did not reach the click. The old verifier required a rising rendered user-turn count and a cleared composer within 10 seconds. The composer send wait was two seconds and grouped generation under the Send-unavailable message. Local Chromium reproduced delayed readiness and a flat count when a new user turn replaced an older rendered turn. The original production renderer state at the moment of failure is unavailable, so the exact missed predicate and the reason the button was unavailable in each historical event remain undetermined. The delivered Arabic bubbles rule out a blanket inability to send Arabic.

**Version comparison.** The v0.2.0 directory contains no runtime files. The v0.1.0 release, v0.2.1 release, and the stable-folder v0.2.1 page agent had identical SHA-256 (`37f7f7e2ee8e171c32647195e079f62bbfe7ada0f3ede7f8cc1ca060196ec7ad`). Chrome was loading the versioned v0.1.0 folder. The stable `installed/` folder separately verified as v0.2.1 with 33 files.

**Maintenance changes.** The existing engine excludes hidden and inert editors, checks disabled ancestors, waits for a missing composer or delayed Send control within bounded windows, and uses the paste handler without requiring foreground focus. The focus-based fallback is restricted to a focused document and is not used if the paste event was handled. Before clicking, it rechecks the target path, editor identity, draft contents, generation and Send readiness. Verification allows a longer live window and accepts an opaque new user-turn DOM identity when the rendered count stays flat. It retains one click and requires a cleared composer on the expected path. The page agent does not read user or assistant message text. The log distinguishes tab, composer, draft, generation, readiness, click, verification, and review outcomes. Unknown submissions still require manual review and are never retried automatically. These are bounded, one-shot page observations.

| Check | Result |
|---|---|
| Local browser regressions | 9/9 passed. Standard English; background Project Arabic with delayed paste, hidden decoy, delayed Send, and delayed turn replacement; existing draft, busy generation, disabled Send, navigation, unknown with one click, discarded tab, loading tab. |
| Unit and existing extension E2E | 83/83 unit and 28/28 E2E passed, including duplicate prevention, multi-agent binding, and existing safeguards. |
| Release, compatibility, and recovery | 6/6 passed in isolated Chromium on Windows. Same-ID upgrade v0.1.0 → v0.2.2, rollback to v0.1.0 and re-upgrade retained storage. Restart persistence and interrupted-send recovery passed. All 35 v0.2.2 package/file checksums matched. |
| Resources | 33 runtime files, 303,780 bytes unpacked and 102,474 bytes zipped in the release test. Isolated Workspace measured 0.89 MB JS heap, 1,419 DOM nodes and 25,638 bytes of local storage. Runtime adds no dependencies or recurring polling. |
| Stable folder on Windows | 1/6 passed. First unpacked load worked. The self-reload test lost the extension runtime after the first upgrade and dependent checks failed. Automatic stable-folder upgrades are not validated on this host. Use explicit same-ID Load unpacked from the verified versioned folder and retain the prior folder for rollback. |
| Real non-production Arabic Project acceptance | v0.2.2 installed and running. The dedicated Project binding is verified live. The Arabic message was staged, but no submission reached the engine. See the installed follow-up below. |

### Installed follow-up — 2026-12-09

- Chrome Extensions reported v0.2.2 enabled, fixed ID `eonbilgoipcmbfneflamndjcbifckpmc`, loaded from `release/DRVO-Agent-Control-0.2.2`. The standalone Workspace independently reported v0.2.2.
- The two pre-upgrade agents and their conversation URLs survived. Referral Code retained its production tab and Needs review flag, including its 17:52:20 unknown event. DRVO Test Agent retained its URL and the 07:33:36 verified history item. Its tab was closed before and after the upgrade. The new Project Test agent seeded once, attached to tab `442463319`, and Show conversation tab opened the exact seeded Project conversation.
- Workspace displayed zero application projects and no tasks, pending approvals or reviews in the project queue. The production agent's local submission review is separate and remains active. There was no pre-upgrade task inventory for a live comparison. Populated task, project, settings, and checkpoint persistence is supported by isolated test evidence.
- The Workspace preview showed the exact Arabic command and non-production target. The Project tab was placed in the background. After both reported clicks, no new `command.prepared`, `tab.validated`, `submission.attempted` or `submission.verified` appeared for that agent. The chat still showed one original user turn, zero matching Arabic turns, and an empty composer. The first reported click occurred with live sends off. For the second, live sends were on, but the controller showed confirmation unchecked, Send disabled, and remained idle. Neither click reached the page engine. Exactly-once live Arabic submission remains unverified. No additional production sends or acknowledgments occurred.
- Live sends were disabled through Workspace Settings at 18:15:50 local time. Reload verified the OFF state, connected Project agent, production review, prior logs, and saved selection.
- All 126 maintenance checks passed: 83 unit, 9 browser reliability, 28 extension E2E and 6 isolated release checks. The first three suites were rerun after live installation. The existing release-run evidence was matched to the installed candidate checksums without rebuilding its active directory. All 101 release and rollback checksums matched. Busy and delayed verification were exercised locally only.
- The stable `installed/` directory is a separate v0.2.1 deployment. Its 33 files verify and the v0.2.2 release has the same key and permission set. Windows automatic reload remains unvalidated after loss of the extension runtime in isolated stable-folder testing. The tested upgrade and rollback method loads the versioned directory with the same ID and preserves storage. No files in an active extension directory were overwritten.


### Dedicated Arabic live acceptance follow-up — 2026-12-09

- Verified installed v0.2.2, the exact seeded Project conversation in tab 442463319, an empty composer, no visible generation control, and one pre-existing user turn.
- Staged `كمل تنفيذ` for DRVO Project Test Agent (Test) and enabled the global live toggle. Send Command remained disabled solely because the per-send checkbox was still unchecked in Workspace. After the operator indicated approval for that exact command, Computer Use applied the checkbox and independently confirmed Send Command was enabled.
- The operator reported clicking the enabled button. Workspace still showed the checked confirmation, enabled Send, idle controller, and unchanged Last action. The log showed no prepare, attempt or verification event for the Test agent. The exact Project page still showed one user turn, zero Arabic command turns and an empty composer. The operator click did not reach DRVO's send handler. No submission was observed and exactly-once live acceptance remains open.
- Live sends were switched off through Settings at 18:20:23 local time. Send Command became disabled. Production Referral Code remained in Needs review, and no production send or review acknowledgment occurred. No rebuild, reinstall or automated-suite rerun was performed.


Phase 03 has not started.


## 1. Summary
| Suite | Result |
|---|---|
| Unit (`npm run test:unit`) | **75 / 75 pass** (Phase 01: 39 · Phase 02 engine/workflow: 25 · history: 7 · adapters/binding: 4) |
| End-to-end (`npm run test:e2e`, extension loaded in Chromium) | **28 / 28 pass** |
| Release (`npm run test:release`) | **6 / 6 pass**, incl. upgrade 0.1.0 → 0.2.0 → rollback → re-upgrade |
| **Total** | **109 automated checks, 0 failures** |

What each status category means in this report:
- **Real, verified**: observed working in your real Chrome profile with the installed application.
- **Implemented, unverified live**: code plus automated tests against local pages or intercepted `chatgpt.com` URLs.
- **Mock only**: by design.
- **Unsupported**: not possible within the platform's rules.

The table is in `INTEGRATION_READINESS.md` §1.

## 2. Phase 02 coverage (requirement → tests)
| Requirement | Tests |
|---|---|
| Multiple real conversation bindings (incl. a ChatGPT **Project** conversation `/g/g-p-…/c/…`) | e2e "Phase 02 ChatGPT agents", persistence/restart e2e, `adapters-phase02` binding test |
| Executor/supervisor roles | `phase02` roles test, e2e (assign via UI) |
| Project isolation | `phase02` isolation test, review #6/#8 test |
| Task creation & editing | `phase02` creation/editing test, e2e task form |
| Acceptance criteria & verified progress | `phase02` verified-progress test (claims count 0; evidence mandatory), e2e progress strings |
| Rework | `phase02` rework test (only affected criteria; evidence superseded, never deleted), review #3 test |
| Dependencies / independent vs dependent subtasks | coordination scenario test, e2e demo |
| Conflict detection & prevention | scenario test (no two `db:customers` writers in flight), conflict-resolution test |
| Agent communication | communication test (decisions, contracts, contract change → re-review, requests to live agents), scenario (mock request/answer) |
| Context handover generation | handover test (all checkpoint sections, ≤ 4000 chars), e2e handover |
| Agent identity persistence | handover/replacement test, restore test, e2e replacement (registry id kept) |
| Checkpoint restoration | restore test, review #1/#2 test (restart while sending → needs-review) |
| Safe cancellation | cancellation test (unsent steps cancelled, in-flight finish and are recorded) |
| Duplicate prevention | operator workflow test, review #1 test, e2e (`not-awaiting-send`, `wrong-task-association`, `task-step-not-associated`) |
| History retention | `history.test` (paging, search, dedup, bounds, audit protection, export marker, classification) |
| Adapter capability enforcement | `adapters-phase02` (never dispatched even with a route), live-isolation static scan, e2e matrix |
| Mock automation: planning, execution, review, rework, continuation, recovery; concurrency; blocked agent isolation | coordination scenario test, planning test, continuation (editing test), blocked-agent test, e2e demo |
| Upgrade/rollback | release-check upgrade test |

Phase 01 tests adapted to intentional Phase 02 changes:
- **Context restore keeps the agent's identity.** It used to create a new agent; the scenario assertions now check the same id and the new conversation key.
- **An unknown outcome pauses only that agent.** `stopOnNeedsReview` now defaults to false, so the Phase 01 test sets it explicitly; a new test proves independent agents continue.
- **Side-panel activity log.** It stays bounded at 200 entries; the full event coverage is now asserted in the retention-managed history.

## 3. End-to-end results (2026-12-09T06:38Z)
- PASS Stable extension id (manifest key) matches the Windows launcher
- PASS Agent registration and correct target binding
- PASS Correct agent selection
- PASS Input detection, command insertion and single verified submission (target is not the active tab)
- PASS Duplicate submission prevention (concurrent sends to same agent)
- PASS Concurrent submissions to the same conversation are impossible (one agent per conversation)
- PASS Existing draft protection
- PASS Non-text draft protection (attachment only, enabled Send, empty text)
- PASS Conversation mismatch protection (tab navigated to another conversation)
- PASS Tab closure handling and binding restore with a new tab id
- PASS Browser permission failure handling (site access withdrawn from a bound tab)
- PASS Stop control cancels a prepared command before submission
- PASS Unknown submission outcome is reported honestly and never resent
- PASS Page state handled safely: signed-out
- PASS Page state handled safely: usage-limit
- PASS Page state handled safely: conversation-limit
- PASS Page state handled safely: input-unavailable
- PASS Page state handled safely: submit-unavailable
- PASS Network failure handled safely
- PASS Insertion fallback (no paste handler → execCommand) still single, verified
- PASS Older ChatGPT markup still supported (legacy selectors)
- PASS Live ChatGPT path (https://chatgpt.com URL, intercepted locally): seed, binding, gating, single verified send, rate limit
- PASS Self-verifying live harness: identity check, probe, single submit, refusals
- PASS Phase 02 workspace on local mock pages: project, roles via UI, task with acceptance criteria, automatic run with supervisor rework, verified progress, pause/resume, checkpoint
- PASS Phase 02 ChatGPT agents (chatgpt.com URLs intercepted locally): multiple bindings incl. a Project conversation, prepared instruction, task-associated confirmed send, duplicate/wrong-association refusal, operator result + review, verified progress, handover, conversation replacement keeps identity
- PASS Phase 02 MOCK coordination demo: independent vs dependent subtasks, contract, direct request, conflict, rework, context handover, approval, delivery, searchable history + audit export
- PASS Activity log (bounded rolling list) and execution history (retention-managed) record controller events
- PASS Persistence after reopening the controller and after browser restart

Workspace screenshots (actual, from the e2e run) are in `docs/evidence/e2e/`:
- `workspace-chatgpt-operator-flow.png`: two ChatGPT agents, one in a Project chat, operator-mediated task at 100%.
- `workspace-mock-pages-task.png`: mock pages with a supervisor rework.
- `workspace-demo-awaiting-approval.png`, `workspace-demo-communication.png`, `workspace-demo-history.png`, `workspace-demo-complete.png`.

## 4. Live checks (real Chrome, this session)
- **Installed 0.1.0 verified earlier:** one confirmed live send through the side panel (Phase 01 §4a below).
- **ChatGPT Project conversation.** I created the dedicated **"DRVO Test Project (non-production)"** (project-only memory) in your ChatGPT account with the browser tool.
  - Sending its first message from the browser tool was **refused by the permission system**, so the project has no conversation yet and the live Project binding is **not verified**.
  - The binding logic for project URLs, including moves and renames, is covered by unit and e2e tests.
- **Windows launcher:** not verified. During the session the PC was **locked** (lock screen in front), so desktop control could not reach Explorer.
- **Chrome restart recovery (live):** not performed, so as not to interrupt your work. The automated equivalent (restart with a persistent profile, Project conversation rebound) passes.
- **Live sending setting:** off (the e2e and release runs restore it to disabled; your installed extension's toggle was not changed by me).
- **No message was sent to any ChatGPT conversation in Phase 02.** The Phase 01 live send was not repeated.

## 5. Independent review (separate reviewer agent, read-only) and fixes
Result: **no critical issues.**
- No path dispatches automatically to ChatGPT; every live send passes the confirmation gates.
- ChatGPT replies are never read, binding is exact, the UI has no HTML injection, and v0.1.0's storage keys are respected.

It reported 6 important and 7 minor findings, each reproduced with a script. **All were fixed, with regression tests:**
1. **A step could be re-offered after a send if the task changed during the arming window.**
   - Fix: new persisted state `sending` (`beginOperatorSend`) before the engine runs. Re-gating, reassignment, cancellation, retirement and replacement all refuse it, and the outcome is always recorded.
2. **A service-worker restart mid-send left the step resendable.** Fix: on restore, `sending` → needs-review and the agent is paused.
3. **A rework verdict naming unknown criteria verified everything.** Fix: it now reworks all reviewed criteria and never verifies anything.
4. **Essential events were stored as diagnostics.** Fix: the audit flag is passed through, there is a shared `classifyRecord`, and a test covers it.
5. **Unbounded state growth.**
   - Finished steps of accepted or cancelled tasks are compacted into their root, which keeps its criteria, evidence and send records.
   - Closed conflicts are trimmed, and history payloads are clipped at 1.5 KB.
   - Sends are refused when storage is over 85 % of quota (`storage-near-full`).
6. **Plan subtasks could depend on another project's task.** Fix: only sibling keys are accepted, and `enqueue` checks dependency projects.
7. **"Mark done" on a live step left the task stuck.** Fix: it now goes to *awaiting result*.
8. **An answer could close a request in another project.** Fix: the lookup is project-scoped.
9. **Untracked sends of prepared text.** Fix: the UI clears the text when the association ends, and the service worker refuses a plain send of a prepared instruction (`task-step-not-associated`).
10. **Assigning an agent to an unknown project.** Fix: the project is validated first.
11. **Replacing a conversation could leave the stores inconsistent.** Fix: validation happens before the registry changes, and replacement is refused while an unknown outcome is pending.
12. **Criteria ids given as a string.** Fix: an array is required.
13. **The history export marker was a timestamp.** Fix: it is now a record id.

## 6. Resource measurements (2026-12-09, Linux Chromium on a virtual display; Windows numbers will differ)
| Measure | Value |
|---|---|
| DRVO extension process, idle | 25.4 MB PSS (25.6 MB after 45 s) |
| DRVO CPU time while idle for 45 s | 0 s (event-driven; no timers) |
| DRVO extension process with the workspace open, after the full MOCK demo run | 88.7 MB PSS (Phase 01: 67.4 MB with the demo loaded, not run) |
| DRVO CPU time for the full MOCK demo run (25 criteria, 2 projects, about 30 dispatches) | 2.61 s over 12.2 s |
| Total Chrome delta vs. no extension: idle / workspace | 21.3 MB / 115.6 MB |
| Workspace page JS heap | 2.49 MB |
| Local storage after the demo | 114.6 KB (engine 84.8 KB, history 16.9 KB, log 12.2 KB) |
| Runtime dependencies · extra processes · background timers | 0 · 0 · 0 |
| Release size | 0.2.0: 32 files, about 280 KB unpacked, 94 KB zip |

Raw data: `docs/evidence/release/memory.json`. Method: PSS from `/proc/<pid>/smaps_rollup` and utime+stime from `/proc/<pid>/stat`.

## 7. Rollback and recovery verification
- **Upgrade, rollback, re-upgrade** (release-check), using Chromium's own *Load unpacked* API on one profile:
  1. 0.1.0 loaded and data written.
  2. 0.2.0 loaded: same id, 0.1.0 data present, Phase 02 project created.
  3. 0.1.0 loaded again: runs, shows its agents, data intact.
  4. 0.2.0 again: Phase 02 project still present.
- **Release folders:** `release/DRVO-Agent-Control-0.1.0/` (the installed working version) is unchanged. Its lines in `release/SHA256SUMS.txt` are kept verbatim and the builder never deletes other versions.
- **Crash recovery:**
  - A submission interrupted by a browser restart becomes needs-review and is never resent (release-check).
  - A task step interrupted while `sending` becomes needs-review after restore (unit).
  - Live steps awaiting the operator survive a restart unchanged (unit).

## 8. Remaining limitations
See `INTEGRATION_READINESS.md` §3–4: replies are never read, so results are operator-entered; every send is operator-paced; you start new conversations; the Windows launcher, the live Project binding and the live Chrome-restart check are still pending.

---

# Phase 01 record (v0.1.0) — kept unchanged below

## Phase 01 test report

**Phase 01 is complete (accepted 2026-12-09).** The submission engine passed live on the real ChatGPT conversation (§4), and the **installed extension** then sent the test message from its side panel in the user's Chrome at 07:33 local: logged `submission.verified … user turns 2→3, input cleared`, with the message visible exactly once in the conversation (§4a, `docs/evidence/live-installed-2026-12-09.json`). All automated checks pass: **71** (39 unit + 27 e2e + 5 release). See **FINAL_ENGINEERING_GATE.md** and **INTEGRATION_READINESS.md**.
On 2026-12-09 at 03:28:38 UTC, DRVO's submission engine (`src/adapters/page-agent.js`, identity verified by SHA-256) entered and submitted `Respond with DRVO_CONTROL_TEST_OK only.` into the dedicated test conversation in the user's real, signed-in Chrome. It submitted **exactly once** and the result was **verified**. Nobody typed the message or pressed Enter in ChatGPT. The engine was driven through Claude in Chrome's page-script execution as an alternative Browser Adapter, because the Chrome extension can't be installed without one human step (§4).

### 1. Unit tests
`npm run test:unit` (Node 22, `node:test`): **33 / 33 passed.**
- `capabilities.test.mjs` (4) and `scenario.test.mjs` (4) are new; see INTEGRATION_READINESS.md §3.
- `policy.test.mjs` (8): the original 7, plus "orchestration and response reading are mock-only".
- `harness.test.mjs` (5): the engine source is ASCII with no `\u` escapes; the harness embeds the engine verbatim plus its hashes; the build is deterministic; non-conversation paths are rejected; the snippet parses.
- `orchestrator.test.mjs` (10), all simulation:
  - live orchestration is hard-disabled;
  - queues, independent sessions, concurrency limit and checklists;
  - incomplete checklist;
  - duplicate prevention;
  - pause and resume, both per session and per run;
  - bounded retry (pre-send failures only) and the per-session safety cut-off;
  - unknown outcome → needs-review → run stops, never re-sent;
  - checkpoint crash recovery, with no re-dispatch;
  - supervisor approval and the bounded rework loop;
  - safe stops: budget, deadline, usage limit, operator stop.
- `manifest.test.mjs` (2): least-privilege manifest; the fixed extension ID matches the Windows launcher, which uses no profile or debug flags.

Covers ChatGPT URL classification (including project `/g/…/c/…` URLs) and rejection of foreign and look-alike hosts. Also covers URL canonicalisation, permission patterns, command validation, needs-review blocking, and the live rules: disabled → not confirmed → allowed → 30 s rate limit.

### 2. Automated end-to-end tests
`npm run test:e2e` loads the unpacked extension in Chromium (Google Chrome for Testing 158.0.8127.107, headless). It drives the real side-panel UI and service worker against the locally owned mock page, which mirrors the **live ChatGPT markup observed on 2026-12-09** (see §3). **27 / 27 passed** (the original 22, plus 5 new: fixed extension ID, non-text draft protection, self-verifying harness, workspace + orchestration, workspace project board with the MOCK engineering demo). `npm run test:release` adds **3** isolated release checks (`docs/evidence/release/`). Raw results: `docs/evidence/e2e/e2e-results.json` (that folder is regenerated on each run).

| # | Requirement | Result | Evidence |
|---|---|---|---|
| 1 | Correct target binding | PASS | Agents bound to their own tab ids and canonical URLs |
| 2 | Correct agent selection | PASS | `selectedAgentId` follows the UI |
| 3 | Input detection, insertion, single submission | PASS | Exact test message, 1 click, composer cleared, user-turn count +1. **The active tab (another conversation) received nothing.** A decoy "Send" button outside the composer was never clicked, and a hidden inactive composer was untouched. |
| 4 | Duplicate submission prevention | PASS | Two concurrent sends → `verified` + `rejected (busy)`, exactly 1 submission |
| 5 | One agent per conversation | PASS | Refused in UI and service worker |
| 6 | Existing draft protection | PASS | `draft-present`; draft untouched; 0 clicks |
| 7 | Conversation mismatch protection | PASS | Navigated tab → "Conversation changed"; send → `url-changed`; other conversation 0 clicks |
| 8 | Tab closure + restore | PASS | `tab-closed`; reopened → rebound to new tab id → verified |
| 9 | Permission failure | PASS | `permission-denied`, 0 clicks |
| 10 | Stop control | PASS | Stop in armed phase → nothing submitted |
| 11 | Unknown outcome | PASS | 1 click, **never resent**, agent blocked until acknowledged |
| 12–16 | Signed out, usage limit, conversation limit, input disabled, no send button | PASS | Correct code, 0 clicks |
| 17 | Network failure | PASS | `network-offline` |
| 18 | Insertion fallback | PASS | With no paste handler: `paste-event → execCommand`, still a single verified send |
| 19 | Older ChatGPT markup | PASS | Legacy selectors still work |
| 20 | **Live path on a real `https://chatgpt.com/c/…` URL** (served locally by Playwright request interception, so no traffic left the machine) | PASS | Seeded *DRVO Test Agent* auto-bound when the tab opened. Gating: `live-disabled` → `live-not-confirmed` → UI send (toggle + Insert test message + confirm) **verified**, exactly 1 submission. Confirmation reset. Next send → `live-rate-limited`. |
| 21a | Fixed extension ID | PASS | Loaded ID `eonbilgoipcmbfneflamndjcbifckpmc` equals the launcher's |
| 21b | Non-text draft (attachment only) | PASS | Enabled Send with empty text → `draft-present`, 0 clicks |
| 21c | Self-verifying harness | PASS | Probe ok with identity match; tampered engine → refused; wrong conversation → refused; one verified submit; second run refused |
| 21d | **Workspace window + orchestration (simulation)** | PASS | Project grouping; live agent neither offered nor accepted (`orchestration-live-disabled`). Run: 2 executors + supervisor on 3 mock tabs, queued and started via the UI. Run-level pause: at most the 2 in-flight sends complete, nothing new starts. One supervisor rework round, final work approved. 6 tasks, each sent exactly once. Checkpoint persisted. A task queued after Stop is never dispatched. Screenshot: `docs/evidence/e2e/workspace-orchestration-sim.png` |
| 21e | **Project board + MOCK demo** (Cut Salon + Opal Poolside) | PASS | The capability matrix never shows unsupported capabilities as available. Demo loaded and run via the UI; approval gate; Cut Salon at 82 % (9/11) before approval; context-restore row and blocked/restored/rework events present; 100 % after approval; Stop all and Delete demo projects work. Screenshots: `docs/evidence/e2e/workspace-demo-awaiting-approval.png`, `workspace-demo-complete.png` |
| 21 | Activity log | PASS | All required events, including `agent.seeded`; ≤ 200 entries |
| 22 | Persistence | PASS | Survives panel reopen **and** a full browser restart (same agent ids); post-restart send verified |

Screenshots: `docs/evidence/e2e/panel-after-submit.png`, `panel-unknown-outcome.png`, `panel-live-path-intercepted.png`, `panel-after-restart.png`, `mock-after-submit.png`.

### 3. Live ChatGPT pre-checks (before the acceptance run; nothing sent by the controller)
Done in the user's real, signed-in Chrome through Claude in Chrome, on 2026-12-09:

1. **Test conversation created**: `https://chatgpt.com/c/<redacted-test-conversation>` (title "Test setup reply"), outside any project. Claude in Chrome typed and sent one setup message, as authorized. No production conversation was opened or modified.
2. **DOM survey (read-only)** found that three selectors from v0.1.0 no longer match. They would have made the first live test fail safely (`input-unavailable` / unknown outcome):
   - `#prompt-textarea` is gone; the composer is `div.ProseMirror[role=textbox]`.
   - `data-testid="send-button"` is gone; the button is `button[type=submit][aria-label="Send"]`, and it only exists while the composer has text.
   - `data-message-author-role` is gone; user turns are `[data-conversation-role="user"]`.
3. **Engine probe step executed on the live page**: `status: ok`. It found the visible composer empty, no limit banners, not signed out, and 1 user turn.
4. **Insertion rehearsal (no send)**:
   - `document.execCommand('insertText')` returned `false` on the live page.
   - A synthetic `paste` event was handled by ChatGPT's editor: the text appeared and the Send button appeared.
   - The editor's `Ctrl+A` + `Backspace` keymap cleared it, and the Send button disappeared.

   The engine was changed to use paste first, with execCommand as fallback, and to clear via the keymap.
5. **Incident during the rehearsal, resolved.** My first rehearsal script ignored visibility and inserted text into the **hidden** New-chat composer that ChatGPT keeps in the DOM. Nothing was sent. I found it, opened New chat, cleared it with Ctrl+A + Delete, and verified both composers were empty. The engine itself only uses visible composers. The mock now contains a hidden composer, and test #3 asserts it stays untouched.

### 4. Real ChatGPT acceptance test — RESULT

**Setup.** The user's real Google Chrome on Windows, already signed in, was used; no profile or cookies were touched. The target was the dedicated test conversation `https://chatgpt.com/c/<redacted-test-conversation>`, environment *Test*. The adapter was Claude in Chrome's page-script execution running the engine module.

**Code identity at the time of the send.**
- Selectors SHA-256 `09fdd278…`: exact match with the project file.
- `pageAgent` SHA-256 `7b4891b9…`: matched **only after normalising** one `\u200b` escape that the tool transport had decoded into the literal character, a 5-character difference on one line. The send is therefore **not** claimed as byte-identical; it was behaviourally identical.

**Discrepancy resolved for the future (reproducible build).**
- The engine source is now plain ASCII with no escape sequences, enforced by a unit test.
- `tools/live-harness.mjs` embeds the expected hashes and refuses to run when they don't match, enforced by an e2e test with a tampered engine.
- A later **probe-only** live run (no send) of the review-fixed engine showed an exact match with no normalisation: `fnMatch: true`, `selMatch: true`, SHA-256 `b3a4e7c9…` / `feb3972f…`. See `docs/evidence/live-identity-check-2026-12-09.json`. The successful live submission was not repeated.

| Step | Result |
|---|---|
| Probe (no send) | `ok`: visible composer empty, no limit banner, signed in, 1 user turn |
| Single submit (guarded by a single-run flag set *before* running) | **`verified`**: inserted via `paste-event`, Send clicked once, user turns **1 → 2**, composer cleared, path unchanged, evidence within 144 ms |
| Visual verification (screenshot 5 s later) | The message appears **exactly once**, as the 2nd user message, in the intended conversation. `docs/evidence/live-chatgpt-before.png` / `live-chatgpt-after.png` (sidebar cropped out). |
| Wrong-conversation protection (live, no send) | `wrong-page`, not clicked |
| Draft protection (live, no send) | `draft-present`, not clicked, draft preserved; the test draft was then removed |
| Duplicate protection (live) | Second run refused by the single-run guard; user turns stayed at 2 |
| Response extraction | None. The reply is visible only in the screenshot and was never read programmatically. |
| Production conversations | Not opened or modified |

Raw record: `docs/evidence/live-run-2026-12-09.json`.

#### 4a. Verified: the installed extension (service worker + side panel), 2026-12-09 07:33 local

The user loaded the extension, enabled live submissions, confirmed and clicked Send in the DRVO panel. DRVO's activity log shows `07:33:34 submission.attempted` and `07:33:36 submission.verified [DRVO Test Agent]: Submission verified via paste-event (user turns 2→3, input cleared)`. An independent check (user-turn count and composer state only; the reply was not read) found 3 user turns, an empty composer, and the message `Respond with DRVO_CONTROL_TEST_OK only` shown once. Evidence: `docs/evidence/live-installed-2026-12-09.json`, `live-installed-panel-2026-12-09.png`, `live-installed-send-2026-12-09.png`.

#### (Superseded) previously pending: the same engine through the *installed extension*

| Item | Status |
|---|---|
| Missing capability | Interactive control of Chrome's own UI. Desktop control grants browsers **view-only** access by design, and Claude in Chrome refuses `chrome://` and `chrome-extension://` pages. |
| Can it be enabled in settings? | **No.** The browser tier cap and the internal-page block are fixed safety boundaries. The Windows shell isn't reachable: the device shell is a Linux sandbox. Other install routes were evaluated in ARCHITECTURE.md → *Adapters*. |
| Minimum unavoidable human action | **Once:** turn on Developer mode at `chrome://extensions` and *Load unpacked* this folder. **Per live send through the panel:** tick Confirm and click Send. That click is the human approval gate by design and must not be automated. |

### 5. Resource measurements (from the e2e run)
| Metric | Value |
|---|---|
| Extension size (manifest + src + icons) | ~101 KB (was ~64 KB; adds orchestrator, workspace UI, mock transport) |
| Runtime dependencies | 0 |
| Side-panel JS heap after GC | ~2.1 MB |
| Side-panel DOM nodes | ~1,340 (≈30 agents/tabs and a full log) |
| `chrome.storage.local` in use | ~40 KB after the full suite (log capped at 200; orchestration checkpoint included) |
| Orchestration simulation, 6 tasks over 3 mock agents | ≈22 s end to end, including 0.5 s armed delays and pause/stop checks |
| Background timers / polling | none (event-driven service worker; page scripts only during a send) |
| Extra processes | none (runs inside Chrome) |

### 6. Independent review (separate reviewer agent, read-only) and fixes
| # | Severity | Finding | Fix |
|---|---|---|---|
| 1 | High | Stop pressed during the re-check after the armed countdown could be acknowledged and then ignored | Abort checked again after re-binding. All persistence happens first; then the abort check and the `submitting` phase are set in one synchronous step immediately before injection |
| 2 | Medium | Startup recovery could race a new send and delete a crash marker | `submit` awaits the recovery promise; the skip on active agents was removed; the agent is re-read under the lock |
| 3 | Medium | A draft containing only an attachment was not detected | Preflight fails with `draft-present` when an enabled Send sits next to an empty composer (verified live: Send is not enabled on an empty composer) |
| 4 | Low | Text could be left behind when the path changed before the click | Own text cleared before returning `wrong-page` |
| 5 | Low | Live confirmation survived an agent or command change | Confirmation reset on command input, test-message insert and agent switch |
| 6 | Low | Limit detection read `[role=status]` live regions | `[role=status]` removed from banner sources |
| note | — | Harness bypasses the extension gates | Documented as an operator-only tool (ARCHITECTURE → Adapters) |
| note | — | Prototype keys in the message router | `Object.hasOwn` check |

### 7. Status by category
- **Implemented and verified (automated):**
  - Agent registry with project and environment fields, plus seeding.
  - Conversation binding: restore and protection against wrong or duplicate tabs.
  - Policy guard and the full command engine: lock, Stop, draft and non-text-draft protection, verification, unknown outcome.
  - Persistence and crash recovery.
  - Side panel and workspace window.
  - Fixed extension ID and launcher check.
  - Reproducible harness.
  - Orchestration engine.
- **Simulation / mock only:** the orchestration engine and Orchestration card (in-process simulated agents plus local mock tabs), and the mock-page response reading.
- **Live-tested on real ChatGPT:**
  - one verified single submission (engine via the harness adapter);
  - wrong-conversation, draft and duplicate protection (no sends);
  - DOM survey;
  - probe-only identity check of the current engine.
- **Blocked:**
  - The installed extension running in the user's Chrome: the side panel, the workspace window via the launcher, and the live send through the panel.
  - **Missing capability:** interactive control of Chrome's own UI and extension pages (desktop control is view-only for browsers; Claude in Chrome refuses `chrome://` and `chrome-extension://`). It can't be enabled in settings.
- **Not built (by decision):** the native-messaging desktop companion (design in ARCHITECTURE.md), and any live or unattended ChatGPT orchestration.
- **Remaining unavoidable human actions:**
  1. Once: Developer mode + **Load unpacked** at `chrome://extensions`.
  2. Per live send through DRVO: tick Confirm and click Send. This is the human approval gate by design.

### 8. Unresolved limitations
- The extension-installed path has not run live yet (§4). It uses the same engine module that passed live. The extension-only parts (service worker, binding, policy, panel) pass 22/22 e2e tests, including a run on a real `chatgpt.com` URL with traffic intercepted locally.
- The live run used the page's main world through Claude in Chrome. The extension injects into Chrome's isolated world; DOM events and DOM state are shared between worlds.
- ChatGPT's DOM changes often: on 2026-12-09, three markers from the original selectors no longer matched. The engine fails safely and never resends, and selectors live in one place.
- Very long conversations may virtualise turns. If the user-turn count doesn't rise, the result is reported as *unknown outcome* and is not resent.
- Limit detection relies on visible alert/status banners with known wording.
- The Side Panel sits next to the real tab. It is not an embedded tab in a standalone app.
- Developer-mode install only (no Web Store packaging).
- The e2e suite runs in the cloud workspace's Chromium on Linux. Live checks ran on the user's Windows Chrome.
- Whether automated input into the ChatGPT web UI is acceptable for the account is governed by OpenAI's terms. Live mode is off by default and limited to single, confirmed submissions, and the controller never reads replies.

## v0.4.7 candidate — saved conversation recovery
Added mock unit cases for coalescing, matching, discarded tabs, permission, ambiguity and redirects; extended disposable Chromium E2E closure test to reopen through Show conversation and verify no sends until explicit submission. CI and real operator activation are pending at time of change.

## v0.4.8 candidate — immediate update badge sync
Manual in-window status checks now synchronize the Agents header immediately and supersede older in-flight background checks. The isolated packaged update fixture asserts the header is updated before installation. No new runtime dependencies, backend version or database changes. This release is also the first real owner-receipt scheduled publisher acceptance candidate; enrollment alone is not proof of automatic publication.

## PR #34 — project isolation at supervised handoff
The packaged `tests/e2e/workspace-groups.mjs` now moves the exact worker conversation to a conflicting visible project after instruction preparation. It verifies that both engine submission and manual acknowledgement reject `supervisor-chat-project-mismatch`, the step remains awaiting the operator with zero attempts, and the local mock receives zero submissions. Returning to the original path permits the existing operator-mediated lifecycle to continue. On code commit `b724790485de741ec475e8cc13394858aff79b13`, Clean build run `48996389990` recorded successful unit tests, release build, packaged project-card E2E, and Windows-node job. At this observation the remaining extension update-center check was still running. This is isolated fixture evidence, not live ChatGPT integration or installed-version verification. The subsequent documentation-only commits require their own exact-head CI before merge.

## PR #34 — explicit next-chat recovery and staging candidate
The previous exact head `e0b00ffd165e3a80cd4dac73239b494a3e64d135` passed Clean build `48996546747`. The new packaged fixture covers a closed next chat, event-driven preparation on reconnect, explicit load fallback while the tab is loading, connected next-chat staging, zero local mock submissions, agent-switch clearing of tracked instructions, and protection of unrelated drafts on manual load. The new candidate is not yet verified; exact-head CI and the actual installed workflow are separate gates. No automatic live response transfer is claimed.

## Shared memory and evidence-aware supervision candidate
Clean build `48998487814` succeeded on exact shared-memory commit `7aa3838027303c52b5745212fcb79d55baa0055d`, including unit tests and packaged extension checks. The next candidate adds unit regressions for repeated rejected claims after checkpoint restoration, whitespace/reference-order normalization, and legitimate corrections with changed commit or test evidence. These tests are added, not yet verified at documentation time. Live output transfer remains operator-mediated; no installed release or independent verification of worker claims is asserted.

## Supervisor team overview candidate
Clean build `48998723084` succeeded on exact loop-guard commit `6025d5e38a9761ec09b5a42a384599c613f39e46`. Added packaged UI checks for same-project team totals, explicitly assigned workers, held-mission ordering, rejection of foreign-project snapshot data, restored snapshot, and accepted mission progress. The new tests are pending exact-head CI. The dashboard derives recorded orchestration state and does not measure live ChatGPT activity or prove independent evidence verification.

## Multi-worker coordination and Supervisor Inbox candidate
Exact-head Clean build `48999280773` passed on `b29a344bfb7c1bd074dbe8246de5df9307356b22`, including multi-worker resource and prerequisite tests. The next candidate adds scoped inbox unit tests and packaged UI checks for manual worker/decision routing, invalid identity, duplicate rejection and draft preservation. Exact-head CI is pending. No automatic ChatGPT response extraction, live submissions, or installed version verification occurred.

## v0.5.9 candidate
Added project cockpit model tests (exact project isolation, distinct conversations, existing assignments, board states). Full regression and packaged layout checks pending; no installed verification claimed.

Cockpit follow-up adds resumable existing-team setup, no silent role reassignment, a guarded existing assignment route, live inline feedback and packaged regression for setup/completion, board and inbox. The first candidate's two GitHub Actions attempts failed before recording runner steps; no test result was obtained. Follow-up checks pending.

Added visual project-scoped supervisor/worker grouping, actionable dashboard warnings, paused/group-review board classification and bounded presentation checks. Full browser regression remains pending due to Actions jobs failing before runner allocation.

Simplified task form: collapsed technical options, role-specific choices, stable selects, project-bound unsaved draft guard and direct reuse of supervised mission dialog from the team map. Packaged tests added for draft preservation, navigation and mission shortcut. Actual browser execution still pending.

Additional UI hardening: communication draft project isolation, form interaction blocked during pending writes, and suppression of irrelevant log-triggered workspace rebuilds. Extended packaged fixture for communication draft protection. Browser/Node full regression remains unverified.

## Windows operator QA — candidate 04cf85ca (2026-12-12)
User-provided terminal output: 205/205 root unit tests passed on Node 22.23.2; npm ci reported 0 vulnerabilities; release build produced 51 files, 578.1 KB unpacked, 182.1 KB zip. Packaged layout passed at all 7 widths and prior supervisor lifecycle cases passed. New cockpit discovery timed out at Set up team (workspace-groups.mjs:400). The fixture directly wrote the registry after closing two tabs; this can race serialized tab-close registry updates. Replaced that out-of-band fixture write with the existing addAgent route on local intercepted pages, dynamic IDs, zero-send checks, and detailed failure diagnostics. Root cause is a hypothesis until the rerun. Production code unchanged. Corrected packaged test, full regression, CI and release gates remain pending.

## Candidate CI follow-up
Exact fe7975b4 operator Windows QA passed 205 units, build, 7 layout widths and all 11 workspace scenarios. GitHub run 49014246779 Windows job passed; Linux passed units, central/update tests, release build and layout, but second cockpit setup test read the previous success feedback before the second operation completed. Fix: clear feedback at dialog open, track editing/saving/saved/error, disable setup while busy, and mark saved only after refreshed snapshot. Regression asserts fresh editing state and waits for fresh saved state. CI rerun required; no release approval.

## v0.6.0 candidate — onboarding
Five unit scenarios cover empty project, supervisor-first binding, isolation and manual startup text. Packaged workspace regression adds scratch project creation, real-shaped mock URL binding, worker linking, stale-tab refusal, focused navigation and zero sends. Advanced regression selects the Advanced view explicitly. CI and live operator verification pending.

## Workflow P0 and onboarding regression repair
Clean build 49029718070: Windows, unit, central/update, packaged build and layout passed; workspace-groups failed at line 43 after reload because the new default Projects page hides agent cards. All five existing advanced regression reloads now explicitly reopen Advanced. Added three targeted workflow-plan tests for validation, supervisor-first mock lifecycle with persisted no-replay checkpoint, and malformed-plan refusal. Latest candidate test results pending; no production change or live sends.

## Workflow P0 — persistence projection candidate
Added offline snapshot-coalescing unit coverage and a compiled backend projection regression for mission, report, decision provenance and omission of duplicate prompt/raw reply. Backend version 0.3.9, SQL schema unchanged at 6. No real SQL writes or production migration performed. Latest CI and actual SQL round-trip remain pending.

## Workflow P0 — outbox safety candidate
Added tests for durable failed head retention and recovery, bounded capacity protection, and malformed receipt rejection. Added sync fault visibility without rebuilding mission cards on outbox-only changes. New tests pending CI; no production SQL or live transport verified.

## Workflow setup candidate
Two pure unit regressions cover closed registered tabs, saved links, role/project isolation, invalid input, and explicit non-autonomous capability. New setup and compact group overview are not yet verified in the packaged browser. No live send or production change.

## Workflow next-action candidate
Added pure scoped action tests and extended packaged setup regression to closed saved tabs, supervisor-first plan creation and duplicate active-workflow refusal. Invalid-plan status regression now expects blocked. Direct review/send uses existing live guard; live verification and latest CI pending.

CI 49048944606: Windows, unit and layout checks passed, packaged group regression failed at line 462 looking for the old New task shortcut after its replacement with New workflow. Restored the shortcut only in Advanced workspace; latest regression remains pending.

CI 49049338777: Windows passed, 220 unit tests passed, 1 skipped and 1 static guard assertion failed because the new guard also includes plan units and a second identity/instruction recheck. Updated the assertion to require both stronger checks; the four engine.submit call-site limit is unchanged. Added group hold/restart/independent child hold and paused-plan recording unit coverage, and packaged scoped pause/resume regression. Results pending.

CI 49049612790: Windows passed; 223 unit tests passed, 1 skipped, 1 failed due to expecting an unsupervised claimed criterion to be accepted. Corrected the independent project assertion to require actual completed execution and unverified claim. No acceptance criteria were weakened. Added new workflow plan identity, malformed dependency and duplicate packet regression. New CI pending.

CI 49049921974: Windows and unit checks passed; seven viewport layouts and navigation passed. Packaged group regression did not execute because its new fixture declared worker twice in the same scope. Renamed the scratch worker binding and syntax-checked the entire test and edited runtime modules before pushing. Added child-specific resume regression. New packaged verification remains pending; no production or live send changes.

### 0.6.3 supervision packet candidate
Added regression coverage for field-specific length rejection, unchanged pending state, corrected new-turn ingestion without resending the mission, and truncated capture refusal. Full CI, signed release, and installed verification pending; tests are not claimed as passed.

### Expanded v0.6.3 candidate tests
Added long structured report/decision, evidence transfer and restore, mission-only command budget, and stored reply recovery regressions. Full CI and actual installed Chrome/SQL verification pending. Existing 4,000-character helper and ordinary command limit remain covered. No test success claimed before CI.

### Recovery and storage regression candidate
Added syntax-only repair and identity rejection checks, plus synthetic 50 large replies across five agents with offline/online receipts, pending-unit retention and UTF-8 batch size checks. Latest CI pending; this is not a real Chrome quota or SQL load test.

Added a global cache budget test, immutable-turn conflict regression, and local browser long-paste/attachment guard fixtures. Latest exact revision CI pending.

### v0.6.5 candidate
Added mock browser regression for incremental multiline paste and unit regressions for draft readiness wake, pre-click draft race and exhausted retry cap. CI pending; no live ChatGPT send performed.

### v0.6.6 candidate
Added mock browser coverage for an Arabic/English review larger than the reported 6,932-character failure, including escaped JSON, one-line paste, legacy preservation, corrupted content refusal and existing-draft protection. CI pending. The live cause is not yet independently verified; no production conversation was sent during development.

First full regression: 20 browser reliability checks passed, 264 unit tests passed (1 skipped), Auto Continue checks passed; the supervised mock mission failed because the fixture used line-bound regex extraction and returned MOCK_REPLY despite a verified send. Updated only the fixture to parse a balanced packet object and explicit criterion section boundaries, and assert every mission send is single-line. Full regression rerun required.

### v0.6.7 candidate
Live v0.6.6 log showed expected 6908 vs observed 6912 normalized chars and no click. New local browser tests exercise four added direction marks, severe truncation refusal, unchanged strict legacy path and existing-draft protection. No live send or CI result claimed yet.

### v0.6.20 — updater contention regression
Four focused local tests passed using Node 24 and the actual backend TypeScript module with a temporary updater child process: manual extension installation waits for discovery; failure releases the queue; concurrent checks share a single invocation; and the bounded queue rejects excess commands while earlier commands complete. The first two tests failed before the fix. Full Windows/repository CI and installed-runtime acceptance are required separately; no live Windows update was performed by these tests.

### v0.6.21 — false manual-turn regression
Live v0.6.20 reported two Supervisor manual-turn events followed by reply-already-captured without operator input. Three focused regression cases reproduced the relay failure modes before the fix (identity alias change, historical turn remount, stale readiness notification); two more cover readiness alias transport. Focused Node tests passed 48/48. Browser fixture assertions cover verified-send evidence and stable-key aliases; full browser/release CI and live Freebuff/ChatGPT validation remain pending. The exact live DOM transition has not been observed.

### v0.6.21 — signed Node recovery for restrictive PowerShell policy
- Root cause reproduced on Windows PowerShell 5.1: `start.ps1` and `watchdog.ps1` live under a low-integrity workspace folder (and downloaded files may carry Mark of the Web), so `RemoteSigned` rejects the unsigned child script with "not digitally signed". The recovery task used `powershell.exe -ExecutionPolicy RemoteSigned -File watchdog.ps1`, and `watchdog.ps1` invoked `start.ps1 -Recovery` as a child script.
- New Node recovery entry is shipped in the signed `windows-bridge` component and loaded through the existing `tools/updater-entry.mjs` Ed25519 verification path. The scheduled task now runs Node with `updater-entry.mjs recover-backend windows-backend`; no PowerShell script or execution-policy override is used. Existing owned PowerShell tasks are upgraded by `autostart.ps1 -Action install`.
- Regression tests: `node --test tests/updates/backend-recovery.test.mjs tests/updates/unified-release.test.mjs tests/updates/updater-recovery.test.mjs tests/updates/checkout-normalization.test.mjs` passed 23/23; `tests/updates/backend-recovery.test.ps1` passed with script syntax and delegation checks. A controlled temporary-server integration run returned `recovered`, wrote `backend-watchdog.json` with state `recovered`, and served `/health`. Full repository CI and signed release publication remain pending.

### v0.7.0 — Multi-task Agent Loops work order

- Added `src/lib/agent-tasks.js` (per-task relay instances, metadata, notes, activity log, pause/resume/stop, duplicate/archive, conflict checks, legacy migration) and task/relay recovery changes in `src/lib/relay.js`.
- Added 10 focused unit tests in `tests/unit/agent-tasks.test.mjs`: three simultaneous loops with different businesses/repositories and multiple workers, independent pause/resume/stop, adding a worker mid-run, notes/meta persistence after reload, duplicate/archive, conversation/project conflict refusal, failure isolation, restart recovery without resend, legacy single-loop migration, temporary DOM/URL recovery, and bounded retry exhaustion.
- Existing suites: `npm run test:unit` 320/320; `node --test tests/central/*.test.mjs tests/updates/*.test.mjs` 50/50; `npm run build:release` produced 0.7.0. Full browser/release CI and live verification must still pass before claiming installation.

### v0.7.5 — Supervisor JSON command hidden by Gemini code-block text

- Live Gemini Agent Loop log showed the Supervisor reply saved (844 chars) and all lanes idle with no worker send or blocked event. The rendered Gemini reply is a JSON code block whose captured text can include the code-block header and toolbar labels, so the reply did not start with `{` and the parser treated it as plain conversation (silent wait).
- `src/lib/relay.js` now extracts the first balanced JSON object or array when the full reply is not valid JSON, and logs `relay.supervisor-not-command` for a plain-text Supervisor wait. Added a unit regression in `tests/unit/relay.test.mjs` with Gemini-style decoration around a dispatch packet and a plain-text wait case.
- Local checks (v0.7.5): `npm run test:unit` 327/327, browser 20/20, conversation passed, Auto Continue 13/13, e2e 32/32 (includes Gemini), release check 7/7 (run with Windows bsdtar; Git Bash GNU tar breaks the zip extraction), `build:release` 0.7.5. Live retest on 0.7.5 still logged `reply has no DRVO command`.

### v0.7.6 — Gemini reply capture reads code blocks from their code element

- SQL captured reply (844 chars) showed `innerText` of the Gemini markdown panel interleaves code-block toolbar labels, per-line `Copy path` buttons and line breaks inside the JSON (`{\nCopy path\naction\n:\n"dispatch"...`) and drops the closing lines. The extracted JSON is therefore not valid for any parser.
- `src/adapters/page-agent.js`: `GEMINI_SELECTORS` adds `replyWalk` and `replyCode`; Gemini reply capture now walks the reply DOM, reads `code-block` content from `pre code[data-test-id="code-content"]` (skipping buttons, icons and code-block decoration), and renders other blocks as plain paragraphs. ChatGPT, Freebuff and mock capture still use `innerText`; `relay.js` parsing is unchanged.
- `tests/mock/gemini.js` renders JSON replies in a Gemini-like `code-block` with toolbar and per-line `Copy path` buttons, so the Gemini Agent Loop e2e case exercises the new path.
- Local checks (v0.7.6): `npm run test:unit` 327/327, browser 20/20, conversation passed, Auto Continue 13/13, e2e 32/32 (includes Gemini with the code-block mock), release check 7/7, `build:release` 0.7.6. Live Gemini retest is pending after the update is installed.
