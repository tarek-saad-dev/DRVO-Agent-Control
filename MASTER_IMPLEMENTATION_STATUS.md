# DRVO implementation status

## v0.6.3 — syntax recovery and receipt-backed cache candidate
Conservative trailing-comma correction, durable enqueue gate, receipt-backed cache cleanup, byte-aware sync batches and granular optional context packing. No new submission authority or schema changes. Live segmentation, real quota/load and signed installation remain pending.

## v0.6.3 — expanded mission packet candidate
100,000-character packet envelope, 120,000-character exact prepared mission envelope, complete current-round structured report/decision and stored-reply revalidation. Ordinary commands and Auto Continue unchanged. Malformed reply repair, context segmentation, resource stress and live validation remain open; CI pending.

## v0.6.3 — supervision packet diagnostic candidate
Align packet instructions with existing field limits; identify length rejection precisely; reject truncated captures and retain the existing corrected-turn ingestion path. No new automatic submission authority, database changes, or dependencies. Automatic format correction and recovery of an already-rejected turn remain open. CI and signed release pending.

## v0.6.0 — workflow setup candidate
Single saved supervisor/worker pair prepares an existing planning group from one form, with a compact evidence-based overview. Existing Chrome adapter remains operator-mediated; no automatic communication, new URL registration, global resume or live submission in this change. Unit and packaged UI verification pending.

## v0.6.0 P0 — sync safety
Retain already queued durable records after failure/capacity, reject invalid receipts and show a persistent fault on refused new records. One bounded FIFO, schema unchanged. Remaining: transactional transport result ingestion, recoverable capacity/write failures and supported automatic real chat communication. CI pending.

## v0.6.0 P0 — persistence projection
Backend candidate 0.3.9 (schema 6 unchanged). Existing task JSON read model now includes mission and per-round worker/supervisor structured results and provenance. Fixed loss of dirty snapshot categories in the existing outbox scheduler. No automatic live result ingestion or change in the execution authority. SQL outbox durability and supported transport remain open; latest CI and actual SQL round-trip pending.

## v0.6.0 P0 — supervisor-first workflow
PR #36 remains draft. Reuse the existing plan/work/review engine and schema. Add whole-plan validation and a simulated supervisor-first lifecycle regression; repair focused workspace reload regression. Supported live transport is unresolved: custom MCP tools do not by themselves trigger turns in existing chats, and API conversations are separate and require explicit paid-execution approval. Do not enable automatic reply extraction, unattended supervised sends or change Auto Continue. No SQL migration, production deployment or live communication proof in this step.

## v0.5.9 project cockpit candidate

v0.5.8 published and local backend activation verified on the operator node. Project-first dashboard, exact-path team discovery, explicit setup, board and inbox shortcuts added to extension Workspace. Existing task model, safety controls, Auto Continue, SQL schema and backend runtime unchanged. Candidate CI and installed verification pending.

## v0.5.8 project chat supervision release candidate — PR #34

Existing ChatGPT conversations are registered as worker/supervisor pairs. The candidate includes scoped report routing, explicit next-chat handoff, derived project memory, supervisor loop detection and team overview, prerequisites and shared resource locks. No extra runtime dependencies, database schema changes or backend runtime version change. Automatic live reply extraction and unattended supervised sends remain unsupported. Candidate verification, merge, exact-main builds, owner-authorized signed release and installed verification are separate gates.

## Exact-commit Actions evidence and freshness checkpoint

v0.5.3 tag verified at 35be8aef8d099e7886875ebea927a494d531ec43. PR #30 v0.5.4/backend 0.3.8 includes explicit exact-commit public GitHub evidence and bounded Actions run observations, not aggregate CI or deployment verification. Baseline CI passed; static guard assertion updated after later signature change. Final CI pending. Private repository access and automatic ChatGPT response transfer remain unresolved.

## Independent GitHub commit evidence candidate

v0.5.3 merged at 35be8aef8d099e7886875ebea927a494d531ec43; exact main Clean build and unified artifacts 48920717534 succeeded; owner receipt 7642687849 recorded, publication/installation pending. v0.5.4/backend 0.3.8 candidate reuses public read-only backend GitHub integration to verify exact commit existence. Private repositories require a separately authorized access mechanism; commit existence is not CI, deployment or acceptance proof. Automatic response transfer remains unsupported. No paid API or new runtime infrastructure.

## Supervisor evidence and import candidate

v0.5.2 merged at 8bcf46f5d56402994ac2baa46d5134b6a07ff819. Main Clean build passed; release artifact run 48919638052 must complete before receipt approval. Evidence gate candidate rejects unresolved worker-reported test failures, preserves provenance and improves explicit paste import. Prior evidence tests passed. Latest candidate tests pending. Independent source verification and automatic transfer between existing ChatGPT conversations remain unsupported; paid API execution or a replacement architecture is outside the approved scope.

## Shared supervisor review queue candidate

v0.5.1 main builds and artifacts succeeded; owner receipt 7642306917 recorded for c67e6d300b8157fed67a86047b73e318001363a9, publication not yet verified. PR #27 session recovery passed CI. Stacked review-queue candidate derives current/waiting/held reviews and exposes them in Agents, with one-pass preparation indexing and three-worker isolation tests. Automatic live reply transfer and independent evidence validation remain unresolved.

## Supervisor session recovery candidate

v0.5.1 merged at c67e6d300b8157fed67a86047b73e318001363a9 after Clean build 48918419080 success. Main build and publication are separate gates. Session recovery candidate adds mission-scoped pause/resume, pending result and recovery context, and replacement safeguards. No new dependencies, schema or services; live response exchange remains operator-mediated. Next: verify candidate and expand multi-worker scheduling and evidence validation.

## v0.5.1 supervisor control candidate — PR #26

v0.5.0 tag verified at df63dfeaa71b13ac3b14b7fb8690393143a688a8; installed version not verified. PR #26 adds eight management actions and lifecycle guards (prior Clean build passed), plus primary Agents mission controls and mutual exclusion with standalone Auto Continue. Runtime candidate 0.5.1. Latest combined checks, merge, signed build and installed verification pending. Next: complete supervised session lifecycle, recovery and multi-agent scheduling. Automatic response transfer is still unresolved; no private APIs or automatic response extraction.

## v0.5.0 consolidated supervisor mission and communication candidate

- PR #25 passed Clean build (48917001830) and merged into the mission branch at 5adbd3e98c2f2b42f9f95a743349963bb9f68f86. PR #24 combines owner mission contracts, revisions and structured operator-pasted result/decision packets, with per-round supervisor review, including partial results.
- v0.4.9 tag resolves to its approved main commit 6e3697535bc3a428d53859d170e03b30a759cf71; installation is not independently verified.
- Runtime version 0.5.0. Existing live transport boundaries, SQL schema and runtime dependencies unchanged. Final combined CI, main build, signed publication and installed verification remain separate gates.
- Next: explicit supervisor decisions, evidence and completion gates, loop handling, and a supported live response-transfer path. Operator-pasted packets alone do not provide continuous automatic live supervision.

## Supervisor mission scope candidate (PR #24)

- Added owner mission objective, scope, exclusions, instructions and authority to existing tasks and checkpoints; explicit pre-preparation revisions for standalone tasks retain previous versions. Group/started-task revisions and continuous supervision remain pending. No schema change or live transport change.
- v0.4.9 merged at 6e3697535bc3a428d53859d170e03b30a759cf71; main Clean build and unified artifact run 48915695728 succeeded. Owner approval receipt 7641804819 recorded; publication and installed version not independently verified.
- Next: verify PR #24 checks, then prepare result/decision exchange and scope review with operator-mediated inputs. Do not merge a new runtime version before checking pending v0.4.9 publication.

## v0.4.9 Supervised Execution foundation candidate

- Existing orchestrator, review/rework workflow and checkpoint store reused. Added persistent worker default supervisor, same-project/role/distinct-conversation validation, link protection on role/project changes, and explicit override at task creation.
- Primary Agents cards and Workspace team cards expose the default assignment; existing tasks retain their original supervisor. No schema change, extra runtime service, dependencies or changes to live Auto Continue policy.
- Regression tests cover persistence, invalid links, retired supervisors and the simulated review workflow. CI, merge, signed release and local verification must be confirmed separately.
- Next: add versioned mission objective/scope/constraints/acceptance contract, then operator-provided result and decision packages using the same engine. Continuous live response exchange remains unresolved: do not read ChatGPT response DOM or private APIs. Bounded supervision loop remains pending. The isolated browser suite exercises the primary Agents link and the existing operator-mediated review workflow.

## v0.4.0 consolidated release candidate

- The unpublished v0.3.9 candidate is superseded by this consolidated candidate after merge and successful cloud artifact build. Do not publish the old candidate with the old operator script once main advances.
- Includes hosted development/update centers plus PR #5: agent directory, scalable virtual office, project manager, independent supervisor, project-scoped memory, retry reliability, transactional queue/result/review/cancellation workflows and verified VPS deployment entrypoint.
- Both Clean build runs for PR #5 commit 9cb758d55bc330632f1d09d5cb9f4e44856117ce passed before the version-only preparation. The new candidate requires its own successful checks and artifact provenance. Extension/release version 0.4.0, Windows Backend 0.3.4; SQL schema remains 6.
- Existing v0.3.8 signed release and installed components are unchanged. Offline signing, publication, host activation, actual Chrome/SQL verification and VPS configuration remain pending. No automatic installation or new remote write permissions are enabled.
- Build-only artifacts expire after 14 days. Use one consolidated signing/publication cycle rather than deploying the unpublished intermediate candidate first.

## v0.3.9 release candidate

- Packages the three merged hosted Workspace changes (PRs #1–#3) with live read-only GitHub metadata, negotiated component status and direct local workflow links. The signed release v0.3.8 remains the production baseline until approval and activation.
- The unsigned runtime build is triggered by a version manifest change on main or manual dispatch; artifact retention is 14 days. Central and updater regression tests are included in the cloud checks. No signing, publication or production activation is automatic.
- Host activation and the offline publisher signature remain operator-controlled. For live GitHub metadata configure a repository-scoped read-only token on the VPS (Contents and Actions read). No new permissions or remote writes are required on Windows.

## Hosted Workspace — development-first handoff

- Hosted DRVO shell and navigation, GitHub Development/Updates views, authenticated read-only GitHub metadata with cache, and negotiated Windows component inventory have been implemented. PRs #1 and #2 passed cloud clean-build and were merged. No new production release has been signed or deployed for these changes.
- This change adds workflow-specific links to the existing local Workspace, shared navigation terminology, and local status/navigation fixes. It does not enable remote writes, modify SQL, or introduce a second management implementation. Live GitHub metadata requires a repository-scoped read-only token on the VPS. The existing signed release workflow remains the activation path.

## Current handoff — unified updates

- Unified v0.3.8 published from GitHub Actions run 48709316506 and commit dd1d25a205f49f2e08f2edcabb2a72319d5c32db. Windows Backend, Bridge and Workspace activated; operator confirmed Chrome v0.3.8 at the stable path. Schema 6, preserved baseline counts and config hashes, fresh pairing, Workspace rollback and reactivation verified. Extension rollback v0.3.6 retained. Auto discovery enabled; auto install defaults off. VPS activation awaits the operator.
- Remote development and Windows-independent artifact production now take precedence over remote management. The build-only GitHub Actions workflow emits Windows Backend, Bridge, Workspace, VPS and extension signing inputs. Publication still uses the established publisher key offline. No production artifacts were published in this change.
- The unified updater verifies the pinned Ed25519 trust anchor, private repository and tag, approved source commit, component hashes, runtime and compatible SQL schema. Windows Update Center shows availability and submits per-component or all-Windows update requests. Windows can opt in to Bridge and Workspace activation. Backend activation uses the managed launcher and checks the exact schema without running migrations. Chrome retains the current ID and stable folder and waits for Reload. VPS uses the existing approved-commit updater.
- Host activation is pending. Run the build-only workflow on reviewed source, download both artifacts, and run `node tools/update-build.mjs sign v<version> <unsigned-extension-root> <combined-artifact-directory> <private-key-file>` on the trusted signer. Approve and publish the catalog plus the five runtime assets. Then bootstrap the new Windows launcher and bridge once, verify Windows and VPS activation on their hosts, and confirm rollback and preservation before enabling unattended updates. Existing production code and local edit sets are untouched.

## VPS Workspace deployment preparation

- The central service now serves an authenticated, responsive Arabic Workspace at the domain root and a scoped device API. Windows connects outbound over HTTPS. Local SQL readiness and optional aggregate counts can be displayed remotely. No names, records, conversation content, SQL credentials, or local UI token leave Windows. The central state expires when the node goes offline.
- Local Workspace keeps the existing project, execution and approval flows, links to the VPS dashboard, and has a local-only action to receive and verify an approved signed extension release. Receiving does not deploy or reload Chrome. The local backend builds, the hosted Workspace/heartbeat integration passes, and the receive handler verified the existing private v0.3.6 asset without rebuilding or installing it.
- Still required for deployment: authorized VPS access, DNS for agents.drvotech.com, and TLS on that vhost. Provision distinct device and viewer credentials on the VPS and configure the Windows heartbeat afterwards. The hosted page currently offers monitoring and a link to local management. Full remote management within one Workspace is not yet implemented.

## Cloud signing protection audit

- Cloud signing remains pending. GitHub reports main as unprotected, and both the branch-protection and effective-rules APIs return HTTP 403 for this private repository under its current plan. The existing drvo-release environment has no approval rules or deployment branch policy, and its secret list is empty.
- The active workflow on main matches the checked-in file. Its dispatch-only main check and scoped publishing job do not protect the workflow or signer from a direct main change. GitHub Actions is enabled with all actions allowed and a read-only default token. Leave DRVO_ED25519_PRIVATE_KEY local until effective protections require reviewed workflow and signer changes, limit deployments to protected main, and require release approval before secrets are released.
- Cloud development can continue. Use the existing local signer for approved releases until the protection gap is resolved. This audit did not rebuild, dispatch, or republish v0.3.6.

## P0 live evidence and P1 foundation

- The operator verified stable Chrome v0.3.6, visible agents, bindings and settings preserved, Auto Prepare active, and live sends off. The authenticated local /setup read reported extension and pairing OK with an authenticated extension request less than one minute old. Backend v0.3.3 and SQL schema 6 remain healthy. The stable deployment, fixed ID and v0.3.5 rollback were previously verified. Scope of preservation evidence is the visible Workspace inventory. An installed-extension draft/approval observation on the dedicated Test conversation and any live update-health banner remain pending manual Chrome access. No messages were sent and no unresolved Opal operation was retried. v0.3.6 was not rebuilt or republished.
- Cloud release workflow is dispatch-only from current main, rejects existing version tags, gates the signing job behind the drvo-release environment, and reuses the existing build and updater envelope. The signing step pins the existing Ed25519 public fingerprint and verified an isolated copy of the already-built package. The absent-secret case fails closed. No production signing material was uploaded. Next: configure the protected GitHub environment and provision its encrypted secret through the approved secret-management path. Validate with the next approved version, keeping v0.3.6 unchanged.
- The central service now starts without SQL or Chrome and serves a versioned authenticated device status API. The Windows bridge reads the existing localhost backend health and sends allowlisted version/schema/availability over outbound HTTPS. Local integration checked scoped credentials, private-field rejection, and offline expiry; the Nginx and systemd templates are preparation only. VPS rollout, management/task contracts, unified Workspace redesign and full remote integration remain pending.

## Published local update — v0.3.6

- Private GitHub Release `v0.3.6` is published. The tag points to `e61859f063c865cd97803ed5f278f2b8196bfa9e`. Its only asset is `drvo-extension.signed.json` (SHA-256 `ec8b01029dbf16d1522965eb77a2ce2947f944765618a4878b478d30945e328d`). All 40 runtime files were verified against the approved source and release transforms before publication.
- The Windows updater authenticated via existing GitHub CLI access and verified the Ed25519 signature, repository, tag, fixed extension ID, release channel and hashes. A separate tools-only Windows receiver staged the same 40 hashes from GitHub without source, a build, or an installation. The persistent publisher key is stored outside Git in a Windows directory restricted to the current user. Trusted SPKI SHA-256 fingerprint: `2e359e56c3b401e31c8f9246b2f5bc04648eeb8cccb4579475edb71cb4f83f77`.
- The operator confirmed Chrome is running v0.3.5 with ID `eonbilgoipcmbfneflamndjcbifckpmc`. The v0.3.5 rollback package has verified hashes and the same manifest key and permissions as v0.3.6. The existing `installed/` on disk last recorded v0.2.1; it is not evidence of the active path. Chrome policy requires the operator to report the loaded path from the Extensions card. Active files and production data have not been modified.
- Local backend health returned 0.3.3, schema 6. The backend answered the expected extension-origin preflight with 204 and allows the pairing token header. End-to-end authenticated connectivity, draft diagnostics and data/pairing preservation still require the same-ID Chrome migration and post-activation checks.
- Stable activation reported by the operator: Chrome now loads v0.3.6 from installed/. The local verifier confirmed all 40 files, fixed extension ID eonbilgoipcmbfneflamndjcbifckpmc and rollback target v0.3.5. Backend health is OK at 0.3.3/schema 6. The protected Chrome Workspace is unavailable for automated observation. Local P0 stays open pending a comparison with the pre-upgrade agents, settings and bindings, confirmation of pairing and running update health, and Test conversation draft and approval checks in the active extension. Future updates at this path use Reload.

## Final local P0 handoff — v0.3.6 candidate

- ChatGPT Auto Continue stages the initial and subsequent prompts. The worker supplies no confirmation to automated submits, and live policy requires explicit boolean confirmation. Live rollover returns before browser inspection, navigation or sending. The operator opens and rebinds any replacement conversation. Mock automation remains available. Unit checks 133/133 and isolated Auto Continue browser scenarios 10/10 passed, including an intercepted ChatGPT Project where one explicitly confirmed send succeeded and the next prompt stayed staged.
- Real Chrome test conversation: the v0.3.5 composer selection reported cleaned lengths 0 → 13 → 0 for empty, disposable draft and restored empty. No message was sent. The signed-in Chrome inventory confirmed the DRVO extension ID `eonbilgoipcmbfneflamndjcbifckpmc`. Chrome policy blocked inspecting the protected Workspace page. Version, loaded filesystem path, installed diagnostic log and live pairing remain unverified.
- Stable updater: self-reload left the old extension document without a usable runtime before a new running version could be verified. The candidate uses the operator's supported Chrome Reload action. It checks the staged manifest and hashes first and verifies the loaded version and hashes after reload. In isolated Chrome the explicit same-ID folder-load path passed all six deployment scenarios, including partial-deployment refusal, upgrade and rollback with existing Chrome storage. The active installation was not changed.
- Private delivery stages only an explicitly selected GitHub tag. Ed25519 verification binds the files to this repository, tag and extension identity. The isolated delivery test accepted a correctly signed asset and rejected a tampered payload. Production delivery still needs the trusted publisher key and a signed, approved private release. The local GitHub CLI currently has no authenticated session.
- Local backend `/health` returned OK, version 0.3.3, schema 6. The 0.3.6 extension keeps the existing local API contract. Authenticated compatibility and data/pairing preservation must be checked on the signed-in profile after the stable-path migration.
- Next: record the installed version and loaded path from the DRVO card in Chrome Extensions. Provision the verification key and authenticated private-release access, then receive the approved asset on Windows. Verify baseline agents, bindings, settings and pairing before same-ID migration, and compare them after activation. Keep the previous folder and release for rollback.

## Centralization handoff — 2026-12-11

- **Repository.** Existing private GitHub repository `tarek-saad-dev/DRVO-Agent-Control`, default branch `main`. GitHub connector confirmed private visibility. Do not publish a public mirror. Preserve reachable Git history.
- **Current architecture.** Chrome MV3 extension and Windows launcher plus a local Node/TypeScript backend that serves the web Workspace and uses SQL Server. Source extension is 0.3.5. The local backend answered `/health` as 0.3.3, schema 6. The version in the signed-in Chrome profile is unconfirmed. The separate `installed/` staging directory reports verified 0.2.1, with 0.1.0 as rollback. Its manifest does not establish which path Chrome uses.
- **Target.** Private GitHub is the development origin. The proposed VPS hosts Workspace and central management. Windows retains Chrome, SQL, local files, execution and approval. VPS deployment and device connectivity are pending. Use the master plan for phase numbering. The historical notes below use prior phase numbering.
- **P0 evidence.** Clean Windows clone with no runtime configuration: both lockfile installs and backend TypeScript build passed, extension package built, 133/133 unit checks passed. Existing 0.3.5 evidence also includes browser reliability, mock conversation, Auto Continue 10/10, E2E 28/28 and release 7/7. GitHub-hosted Linux extension and Windows backend jobs passed on d3d2959 (Actions run 48670342306). The first hosted run found that launcher checks require CRLF on Linux; .gitattributes now preserves it.
- **Security.** Checked reachable history and tracked filenames with targeted credential, private-key, database and runtime-artifact patterns. No matching secret signatures or tracked runtime-secret files were found. This was a pattern scan, with no forensic coverage of old public copies or unreachable objects. The two machine-specific paths in the working test report are now relative. Temporary auth tooling stays ignored. Rotate and revoke any credential independently confirmed to have been published.
- **Draft detection.** Live Chrome inspection confirmed a writing-block editor was matched in 0.3.4. Its cleaned length was 889 while the actual composer was empty. The 0.3.5 selector and draft diagnostic passed fixture checks. Real Chrome read-only inspection and a disposable draft verified the selection. Diagnostic event inspection in the installed 0.3.5 build is pending.
- **Approval gap.** The existing ChatGPT Auto Continue runtime advertises unattended submission and passes approval internally. This conflicts with the master plan's per-send approval requirement. Keep live test sends off until the ChatGPT adapter stages for explicit operator approval and the rollover path is reviewed. Mock automatic execution remains the test path.
- **Updater.** Existing `tools/deploy.mjs` and `src/lib/updater.js` cover verified staging, same-ID checks, idle reload and rollback. Explicit same-ID Load unpacked upgrade/rollback preserved agents and settings in isolation. In the separate stable-folder automatic-reload suite, first install passed but after automatic upgrade the extension page lost chrome.runtime and the new version did not become verifiable. This reproduced with a strictly newer synthetic version. Do not deploy into the live stable folder until reload and rollback are verified. The signed-in profile's same-ID stable-path migration, release signature verification and private delivery are pending.
- **Next executable task.** Check the GitHub Actions run on `main`, then enforce live per-send approval in ChatGPT Auto Continue and rollover. Diagnose the failed stable-folder automatic reload independently of the explicit Load unpacked upgrade. After regressions pass, use Chrome's supported extension UI to check the loaded path and migrate to the verified stable directory without removing the current extension. Verify agents, bindings, pairing, backend connectivity and draft diagnostics on the test conversation.

## Earlier implementation notes
# MASTER IMPLEMENTATION STATUS

Source of truth for resuming work. Product on this machine: SQL Server 2022 Express (`SQLEXPRESS`, DB `DRVO_AgentControl`), Node backend on 127.0.0.1:47321, Chrome MV3 extension 0.3.5, schema 6.

## Hybrid plan (Centralized Hybrid Application)

| # | Phase | Status |
|---|---|---|
| H01 | Centralize source on private GitHub (`DRVO-Agent-Control`) | THIS CHECKPOINT |
| H02 | VPS: Frontend + main backend + business logic + management | NOT STARTED (do not move backend yet) |
| H03 | Keep Windows as SQL Server + extension + local Node + execution + local storage | CURRENT RUNTIME (unchanged) |
| H04 | Develop from any clone without the Windows PC running | SOURCE YES; runtime still Windows-only until H02 |
| H05 | Update Center for local components | NOT STARTED |

**H01 constraints (done without breaking the live install):** no rebuild of the loaded extension, no VPS move, no database change, no deletion of agents/settings/extension, no secrets in Git, no force-push, git history preserved if present (this workspace had **no `.git` directory** before H01 — first commit is the baseline).

**Remaining product work** (unchanged, still local): live ChatGPT send cycle, Playwright on 0.3.x, reboot autostart proof, PM/Supervisor live agents, Update Center, VPS.

## Current state (last checkpoint)
- Extension source 0.3.5 (`manifest.json` / `src/`). Backend 0.3.3+, schema 6 on this PC.
- Versioned unpacked copies stay local in `release/` (gitignored; rebuild with `npm run build:release` when needed).
- Run backend: `backend\Setup-DRVO-Backend.cmd` (migrate + selftest + start), `Start-/Stop-DRVO-Backend.cmd`.
- Memory Center / Workspace UI: http://127.0.0.1:47321/

## Phases
| # | Phase | Status |
|---|---|---|
| 01 | Complete current implementation | DONE in code (0.3.1): activity log + connection/readiness/execution state synced; `run.restored` only when state changed. Open: restart-recovery test on live Chrome |
| 02 | Memory Center | IN PROGRESS: overview, search (project/agent/role/date), conversations list + paged viewer, Agent profile, ChatGPT export import, manual message/summary, JSON export, storage size. Open: live-verify import on real export file; reply capture only via rollover/import/manual (page reading stays prohibited) |
| 03 | Project management | TODO |
| 04 | Agent profiles/roles | TODO (profile page exists read-only) |
| 05-18 | see plan | TODO |

## Technical decisions
- Extension never touches SQL. Outbox (`syncOutbox` in chrome.storage.local) -> POST /sync, idempotent keys (SyncReceipts); failing event dropped after 5 tries.
- ChatGPT replies are NOT read from the page (AGENTS.md rule). Replies enter via: rollover copy (user-approved exception), official export import, manual entry.
- Project key = `name:<lowercase name>`; DB compares case-insensitively.
- Memory Center page is same-origin, read-only except import/manual endpoints; CSP blocks external connections; text rendered with textContent.

## Migrations
- 001_initial.sql, 002_project_keys.sql (schema 2).

## Tests (last run)
- Unit: 132/132 (node --test tests/unit/*.test.mjs). Backend selftest on SQL Server: 12/12 before Phase 02 additions; 15 checks after (run Setup to confirm).
- Not run on this device: Playwright browser/e2e suites (no Playwright here); last green on 0.2.10.

## Files touched (this stage)
- extension: src/lib/sync.js, logger.js (addLogSink), engine.js (recorder), auto-continue.js (rolloverText ctx), orchestrator.js (restore), service-worker.js
- backend: src/{memory,importer,server,selftest}.ts, ui/index.html, migrations/002

## Open issues
- Playwright suites not rerun on 0.3.x.
- Backend not auto-started with Windows (Phase 14).
- Start new chat not yet verified on a live ChatGPT chat (needs scenario test, Phase 08).

## Next step
Run Setup-DRVO-Backend.cmd (selftest incl. import), load release 0.3.1, then Phase 03 (project management: project fields, manager, instructions, Cut Salon / Opal Poolside / DRVO Tech regrouping, agent move).

## Update: Phases 03-07, 12-13 (backend + UI)
- Schema 3 applied on real SQL Server; selftest 31/31 passed.
- Backend: projects/milestones, agent profiles/move/archive, tasks (deps, criteria+evidence, review, completion gates), execution requests (Context Package), knowledge/issues/decisions, dashboard + project/agent/company reports.
- UI (backend/ui/index.html, served at /): Dashboard (needs attention), Projects (view/edit/milestones/decisions/issues), Tasks (Kanban + create), Task detail (status moves, criteria, deps, evidence, review, execute), Team, Agent profile editing/move/archive, Knowledge. All routes render with no console errors (checked in Chrome).
- NOT done: extension execution-queue UI (human send + execution.sent report), attachments to /files, Phase 08 live test, 09-11, 14 (autostart), 15 remainder, 16-18, Playwright suites.
- Next: extension 0.3.2 execution queue; Phase 14 autostart.

## 0.3.2 — execution queue (extension)
Side panel shows prepared tasks from the Memory Center; "Load" fills the Command box, the human confirms and presses Send (existing gates + 30s limit). Only a VERIFIED send reports `execution.sent` (task -> in-progress, request -> sent). Backend trims context so prompts stay <= 4000 chars. Not verified live on ChatGPT yet.

## Phase 14 (partial) — local startup
- Setup now installs per-user autostart (Startup folder, no admin): `backend/scripts/autostart.ps1 -Action install|remove|status`; `Status-DRVO-Backend.cmd` shows backend/autostart/extension-source version.
- Single instance: start.ps1 health-checks first, server exits on EADDRINUSE.
- Verified: Setup run (schema 3, selftest 31/31, autostart installed); Stop then Start gives a fresh process answering /health and the UI (tasks.ts change live).
- NOT verified: actual start after Windows login/reboot; Status script output not viewed.

## Browser suites in the cloud workspace (attempt, 0.3.2)
Playwright's Chromium download is blocked there; system Chrome for Testing 158 with --load-extension + bypassCSP runs the harness, but element screenshots time out (headless rendering), so test:autocontinue/browser/e2e are NOT confirmed on 0.3.x (unit 132/132 only). Run them on the PC (npm i; npx playwright install chromium; npm test) or in a workspace that allows cdn.playwright.dev.
Phase 08 live Start-new-chat test needs a disposable ChatGPT chat (production chats are off limits); unit tests (rollover-engine) cover the logic.

## Phases 09-11, 15-17 (schema 4) — implemented and verified
- Migration 004: collab.AgentMessages/Meetings/MeetingParticipants/MeetingItems, work.TaskTransfers, integ.Repositories/Commits/PullRequests, chat.Attachments(+ProjectId,TaskId,Note).
- Roles: reviewer must hold reviewer/supervisor/project-manager/owner role (or null = owner); independence first; auto messages: assignment -> assignee, needs-review -> supervisor/reviewer/manager, review result -> assignee.
- Collaboration: agent/owner messages (inbox + badge), meetings (decision -> project decision, action -> real task, summary -> knowledge), task transfer with hand-off context + history.
- Context Engine: knowledge/decisions/issues chosen by relevance to the task (keyword overlap), open messages/hand-offs included, prompt <= 4000 chars.
- GitHub READ-ONLY: public repos, no token, commits/PRs cached; a commit SHA found in a synced repo confirms task evidence automatically. Real sync of octocat/Hello-World verified (3 commits, 20 PRs).
- Files: upload from UI (/manage/file) linked to project/task, stored locally, round-trip verified.
- Virtual Office (#/office): isometric SVG from DB (rooms per project, desks per agent, status colour, current task, messages/warnings), auto-refresh.
- UI/UX: design system (#0B0F14/#151B23/#F7F9FC, accent #7BF36A), dark/light toggle, styled controls, nav highlight, Arabic error messages.
- Tests: selftest 45/45 on real SQL Server. UI flow driven through the real pages (Chrome): create project, milestone, create+assign task with criteria, in-progress, execution prompt, review blocked without evidence (Arabic error), verify criteria, approve, complete, transfer, inbox message, meeting with decision+action, office, upload, knowledge, theme, GitHub sync: all OK. E2E test data cancelled/archived.
- Pending (environment): Playwright suites, live Start-new-chat, restart/login autostart check. Not built: separate Supervisor/PM "intelligence" agents (no AI provider; roles + automation rules only), Notifications table, API authentication (localhost + origin checks only).

## Intelligence & Full System Integration (release 0.3.3, schema 5) — 2026-12-10

**Implemented & verified on the real SQL Server Express (selftest 69/69, securitytest 21/21, unit tests 133/133):**
- Provider-optional Intelligence Engine (`ai.*` tables, `backend/src/ai.ts`): OpenAI-compatible, local by default; hosted provider needs https + per-call confirmation showing the exact text; API key only via environment-variable NAME; every call logged with the sent text; dry-run preview. With no provider configured every AI feature refuses ("no fake results") — verified through the real UI.
- AI Project Manager: goal -> draft plan (validated: unknown agents/milestones/dependencies dropped with warnings, cycles rejected) -> human approve -> apply (milestones, tasks, dependencies, criteria, assignment, `PlanId`). Applied once only.
- AI Supervisor: proposals only; deterministic gate forces "changes" while criteria are unverified; accepting routes through the normal gated task functions (no completion without evidence + approved review).
- Knowledge extraction from supplied text -> stored only as `assumed`, with its source. Results are recorded manually (`/manage/execution/result`), never scraped.
- Execution trail (goal -> plan -> task -> run -> conversation -> result), context package now includes previous reported results, confirmed evidence, files and knowledge with sources.
- Agent hub (inbox, task queue, review/info requests, notifications, pending decisions, current context, next action) + extension side-panel summary.
- Notifications/Attention center (dashboard + `#/notifications`, dismiss 24 h), conflict detection (6 rules), data-integrity audit (10 relation checks), `IsTest` projects excluded from dashboard/office/attention.
- Local API security (`auth.ts`): Host guard (DNS rebinding), role tokens (ui/ext) in `%LOCALAPPDATA%\DRVO\api-tokens.json`, role route allow-list, origin/token consistency, cross-site page loads refused, one-time extension pairing (120 s window opened from Workspace > النظام). `/health` stays open.
- Extension 0.3.3: central `bfetch` with token + auto pairing, hub panel; `release/DRVO-Agent-Control-0.3.3` built (only build-info.js differs from src).
- Workspace UI: النظام page (versions, provider settings, pairing, integrity, AI call log), project plan panel, task supervisor/result/trail panel, الانتباه page.

**Required user actions:** load `release\DRVO-Agent-Control-0.3.3` in Chrome, re-enable Live sends (version bump), then click "اقتران الإضافة" in Workspace > النظام and open the extension side panel within 2 minutes. The old 0.3.2 extension gets 401 until then.

**Pending / not verified (environment-blocked or not done):**
- No real AI provider configured (none enabled by me; no API charges). Plan/supervisor/extract verified against a local test-double provider in the selftest only.
- Playwright browser suites on 0.3.x; live Start-new-chat recovery on a real ChatGPT test chat (selftest covers same Agent ID / checkpoint / no duplicate tasks at DB level only).
- Autostart after a real Windows login/reboot.
- Office: agent/room click panels reuse existing navigation to agent/project pages (no new in-office popup yet).
- Residual E2E rows in Cut Salon (completed/cancelled "[E2E-TEST]" tasks, one planned meeting) — no delete API; two leaked `selftest-isolated-*` test projects archived (selftest cleanup fixed).

## ChatGPT Conversation Mode (schema 6) — 2026-12-10 (no API, no local model)

**Implemented and tested against real SQL Server (selftest 82/82, securitytest 21/21):**
- Default intelligence = ChatGPT conversations. DRVO builds the prompt for the Project Manager / Supervisor conversation from the DB (<=3900 chars, trimmed by priority), queues it in the extension queue (`work.ExecutionRequests`, now task-less capable: Purpose plan/review/advice/extract/init), the human reviews and sends it from the side panel (existing Live toggle/30 s limit/verified-send rules), then pastes the reply in the Workspace.
- Pasted reply (prose + code block tolerated) is parsed, validated (agents/milestones/dependencies/cycles) and becomes a DRAFT plan; approve -> apply as before. Supervisor reply passes the evidence gate (an "approve" over unverified criteria is forced to "changes"). Extracted knowledge is stored `assumed` with its source. Garbage replies are rejected; a reply is accepted once.
- Agent initialization prompt (role, specialty, manager/supervisors, team, project, knowledge, checkpoint, rules) from the DB: `GET /agents/:id/init-prompt`, `POST /manage/agent/init` (queued once), button on the agent profile and in the Office.
- Virtual Office: clicking an agent opens an in-office panel (status, current task, queue, reviews/questions/decisions, inbox, assign task via safe single-field `/manage/task/assign`, message/review request, init prompt); clicking a project room opens the room (objective, real progress, team, tasks, meetings, decisions, issues, quick create task/meeting). More agent states (ready/review/paused). Verified in the real UI.
- API-provider code is kept but unused (`useProvider` never set by the UI); provider settings are under an "advanced/optional" fold.

**NOT verified live / still needs the user:** no real ChatGPT conversation was driven; mock/test-double replies prove the pipeline only, not the real ChatGPT integration. Agents in Cut Salon have no roles set (assign Project Manager / Supervisor roles first). Extension 0.3.3 must be loaded + paired (see previous section). Playwright, live Start-new-chat, autostart after reboot remain pending. Not built this round: dedicated Execution Center / Reports pages (existing task/execution panels and dashboard reports are used), the 25-step live scenario with real ChatGPT test chats.

## First Operational AI Team (release 0.3.3, schema 6) — 2026-12-10
Verified (real SQL Server, localhost): selftest 89/89, securitytest 21/21, unit tests 133/133, backend running + autostart installed.
Added: Execution Center (`#/execution`, `/execution`): per-agent task, linked conversation, readiness, queue, stop reasons, next step, "needs you" lists; team setup (`team/setup`: roles, supervisor links, defaults only when empty, existing memory preserved); `prepare-all` (queue instructions per project); `/system` lastSyncAt; isolated trial project (IsTest); start-new-chat data-level test (same Agent ID, checkpoint carried, no duplicated tasks).
PENDING (needs user, not proven): extension 0.3.3 load + pairing (check /system lastSyncAt); re-enable Live sends after version bump; registering new PM + Supervisor agents with new ChatGPT chats; live send confirmations in side panel; live Start-New-Chat on a real test chat; restart-persistence formal run; reboot autostart; Playwright on 0.3.x. Manual/mock pastes prove the pipeline only, NOT live integration.

### Update 2026-12-10 ~19:10 (Cairo)
- Execution Center verified in real Chrome (/execution + page render, 5 agents, readiness/next step).
- Roles applied to existing Cut Salon agents via team/setup (Cut Club, referal code = executor; ERP UI UX = designer; seo = marketing); conversations/memory untouched. PM/Supervisor still not created (need extension registration).
- Isolated trial project "DRVO Team Trial" (IsTest) created via UI.
- Restart persistence VERIFIED: Stop -> Start; projects/tasks/roles identical, UI token works. Pairing/lastSyncAt unchanged (2026-12-10T16:28:39Z = last sync; real extension 0.3.3 sync NOT confirmed).
- Note: several leftover test projects exist (proj-5b2718b4, proj-125c9f0f, proj-5e2bb096, "name:Cut Salon", "Default") — review/archive; not deleted.
- Still pending (user): load ext 0.3.3, re-enable Live, pair, register PM+Supervisor agents, live send confirmations, live Start-New-Chat.

### Update 2026-12-10 ~20:20 (Cairo) — Setup Wizard, launcher, legacy isolation
- Added `/setup` (readiness: backend, database, extension, pairing, live, team gaps, legacy test projects, each with reason+action) and wizard panel at top of the Execution Center (pairing-window button, one-click isolate). Extension "seen" tracked in memory from ext-token requests (real connectivity), plus DB receipts.
- Team setup in one click: roles + PM->project ManagerAgentId + supervisor links + init prompt prepared for newly-roled agents.
- `project/isolate`: reversible IsTest flag for detected leftovers only (never agents/real projects). Existing leftovers were already archived/test; nothing deleted.
- Launcher: `DRVO.cmd` (repo root) + `backend/scripts/launcher.ps1`: starts backend if down, prints readiness, opens Execution Center. NOT yet executed from File Explorer (logic mirrors start.ps1 + /setup).
- Tests: selftest 93/93, securitytest 21/21. Extension seen by backend ~2 min after restart => real extension connected & paired (no manual step needed).
- Pending (needs user): enable Live sends; register PM + Supervisor agents (new ChatGPT chats) in the extension; live sends/pastes; live Start-New-Chat; DRVO Team Trial full live cycle (needs those agents; data-level cycle covered by selftest); reboot autostart.
