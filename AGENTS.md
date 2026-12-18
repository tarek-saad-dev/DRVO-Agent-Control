# AGENTS.md — Engineering rules for DRVO Agent Control

These rules apply to every human or AI agent (Cursor, Claude, Codex, …) working in this repository.

## Target architecture (Centralized Hybrid)
- **GitHub** (`DRVO-Agent-Control`, private) is the only source of development: extension, workspace UI, backend source, migrations, tests, scripts, docs, shared modules, configuration templates.
- **VPS (future, not this phase):** Frontend + main backend + business logic + management. Do not move the running backend to a VPS until that phase is approved.
- **Windows PC:** SQL Server, Chrome extension, local Node process, execution, local storage. Do not delete installed agents, settings, or the loaded extension.
- Code may be cloned and developed from any machine. Runtime that needs SQL Server / Chrome / local tokens stays on Windows until later phases.
- Reuse the existing signed **Update Center** and its verified install/rollback mechanisms; do not invent a parallel updater.
- Never commit SQL databases, tokens, API keys, private keys, sessions, conversations, personal data, `node_modules`, caches, evidence screenshots, or redundant `release/` artifacts. Secrets stay on the machine (`%LOCALAPPDATA%\DRVO\`), never in Git even if the repository is private.
- Paths must be portable: no hardcoded personal home directories. Config templates live in-repo; real `backend.json` and `api-tokens.json` do not.

## Scope
- Current product line: Chrome MV3 extension + local Node backend + SQL Server Express (operator machine). Hybrid Phase 01 is GitHub centralization only.
- Out of scope until approved: moving backend to VPS, production database hosting, paid API execution, an API-only replacement of ChatGPT conversations, 3D graphics, Electron or extra browser processes.
- Existing ChatGPT conversations ARE the agents. The optional official API adapter must never become a mandatory dependency and must never replace existing conversations.
- Reuse the existing engine: there is ONE orchestration engine (`src/orchestrator/orchestrator.js`) for every adapter. Do not create parallel task models.

## Platform compliance (non-negotiable)
- Work only with the user's real, signed-in Chrome profile. Never copy cookies, session tokens, saved passwords or browser credential databases. Never create a new profile unless the user asks.
- ChatGPT output: the page script reads UI state only (composer empty/enabled, send button available, the *count* of user-message elements, the URL path, short status/alert banners). ONE bounded exception, authorized by the operator (Auto Relay): after a verified completed cycle (READY following response-in-progress), the `capture` mode may read the LAST assistant reply's full text (generous safety bound only) plus its opaque turn identity for dedupe, stored locally and used for agent-to-agent relay. It must never stream, bulk-read, or scrape the transcript, and never read replies while generation is in progress. Identical reply text in a NEW turn is a different reply; dedupe is by turn identity, not content.
- Never reverse engineer or call private ChatGPT APIs. Never bypass usage limits, CAPTCHA, authentication, account or model restrictions. No anti-detection techniques.
- Never use iframe workarounds, disable browser security or bypass Content Security Policy.
- Live ChatGPT submissions require the live toggle and 30-second interval. The per-send confirmation may be satisfied by (a) the operator's explicit tick, (b) the global "auto-confirm live sends" setting the operator enabled, (c) an Auto Continue run started explicitly, or (d) an Auto Relay send between configured agents. All other guards still apply: draft protection, binding checks, needs-review blocks, one in-flight command, unknown outcomes never retried. An explicit Start authorizes only that agent's bounded Auto Continue run. Never retry an unknown outcome.
- Develop and test orchestration logic against the local mock page (`tests/mock/`), not live conversations.

## Safety behaviour of the command engine
- Never send to "the active tab". Always resolve the agent's binding by exact conversation id (`policy.sameConversation`); a moved path (ChatGPT Project) is followed, a different conversation is never accepted.
- One in-flight command per agent and per conversation. Reject duplicates.
- Never overwrite an existing draft.
- Never resend automatically. A submission that cannot be verified is "unknown outcome" and blocks the agent until the operator acknowledges.
- Clicking a button is not proof of submission. Verification requires the composer to clear **and** the user-turn count to increase on the expected path.
- Stop must cancel any command that has not yet been clicked.

## Resource standards (DRVO TECH)
- Prefer native browser capabilities; plain ES modules, no build step, zero runtime dependencies.
- Avoid oversized frameworks, extra Electron/Chromium processes and redundant background services.
- Event-driven only: no polling timers in the service worker or panel. Page scripts are one-shot and use bounded `MutationObserver` waits.
- Keep local storage minimal. The side-panel activity log is capped at 200 entries; the execution history uses retention policies; finished steps keep a fingerprint of their instruction, not the full text.
- Remove temporary test artifacts after verification. Test evidence lives only in `docs/evidence/` and is overwritten on each run.
- Never delete user files, Chrome profiles, browser data or unrelated project files. No persistent backups without a defined purpose and retention policy.

## Adapter capabilities
- Every adapter declares every capability in `src/adapters/capabilities.js`. Code and UI must decide availability **only** via `supports()` and `capabilityCell()`; never show or use an undeclared or unsupported capability.
- New integrations go behind an adapter with honest declarations. The Official API adapter stays "not implemented" until a documented API transport exists.

## Release
- Test-only targets and permissions must be gated by `CHANNEL` (`src/build-info.js`); the release build sets `'release'` and strips them. `tests/unit/live-isolation.test.mjs` must stay green.
- `npm run build:release` writes development builds under `build/` only (runtime-only; the build verifies imports and manifest references and rejects dev artefacts). `release/` is the production store, written only by verified signed packages (updater staging); local builds never write there. Never add launcher flags that alter profiles, security or debugging.

## Orchestration (Phase 02)
- `LIVE_ORCHESTRATION_ENABLED` stays `false`. The engine dispatches automatically ONLY to agents whose adapter declares `autonomousExecution` (local mocks) and only through transports declaring `simulated: true`. The service worker has no route for `chrome-chatgpt`; `#runTask` refuses non-autonomous adapters as a second guard.
- ChatGPT agents are operator-mediated: the engine PREPARES each step (`awaiting-operator`, at most one outstanding step per agent), the operator sends it through the Phase 01 engine with per-send confirmation (`send` with `unitId`: association, single-send and pause checks happen before `engine.submit`), and the operator RECORDS results and review verdicts (`operatorResult`). Task steps stay operator-mediated; chat-to-chat AUTO RELAY (`src/lib/relay.js`) is a separate bounded feature that forwards the last captured reply between explicitly configured agents (hop-limited, turn-deduped, yields to Auto Continue runs and active missions) and never touches task state, criteria or verdicts.
- Progress counts VERIFIED acceptance criteria only (supervisor review or operator verification, evidence mandatory). Never count messages, turns, time or executor claims. Rework returns only the affected criteria; never delete evidence (supersede it).
- Project isolation: assignments, dependencies, messages and contracts never cross projects (the engine throws `cross-project-*`).
- Agent identity is independent of the conversation: replace conversations with `replaceConversation` (registry + engine), which keeps id, project, tasks and history and queues the handover first.
- Checkpoint before every dispatch. After a restart, interrupted MOCK dispatches become needs-review and are never re-dispatched; live steps awaiting the operator stay as they are.
- History: audit records (sends, approvals, verifications, decisions, contracts, replacements) are never auto-removed while their task is active or before they were exported. Diagnostics are bounded (count, age, dedup). No polling timers.
- Demo data uses the `demo-` id prefix and a `[MOCK]` name tag and must stay deletable via `purge('demo-')`.

## Storage and rollback
- v0.1.0 must keep working on a profile used by v0.2: never change the meaning of v0.1.0 keys (`agents`, `settings`, `log`, `inflight`, `seedApplied`, `profileInstanceId`, `orchestratorCheckpoint`). Add fields or new keys (`orchestrator.v2`, `history.v2`, `historyRetention`) instead. The v0.1 checkpoint key is read for migration only.
- `npm run build:release` never deletes earlier `build/` versions; `release/` keeps verified signed versions as rollback copies, and `test:release` verifies upgrade, rollback and re-upgrade.

## Live verification
- Live runs only on conversations whose agent environment is *Test*, and only with the user's explicit authorization for that single message.
- Use `tools/live-harness.mjs` (generated from the real engine; never hand-copy the engine). Keep `src/adapters/page-agent.js` plain ASCII with no `\u` escapes, so the harness stays reproducible (a unit test enforces this). The harness bypasses the extension's gates, so it is an operator-only tool. Verify hashes in the page, probe first, submit once, verify visually. Never retry an unverified run.
- Store evidence in `docs/evidence/`, cropping out unrelated personal data such as sidebar chat titles. `docs/evidence/e2e/` belongs to the test runner.

## Workflow
- Run `npm test` (unit + e2e) before claiming a change works. Do not claim installation, integration or test success without evidence.
- Keep modules separated by responsibility (see ARCHITECTURE.md). Update ARCHITECTURE.md and TEST_REPORT.md when behaviour changes.
- If ChatGPT's DOM changes, update selectors only in `src/adapters/page-agent.js` (`SELECTORS`), mirror the change in `tests/mock/` (the mock must match the live markup), and re-run the live single-message test.
- Never act on hidden elements: ChatGPT keeps inactive composers in the DOM. Never click a button outside the composer container.
- Do not depend on keyboard focus in page scripts (the operator's focus is in the side panel): insert via the editor's paste pipeline, clear via its keymap.
- When probing the live page during development, use only read-only checks or the dedicated test conversation, and remove any text you insert.

## Centralization handoff

- Start with MASTER_IMPLEMENTATION_STATUS.md and MASTER_IMPLEMENTATION_PLAN.md. Complete P0 first. Verify actual source, deployed versions and build evidence independently.
- Use the private GitHub repository for all distributable source. Install locked dependencies with npm ci at the root and in backend/. Run the clean-build workflow before handing off. Keep production SQL, conversations, files and credentials on the Windows node.
- Reuse the existing staged deployment and rollback tools. Verify Chrome's loaded path and same-ID storage preservation before migrating it. Signed update delivery is pending.
- Do not edit src/lib/auto-continue-policy.js, src/lib/auto-continue.js, the owner approval lock or its verifier without explicit user approval for those exact changes. Do not use the publisher key to renew the signed lock without that approval. Test automatic runs only with local mocks.

## Fast release path (ongoing)
- Use one small PR per coherent change; bump manifest/root package and lock versions together for every distributable release, and bump the backend package/lock for backend changes. Never overwrite an existing tag.
- Keep GitHub the source of truth and reuse Clean build and unified runtime artifact workflows. Batch related work to avoid unnecessary full builds. Verify exact commit, signatures and all assets before publishing. Keep the signing host independent; never auto-pull executable signer code or upload the private key to an unprotected repository.
- Agents is the primary update UI. Visible clients may check once per minute using the shared short cache; explicit refresh is coalesced and rate bounded. No extra background service, database migration or new runtime dependency for discovery. Retain current/verified rollback and clean temporary artifacts.
- End-to-end sign/publish/receive/reload evidence is required before claiming an update is installed. Unattended signing is gated by effective branch protection and trusted signer enrollment; do not report it as active until verified.

## Owner-receipt release path (operator selected)
Main is protected. Keep the existing independently authenticated owner-receipt signer; do not enable the legacy --auto signer or replace its pinned code. After a release PR is merged and exact main Clean build and unified artifacts succeed, publish a separate owner-authenticated PR comment containing the exact approval receipt defined by tools/owner-release-publisher.mjs. Never approve a failed run, unexpected changes, an unreviewed candidate or a different SHA. The local pinned signer validates GitHub owner identity, PR merge, artifact IDs/digests and checks; the GitHub workflow cannot approve itself. No manual SHA entry per release once enrolled. The enabled independent Release Supervisor is responsible for reviewing and submitting the exact owner receipt on the owner's behalf through the authenticated GitHub account. If identity or evidence cannot be verified, stop and report the actual blocker. Manual recovery is exceptional, never a routine release step. Do not claim enrollment or actual publication without evidence.

## Release PR handoff
- For an explicitly requested, reviewed release PR, enable GitHub native Auto Merge using the merge-commit method after verifying scope and expected head. Do not auto-enable it for unrelated or draft PRs. Required checks and up-to-date branch protection remain enforced; do not bypass them. If the head changes, review again before merge.
- Use the read-only Release readiness workflow summary after both successful main push runs to obtain the exact owner receipt. This is not approval; only the independently authenticated owner comment authorizes the pinned signer. Never auto-approve from a workflow or replace the pinned signer.
- **Zero-touch routine release:** the implementation agent owns its requested PR, verifies scope and checks, enables native Auto Merge, then hands publication to the existing independent Release Supervisor. The Windows task `DRVO Owner Release Publisher` is already designed to check every two minutes while the signed-in host is online. Never ask the owner to paste a receipt, run `Start-ScheduledTask`, enter a SHA, sign, or manually publish a normal release. Do not report a pending scheduled check as a failure or demand immediate execution. Report only actual blockers with evidence, or verified completion; keep manual recovery available for genuine faults. Do not access private keys or relax release verification. The current Update Center can be used for initial migration and exceptional recovery; do not claim subsequent automatic installation until it has been verified.
