# Architecture — DRVO Agent Control 0.2.5 (Phase 02 + readiness and Auto Continue)

## Required result acknowledgement (v0.6.0 candidate)

Operator result endpoints await the existing serialized local checkpoint chain. If its latest write failed, a required flush retries the current authoritative snapshot once; if that also fails, the endpoint reports that the result is applied in memory but persistence is unconfirmed. It never reapplies the packet or resends the instruction. Task-associated sends still require a successful pre-send checkpoint. This confirms local persistence only, not SQL delivery. No raw response extraction, new queue, dependency or schema change.

## Required pre-send checkpoint (v0.6.0 candidate)

A task-associated operator send now propagates failure of its own durable `sending` checkpoint to the caller, before the submission engine is entered. The save chain remains recoverable; the affected agent pauses and the failed attempt is recorded as not sent. A later explicitly authorized send must pass the same persistence check. This does not change transport capabilities or grant new live execution authority. Other checkpoint callers retain their existing behavior.

## Accepted plan evidence (v0.6.0 candidate)

A validated operator-recorded mission plan retains its normalized subtasks, project/agent/mission identity, receipt time and audit-only disposition on the existing plan unit. The existing SQL task JSON projection includes this record. A late plan after cancellation remains evidence only and cannot create child tasks. Rejected or repeated packets do not replace it. No raw chat transcript, additional queue, dependency or migration is introduced. This does not acquire live replies.

## Recoverable snapshot projection retry (v0.6.0 candidate)

A failed mutable snapshot enqueue remains marked for resynchronization in a bounded three-category set. After outbox recovery, the existing scheduler reads the current authoritative local snapshot and retries it, rather than replaying a rejected payload. Startup snapshot categories are serialized with change notifications. No additional queue, stored payload, recurring timer, service or schema. Generic loss warnings remain visible; rejected individual message events are not reconstructed by this mechanism.

## Mutable projection receipt identity (v0.6.0 candidate)

Agent, settings and orchestrator snapshots retain only their latest successfully queued fingerprint per scope, written atomically with the existing local outbox. A later transition back to an earlier value receives a fresh event identity, while unchanged values remain deduplicated across service-worker restarts. Confirmed enqueue of an agent deletion removes its fingerprint. This changes only local durable projections; message receipt keys, SQL schema and execution authority are unchanged. Runtime observation and run-event keys are not changed in this increment.

## Outbox receipt recovery (v0.6.0 candidate)

A temporary local outbox read/write failure, including after a backend receipt, surfaces a sync error and schedules a retry using the existing backoff mechanism. Records retain their original idempotency keys; duplicate receipts may safely acknowledge a previously committed batch. A rejected durable enqueue also requests a flush, but its persistent loss warning is not silently cleared. No command replay, new queue, service, schema or runtime dependency.

## Late supervisor decision audit (v0.6.0 candidate)

A stopped structured mission may record a valid identity-bound late supervisor packet for audit only. The review unit preserves the reported decision and evidence assessment, with auditOnly=true; it does not change the root's last applied decision, verified criteria, progress or scheduling. Active missions retain completion and failed-test gates. No response retrieval or autonomous live transport is added.

## Workflow stopped-send reconciliation (v0.6.0 candidate)

The focused workflow card keeps previously submitted or uncertain steps visible after Stop, scoped to that group and its children. Unknown outcomes use the existing explicit operator reconciliation dialog, never a resend. Cancelled plans can be recorded without creating child work; finished cancelled workflows show no new dispatch action. Existing live transport restrictions remain unchanged.

## Workflow recovery action ordering (v0.6.0 candidate)

An unknown submission outcome is explicitly surfaced as an operator recovery action, including supervisor planning and paused workflows. Unknown outcomes take precedence over new instructions; a prepared sibling can be selected ahead of an independently paused child without changing that child's pause. The selector changes only the recommendation, never dispatches, retries, reads conversation content or relaxes submission authorization.

## Existing ChatGPT project supervision

Owner-authored per-supervisor mission defaults are versioned in the existing agent checkpoint, scoped to its project and role, and used only to prefill new mission forms. Owner review is required to create each mission; existing missions are immutable. Import & load next uses the same mission's authoritative next prepared step, with explicit user action, no automatic sends and preservation of an existing controller draft. Source chat navigation never reads response content.

Workers and supervisors remain distinct registered ChatGPT conversations in the owner's browser. Agents can register a role with an existing DRVO project, link an unassigned worker from a supervisor card, open linked chats and open the conversation for the next mission step. The existing exact-conversation recovery path is reused. Visible project-style URL IDs (`g-p-` plus 32 hex digits) are compared without reading any assistant response. Matching paths are URL evidence only; ordinary or unrecognized URLs are explicitly unconfirmed. Known different project paths refuse new default links, mission assignment/reassignment and task-associated sends. Existing assignments are not silently changed; unknown membership must be checked by the owner. No automatic chat creation, reading, sending, API calls, extra services or DB migration. The experimental API branch is not part of this architecture.


## Structured mission send integrity and queue recovery

Structured work/review sends require the current prepared instruction and actual command to match exactly before the send claim. The controller locks the prepared text; detach clears it and permits an independent command. Operator manual-send acknowledgement remains an operator statement, not independent verification. An overflowing queue item is held without consuming an attempt; the next eligible item is prepared in FIFO order, and the final prepared states are checkpointed once per pump. No new transport, timers, runtime dependencies, automated conversation reads or automatic live sends.


## Bounded mission instruction protection

Structured work and supervisor review instructions preserve the entire owner mission, requirements, relevant acceptance criteria and packet identity. Technical contracts, targeted rework, unresolved reported failures, the latest worker summary and independent commit/CI observation are mandatory where present. Secondary context is included only as whole sections and omitted with an explicit notice when necessary. If mandatory sections do not fit the existing 4000-character transport limit, the step is blocked before preparation or dispatch and its evidence is retained. Unsent persisted work/review drafts are rebuilt on restoration; already armed or submitted instructions are not rewritten. The existing Agents next-action card explains the hold; no new transport, timers, runtime dependencies, automatic ChatGPT output reads or automatic live sends.


## Exact-commit Actions evidence and freshness checkpoint

The explicit GitHub evidence check also reads at most five Actions runs using the exact commit filter, rejecting mismatched SHA/repository identities. It records the observed subset and total count, not an aggregate CI verdict; no runs, unavailable results, and failed/pending/successful runs remain distinct. The operator can refresh; no polling. Unsent review instructions refresh and require a current prepared draft before sending. Already armed/sent instructions remain unchanged.

## Independent GitHub commit evidence candidate

An operator may explicitly check one unambiguous exact 40-character GitHub commit and one owner/repository reference reported by the latest mission work round. The paired local backend checks project repository registration and uses the existing public read-only GitHub API integration. No new credentials, polling, database schema or service. A matching API result records commit existence only against the exact current round; it never verifies a criterion, CI result, deployment, or conversation content. An unsent prepared review is refreshed after a successful check; a stale loaded draft must be explicitly reloaded and confirmed before submission. Already armed/sent reviews are not rewritten. The recorded evidence is visible in Agents and included in subsequently prepared reviews. Private or inaccessible repositories remain unverified.

## Supervisor evidence and import candidate

Mission reviews now reject approval while any worker-reported failed test remains unresolved by a passing rerun of the same normalized test name. Reports with missing structured evidence, reported results and unresolved failures are distinguished; this is consistency validation, not independent verification of external systems. Operator-pasted whole JSON code fences are accepted, with unchanged identity validation. Primary Agents import preserves the pasted response on validation errors and clears it on close.

## Shared supervisor review queue candidate

The review queue is derived from existing task order, not a second persisted scheduler. Each supervisor sees one outstanding review plus FIFO runnable and held reviews. Paused missions do not block eligible reviews from other workers; a resumed review returns to its original queue position without preempting an outstanding review. The Agents UI shows the current review first and bounded waiting/held lists. Existing task association and per-send confirmation remain mandatory. The operator preparation loop builds one agent index per pump rather than scanning all tasks per agent.

## Supervisor session recovery candidate

A single supervised work root can be paused/resumed independently of the assigned agents and shared supervisor. Pause removes unsent prepared instructions and gates new dispatch; already-sent results remain recordable. An armed mission send is stopped where possible, but submitted work cannot be recalled. State and pending unit identities are retained in the existing checkpoint and handover. Conversation replacement is refused while a mission has an unresolved send/result; no automatic assistant text extraction or live sends. Global/project/agent pauses are not overridden by mission resume.

## Primary Agents supervision controls

The primary Agents view derives its mission cards from the existing orchestration snapshot: both the worker and supervisor see verified criteria, current status, latest decision and next step. Workers can create a standalone mission with their assigned supervisor; import a response, load a prepared instruction, resolve a hold, request review and cancel with explicit confirmation. The cards show up to three open work missions per agent; additional tasks remain in Advanced Workspace. The service-worker serializes mission creation/reassignment and Auto Continue start/resume commands, refusing active Auto Continue or busy agents at assignment and refusing standalone Auto Continue while a mission is active. The signed Auto Continue policy is unchanged. This is operator-mediated execution, not unattended supervision.

## Supervised Execution foundation (v0.4.9 candidate)

The existing orchestrator agent record now supports an optional `defaultSupervisorId`. The worker and supervisor must be distinct, active identities with executor/supervisor roles in the same project and different conversation identities. Role/project changes are refused while linked. A retired supervisor remains visible and its default assignment cannot silently fall back to unsupervised execution. Existing task assignments are not rewritten when the default changes. The primary Agents card provides Supervisor settings (including project/role assignment for unassigned conversations), and the Workspace team card provides Set supervisor; task creation can use the worker default or explicitly override it. The optional field travels with the existing schema-2 checkpoint; no SQL migration, second engine, polling or runtime dependencies.

This is a foundation, not continuous supervision: current Chrome conversations remain operator-mediated, with explicit confirmation for sends and operator-entered results. Independent continuous decision cycles require a supported result-transfer path; local mock transports can validate the proposed protocol without reading live conversation text. The legacy explicit per-task supervisor workflow remains compatible. Mission/scope contracts are subsequent work.

## Supervisor mission scope (next increment)

An optional owner-authored mission v1 is stored on the existing root task and inherited by its subtasks. It contains the objective, in-scope and out-of-scope boundaries, owner instructions, and supervisor authority. Existing task acceptance criteria remain the definition of done. A mission requires a distinct valid supervisor; it cannot be edited through generic task updates. The explicit owner revision action supports standalone tasks before any instruction is prepared or dispatched, requires the expected version and reason, and retains up to ten previous versions without deletion. Group missions and started tasks require a new task for changed scope. Work, planning and review prompts and the recovery checkpoint carry the same contract. This is prompt context, not semantic enforcement or continuous automatic response transfer. Existing live send and response boundaries remain unchanged.

## Supervision result exchange (candidate)

Mission tasks request a versioned JSON worker-result or supervisor-decision packet. The operator copies the response from its assigned conversation and imports it from the Controller or Workspace; there is no automatic extraction, API or unattended live submission. The importer validates project, root task, unit, agent, round, mission version, field lengths, allowed criterion IDs and status before applying it through the existing engine. These identifiers prevent accidental misrouting, but are not cryptographic proof of who authored a pasted response. Existing non-mission tasks keep their operator forms.

Every mission work result, even partial or empty claims, queues a review rather than a blind continuation. A review can approve claimed criteria or request rework; only the reviewed criteria are eligible for verification. Open criteria continue only after review and within existing round limits. The latest round stores a bounded worker report and the corresponding review stores the recorded verdict, notes and evidence. Both are subject to the existing step compaction policy. Claims and operator-recorded evidence are not independently verified by this protocol. Expanded decision types, independent evidence checking, and supported continuous live transfer remain subsequent work.

## Supervisor decision engine (candidate)

The optional action in the supervision/1 decision packet supports CONTINUE, REDIRECT, REWORK, VERIFY, PRIORITIZE, STOP_LOOP, ESCALATE and COMPLETE. Old verdict-only packets are accepted for compatibility. COMPLETE is gated by the current review and acceptance criteria; the engine does not independently verify external claims. Correction actions route instructions to the existing bounded rework scheduler without automatically crediting other unverified criteria. Hold actions block the root until the owner resolves the blocker and requests a fresh review. Exact repeated reports with no claimed criteria across distinct work rounds trigger a hold; this is a conservative duplicate heuristic, not general semantic loop detection. Round limits surface owner blockers. The latest decision survives compaction/checkpoints and appears on task cards. Mission work/review results require identity-checked packets; the legacy result route remains available only for non-mission work and other unit kinds. Generic edits cannot change mission title, requirements or criteria. Reassignments while awaiting a response or unknown outcome are refused; group mission reassignment is not implemented. Manual criterion verification requires a prior claim; it cannot replace the supervisor's final decision. Review prompts distinguish current-round reported evidence from accumulated references. No autonomous live transport, extra services or dependencies.

## Conversation state monitoring

The mock-page transport asks a separate observer for readiness before dispatch and after an acknowledged send. Each attempt is bound to one registered agent, task, tab, origin, canonical path, and mock document identity. The monitor assigns a unique cycle ID. Wrong-agent and stale-cycle events cannot advance another cycle.

The local fixture exposes monotonic accepted, started, and finished markers plus independent composer, submission, busy, loading, connection, error and approval signals. The observer watches only the mock composer subtree and reads composer contents solely to establish emptiness. A durable start and completion marker gives short responses the same evidence requirements as longer responses. Readiness must remain stable for a configurable interval (150 ms by default). Each cycle has a bounded response observation deadline. Observers disconnect on success, interruption or timeout. There is no periodic service-worker polling.

The observer provides a conversation readiness signal, while the scheduler still controls task acceptance, dependencies, pause, stop, approvals and project isolation. Its persisted pre-dispatch checkpoint prevents automatic resends on restart. An ambiguous or interrupted response moves the task to review. Simulated task results come from the fixture's separate scheduler-result field. The observer does not read response bodies. Transition logs carry IDs, states, reasons and timestamps within existing retention limits. Agent Monitor shows the latest observation and session cycle count.

The Chrome ChatGPT adapter retains operator-assisted response-state confirmation and has no autonomous observer or dispatch route. A parallel `chrome-freebuff` adapter uses the same confirmed-send and readiness behavior for `https://freebuff.com/?thread=<id>` conversations, with Freebuff-specific DOM selectors and turn identities (`data-msg-id` / `data-run-id` / `aria-busy`). Its capability declarations match ChatGPT, including Auto Prepare and bounded last-reply capture. ChatGPT and Freebuff browser lanes can share an Agent Loop team; the production release channel excludes the local mock route.

A parallel `chrome-gemini` adapter adds `https://gemini.google.com/app/<hex id>` conversations (a new chat at `/app` with no id is not bindable) with the same confirmed-send, readiness, capture and Agent Loop behavior. Gemini selectors were probed read-only on 2026-12-19: composer = Quill `.ql-editor[contenteditable="true"][role="textbox"]` inside `rich-textarea`; send appears only with text and carries no `data-test-id` (aria-label is localized, English and Arabic are listed); generating is detected by the stop control and `.markdown[aria-busy="true"]`; a turn is `.conversation-container[id]` (16 hex) wrapping one `user-query` and one `model-response`, so turn identity comes from a per-target `turnIdentity` selector list instead of `data-*` attributes; the composer container is `input-area-v2` (`composerRoot`). Gemini host access is an optional permission granted from Settings, so an update does not disable the extension. Local tests use the Gemini mock fixture (`tests/mock/gemini.html` / `gemini.js`) and the end-to-end case "Gemini Agent Loop"; the e2e fixture manifest grants the optional Gemini origin at install time because headless Chromium cannot answer the permission prompt.



## Phase 02 overview
**Vision kept:** existing ChatGPT conversations in the user's authenticated Chrome profile are the agents. Phase 02 adds management and orchestration *around* them. It does not replace them with API conversations, and no API is a mandatory dependency.

```
 side panel / workspace window (ui/sidepanel.js, ui/workspace-ui.js)  — renders snapshots, every write via messages
        │ chrome.runtime messages (own extension pages only)
 service worker (background/service-worker.js)
   ├─ registry + binding (lib/registry.js, lib/binding.js)        conversations ↔ agent identities, exact-id binding
   ├─ submission engine (lib/engine.js + adapters/page-agent.js)  Phase 01, unchanged rules: one confirmed send
   ├─ ONE orchestration engine (orchestrator/orchestrator.js)     projects, agents, tasks, criteria, comms, checkpoints
   │     routes: mock-virtual (sim), mock-page (dev only) — NO route for chrome-chatgpt
   └─ history (lib/history.js)                                     per project/task/agent, retention, audit export
```

### Prompt readiness (automatic, read-only)
Each connected agent gets one `readiness-monitor` session (`lib/readiness-monitor.js`): the service worker injects a single self-contained `readiness-observer` (`adapters/readiness-observer.js`) into the bound tab. The observer watches only permitted composer/control UI via a `MutationObserver`, emits a `readiness.hint` when its UI fingerprint changes, and never reads message text, types or clicks. The service worker validates each hint (extension page, matching token, exact bound tab and conversation) and re-samples through the Phase 01 page agent (`readiness` mode), publishing `READY` / `NOT_READY` / `UNKNOWN` to `chrome.storage.session.promptReadiness` for the panel badge. Tab `loading` drops the session (no stale state), `complete` re-attaches (reload recovery), injection is idempotent per token, and in-flight samples are deduplicated. A readiness result never authorizes a send; Refresh Status remains as a manual `revalidate` + resample.

### Auto Continue (v0.2.5)
`lib/auto-continue.js` adds per-agent continuation on top of the readiness monitor and the Phase 01 command engine. No new browser engine, observer, dependency or polling loop.

- **Inputs.** Every readiness sample now carries a fixed reason code (`readiness.js` → `sampleReadiness`, page agent `readiness` mode with `detail`): e.g. `response-in-progress`, `draft-present`, `usage-limit`, `idle-control-missing`. No conversation text is read. The monitor hands each sample to Auto Continue (`onSample`), coalesces a hint that arrives during an in-flight sample into exactly one further sample, and re-attaches once (throttled) when a hint carries a token the worker no longer knows (service-worker restart).
- **Cycle.** A cycle starts with a verified DRVO submission (operator send or Auto Continue's own). It needs generation evidence (`NOT_READY` / `response-in-progress`) and then a `READY` that is still `READY` on a fresh sample after the settle time (700 ms mock, 4 s ChatGPT). Only then is the cycle counted. READY without generation evidence never counts. If nothing is observed within 120 s the run stops (`cycle-not-observed`). A READY that simply persists never triggers anything.
- **Modes, decided only by the adapter capability `unattendedSubmission`.** `mock-page` declares it → **Auto Continue**: the prompt is submitted through `engine.submit(..., { liveConfirmed: false })` exactly once per counted cycle. `chrome-chatgpt` does not → **Auto Prepare**: the prompt is staged, the run shows *Awaiting approval* and the toolbar badge counts waiting prompts. The operator loads it, ticks Confirm and presses Send (existing per-send approval, live toggle and 30 s interval). Because Auto Continue never passes a live confirmation, policy would refuse a ChatGPT target even if the mode check were bypassed (static scan in `live-isolation.test.mjs`). In prepare mode a response the operator starts directly in ChatGPT is accepted as an observed cycle, since it can only lead to another staged prompt.
- **Stops.** Toggle off, Pause/Stop (immediate, not queued behind an in-flight event), `UNKNOWN` (freezes at once; the run stops when a fresh sample 1.5 s later is still `UNKNOWN`), binding change (tab, conversation, connection, removal), uncertain submission (never retried), draft present, usage/conversation limit, signed out, offline, review required, failed automatic submission, cycle limit. Every handler re-checks the run state after each await.
- **State.** Settings per agent in `chrome.storage.local.autoContinue` (`enabled` false by default, `prompt` "كمل تنفيذ", `maxCycles` 5, range 1–50). Run state lives in `chrome.storage.session.autoContinueRuns`, which survives service-worker restarts. `chrome.storage.local.autoContinueActive` marks agents with an active run. A marker without a session run means the browser restarted, so the run is recorded as stopped (`browser-restart`) and never resumed. A worker restart during a submission is recorded as uncertain.
- **Cycle count.** "Maximum execution cycles" counts completed response cycles in the run, including the one started by the operator's instruction. With 5, DRVO adds at most 4 continuations.

### Auto Pilot (orchestrator-driven mission loop, bounded)
`lib/auto-pilot.js` is the unattended path for ChatGPT agents inside supervised missions. It is NOT peer-to-peer chat relay: the orchestrator remains the only decision-maker for steps and targets. Peer-to-peer forwarding does not exist.

- **Trigger.** Every readiness sample goes to `autoPilot.onSample` next to `autoContinue.onSample`. A `NOT_READY / response-in-progress` marks generation; a `READY` that is still `READY` on a fresh sample after the settle window (700 ms mock, 4 s ChatGPT) completes the cycle. The service worker takes one extra `sampleNow` after every verified send so the generation window is never missed. A catch-up probe re-checks `awaiting-response` packet units once per turn when no generation was observed (covers restarts and missed windows).
- **Send.** Auto Pilot sends ONLY prepared packet units (`awaiting-operator`, mission `work`/`review`/plan-packet) through `dispatchUnitSend` — the SAME guarded path as the operator `send` handler: association, mission-integrity, `beginOperatorSend` claim, `engine.submit`, `operatorSent` recording. Live toggle, 30 s interval, draft/review/binding/unknown-outcome guards all apply; Auto Pilot supplies `liveConfirmed` internally because enabling it per agent IS the operator authorization. Every orchestrator event burst (`publishOrch`) kicks a coalesced, idempotent send scan, so newly prepared units are picked up no matter which handler created them.
- **Capture.** The page agent `capture` mode reads ONLY the last assistant reply — full text under a generous safety bound (~100k chars) plus an opaque turn identity. It refuses while a stop/generating control exists, never touches the composer, never streams. Replies persist locally (`agentReplies`, last 20 per agent) AND centrally: sync event `agent.reply` → `chat.CapturedReplies` (migration 007) stores the FULL text `NVARCHAR(MAX)` linked to agent/conversation/project/root/unit/turnKey/instructionHash. A reply over the capture bound is stored with `Truncated=1` and logged — never silently clipped.
- **Dedupe by turn, not content.** Identical reply TEXT in a NEW turn is a different reply; the same turn is never processed twice (turn identity + per-unit probe marks).
- **Route.** Mission instructions embed the `drdo-supervision/1` packet template; the captured reply is fed to `orchestrator.operatorPacket(unitId, raw)` — the same validated path as an operator paste (identity, schema, criteria, evidence checks). Invalid packets are stored, logged (`autopilot.packet-rejected`) and left for the operator; they are never retried. The orchestrator then decides the next unit (rework, review, continuation) and Auto Pilot sends it the same way — worker → supervisor → worker, until the mission is accepted, blocked, paused or the budget is spent.
- **Bounds.** Per-agent `maxSteps` (default 30, max 200, resets when the agent is mission-idle), global 60 Auto Pilot sends/hour, turn-key dedupe, retries (max 3) only for safe pre-click refusals — `unknown` outcomes mark the unit blocked forever (never resent), `orchestration-paused` never retries. Yields sends while an Auto Continue run is active. Disabled by default per agent.
- **UI.** Each agent card has an Auto Pilot toggle, step budget and live status (last reply, pending unit, last packet verdict, errors). Settings keeps the `liveAutoConfirm` toggle (default ON).
### Data model (schema 2, `orchestrator.v2`)
- **Project** `{ id, name, paused, decisions[], contracts{} }`. Isolation is enforced by the engine (`cross-project-*` errors).
- **Agent identity** `{ id, name, role executor|supervisor, projectId, adapterId, session, conversation{key,url}, conversations[], availability }`.
  - ChatGPT agents use the registry agent's id, so the identity is independent of the conversation and of the tab.
- **Root task** `{ requirements, criteria[], dependsOn[], writes[], needsContracts[], blockers[], refs{repos,files,branches,commits,prs}, tests[], commands[] }`.
  - A *group* root is a major task whose checklist is its subtasks (child roots, each with its own criteria and dependencies).
- **Unit** (a step of a root): `work` (round 0, rework N, continuation), `review`, `plan`, `comm` (information request) or `context` (handover).
  - Statuses: queued, awaiting-approval, blocked, **awaiting-operator** (prepared, live), dispatching, awaiting-response, completed, failed, needs-review, cancelled.
- **Criterion** `{ text, state open|claimed|under-review|verified|rework, evidence[] }`. Evidence is never deleted; it is marked `superseded` on rework.
- **Communication** `comms[]`, plus project decisions and contracts. Contracts go proposed → agreed, and are agreed when the publishing task is accepted or by the operator. A new version of an agreed contract puts dependent verified work back under review and records a conflict.
- **Conflicts:** tasks in one project that change the same `writes` resource without a dependency between them. A shared-resource lock prevents both from being active at once. The operator can resolve a conflict with *serialize* (adds a dependency) or *accept*, and either is recorded as a decision.

### Workflow per adapter (requirements → planning → executor → review → supervisor → next action → completion)
| Step | Local MOCK adapters | Chrome ChatGPT adapter |
|---|---|---|
| Planning | planner unit dispatched; `SUBTASK` lines create subtasks | planning instruction prepared; operator records the plan |
| Execution | dispatched automatically | instruction **prepared** (`awaiting-operator`) → operator loads it, confirms, sends (Phase 01 engine; `send` carries `unitId`) |
| Result | parsed from the mock reply (`DONE:`, `REF`, `TEST`, `CONTRACT`, `DECISION`, `REQUEST`) | **entered by the operator** (claimed criteria, refs, tests, decisions); replies are never read |
| Review | supervisor unit dispatched; `APPROVED` / `REWORK` (+ `REWORK-CRITERIA`) | review instruction prepared for the supervisor's conversation; operator records the verdict with evidence |
| Next action | engine pumps the next unit | `nextAction()` names who must do what; the next instruction is prepared automatically |
| Recovery | context limit → replacement conversation (same identity) + automatic handover | operator binds a new conversation; handover prepared first (or marked as sent manually) |

Send guards for a task step: the step must belong to the sending agent (`wrong-task-association`), must be `awaiting-operator` (`not-awaiting-send`, so there are no duplicate sends), and global, project and agent must not be paused (`orchestration-paused`). After that the Phase 01 policy applies: live toggle, per-send confirmation, 30 s interval, locks, draft/path checks, single verified click. An unknown outcome sets the step to needs-review and pauses only that agent.

### Verified progress
Only criteria in state `verified` count. They are verified by a supervisor review (simulated or operator-recorded) or by the operator with mandatory evidence. Claimed, under-review and rework criteria are reported separately and count 0. Messages, turns and time are never inputs. Project, task and group percentages are computed from criteria counts.

### Persistence, history and resources
- `orchestrator.v2`: full engine snapshot, written before every dispatch and after every transition.
  - The latest 2 structured checkpoints are kept per agent; the newest is always kept.
  - Finished steps keep a hash of their instruction, not the text.
  - Restore never auto-resumes. Interrupted mock dispatches become needs-review; live steps awaiting the operator are kept.
- `history.v2`: audit records (sends, approvals, verifications, decisions, contracts, replacements) and diagnostic records.
  - Diagnostics are bounded (1000 entries, 14 days) and deduplicated (60 s).
  - Audit records are removed only when the task is closed, the record is older than the retention period (≥ 30, default 365 days) and it has been exported.
  - Queries are paged, filtered and searched. Cleanup is event-driven: every 50 appends or on demand.
- The Phase 01 `log` stays a 200-entry rolling list, forwarded to the history.
- No timers or polling in the service worker; UI snapshots are coalesced per microtask.

### Rollback compatibility
v0.2 never changes the meaning of v0.1.0 keys. It reads `orchestratorCheckpoint` for migration (`migrate()` v1→v2) and writes `orchestrator.v2`. Registry agents gain optional fields (`previousConversations`). Chrome replaces an unpacked extension with the same id in place and keeps its storage. Upgrade, rollback and re-upgrade are verified in `tests/e2e/release-check.mjs`.

### Official API adapter (optional)
`OfficialApiAdapter` in `adapters/capabilities.js` is an interface: `capabilities`, `estimateCost`, `createConversation`, `dispatch` and `awaitResponse`. It is inert until it is explicitly enabled, paid execution is authorized and credentials are supplied by the user at runtime. In this build every method rejects. The engine accepts it neither as a transport (`simulated` is false) nor as an autonomous adapter. The engine is transport-independent: adapters only provide `dispatch` and `awaitResponse`.

---


## Final application architecture: evaluation and decision (2026-12-09)

**What the terms mean (they are different things):**
- **Embedded browser tab**: a real Chrome tab rendered *inside* another application's window. Chrome offers no supported way to embed its tabs or windows in a third-party app; reparenting Chrome's window with Win32 `SetParent` is unsupported and fragile.
- **Embedded web view (WebView2 / Electron)**: a *separate* Chromium engine with its **own** profile, cookies and sign-ins. It does not share the user's Chrome profile, so existing signed-in ChatGPT sessions would not be preserved.
- **Separate browser window**: a normal or app-style Chrome window (`chrome.windows.create`, `chrome --app=`), next to other Chrome windows, in the **same** profile.
- **Chrome Side Panel**: Chrome's own panel docked beside the active tab in the same window.

| Option | Preserves existing Chrome profile and sessions | Extra processes | Real ChatGPT tabs | Verdict |
|---|---|---|---|---|
| **A. Chrome MV3 extension** (side panel + workspace window) | Yes | None | Yes, by binding and switching to them | **Chosen core.** Already built and tested. |
| B. Windows desktop app (WinUI/.NET) + **native messaging** to the extension | Yes; Chrome still owns the tabs | One small host process, only while connected | Via the extension | **Recommended Phase 02 add-on** for desktop features: tray, global hotkeys, window arrangement, local files. Not needed for the current feature set. |
| C. Electron / WebView2 shell embedding ChatGPT | **No**: separate profile, new sign-in | A full extra Chromium | No: new sessions, not the existing ones | Rejected (duplicates Chromium, loses existing sessions). |
| D. Win32 window reparenting of Chrome | Yes | None | Yes | Rejected: unsupported, breaks on Chrome updates, accessibility and security issues. |
| E. Official OpenAI APIs for **unattended** orchestration | Not applicable (no browser) | None | No: API conversations, not ChatGPT chats | **Required for any unattended loop.** The Conversations API persists conversation state as a durable object used with the Responses API. There is no official API to drive or read existing ChatGPT web conversations, and community requests for even read-only access are open. Tools that use ChatGPT's internal `/backend-api` endpoints are unofficial and are excluded here (private API, session-token handling). |

**Decision.**
1. The product stays an extension-centred app. Its **workspace window** (`sidepanel.html?view=workspace`, opened by the panel button or by `desktop/DRVO-Workspace.cmd`) is the central DRVO application window.
2. Real ChatGPT conversations stay in the user's own Chrome tabs and are bound and switched to, not embedded.
3. A native-messaging desktop companion is the supported path for OS-level features (B). It is designed below but not built yet, because nothing in the current scope needs it and an untested binary would add risk.
4. **Unattended multi-agent orchestration may only target official APIs (E) or local mocks.** Against ChatGPT web conversations, the controller remains single, operator-confirmed sends.

### Native messaging design (Phase 02, not implemented)
- **Host:** a small signed Windows executable registered under `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.drvo.agent_control`. The registry value points at a manifest that lists **only** this extension's fixed origin in `allowed_origins`; wildcards are not allowed. Chrome starts the host as a separate process and talks to it over stdin/stdout.
- **Extension:** add the `nativeMessaging` permission only then, and connect via `chrome.runtime.connectNative`. A native port is a new `BrowserAdapter` *peer*, not a bypass: every command still passes registry → binding → policy → probe → armed/Stop → one submit, and live sends still need operator confirmation in DRVO UI.
- **Fixed extension ID:** the manifest now carries a public `key`, so the ID is always `eonbilgoipcmbfneflamndjcbifckpmc` regardless of install path. This is needed for `allowed_origins` and for the launcher. No private key is stored; it is only needed for CRX packaging.

## Phase 01 component decision
**Approach A: a Chrome Manifest V3 extension with a Side Panel.** It runs inside the user's existing, signed-in Chrome profile, so it preserves sessions without touching cookies or credentials, and it needs no extra processes.

| Option | Verdict |
|---|---|
| A. MV3 extension + Side Panel | **Chosen.** Native Chrome APIs (`sidePanel`, `tabs`, `scripting`, `storage`), no extra process, works in the real profile. |
| B. Desktop controller + extension (Native Messaging) | Deferred. It adds a second process and an installer, and Phase 01 doesn't need it. The adapter interface leaves room for it later. |
| C. OS window integration / embedding Chrome in a desktop app | Rejected for Phase 01. Embedding the real signed-in Chrome tab in another app isn't supported without a separate Chromium (Electron/WebView2), and that would not share the user's profile. |

> The Side Panel is **not** an embedded tab inside a standalone desktop application. It is Chrome's own panel, docked next to the real ChatGPT tab in the same browser window. The Phase 01 "Browser Workspace" section associates the agent with that real tab and can bring it to the front. It does not render the tab inside the panel.

## Modules

```
manifest.json
src/
  background/service-worker.js   message router + event-driven tab monitoring (onRemoved/onUpdated/onReplaced)
  lib/policy.js                  Permission & Policy Guard (pure, unit-tested): URL classification, live rules, error catalogue
  lib/registry.js                Agent Registry (persistent identities, independent of tab ids)
  lib/binding.js                 Conversation Binding: validate bound tab, or restore to the single tab showing the conversation
  lib/engine.js                  Command Engine: one-shot submission state machine, locks, Stop, unknown-outcome handling
  lib/logger.js                  Activity Logger (bounded: 200 entries)
  lib/store.js                   Local Persistence (chrome.storage.local, serialized writes, in-flight markers)
  adapters/browser-adapter.js    Browser Adapter interface + Chrome implementation (the only chrome.tabs/scripting user)
  adapters/page-agent.js         One-shot injected page script + ChatGPT selectors
  ui/sidepanel.{html,css,js}     UI Controller: side panel AND workspace window (?view=workspace); all writes via the service worker
  ui/workspace-ui.js             Workspace: projects, agents, tasks, criteria, reviews, comms, conflicts, history (Phase 02)
  orchestrator/orchestrator.js   ONE orchestration engine (pure): projects, identities, tasks, criteria, comms, checkpoints
  orchestrator/work-model.js     mock-reply parsing, instruction and handover builders
  orchestrator/sim-transport.js  In-process simulated agents (unit tests, MOCK demo)
  scenarios/coordination-demo.js MOCK Cut Salon / Opal Poolside scenario (Phase 02)
  lib/history.js                 Execution history with retention (audit vs diagnostic)
  orchestrator/mock-page-transport.js  Real engine against local mock tabs only
  adapters/capabilities.js       Adapter capability model (3 categories) + Official API adapter interface
  (tests/fixtures/engineering-demo.js: the Phase 01 MOCK scenario, kept as a regression fixture)
config/agents.seed.json          Pre-configured agents (applied once)
desktop/Open-Extension-Setup.cmd One-time setup helper (opens chrome://extensions + folder, copies path)
tools/build-release.mjs          Runtime-only release folder + zip + SHA256SUMS, with import/manifest verification
tests/e2e/release-check.mjs      Isolated release verification (extracted zip, launcher --app handoff, restart persistence)
desktop/DRVO-Workspace.cmd       Windows launcher: workspace as an app window in the existing Chrome profile
tools/live-harness.mjs           Reproducible, self-verifying operator harness (Test conversations only)
tests/
  unit/policy.test.mjs           node:test unit tests
  mock/                          locally owned mock conversation page + zero-dependency server
  e2e/run-e2e.mjs                Playwright: loads the unpacked extension and drives it against the mock
```

## Command flow (single submission)

```
Panel "Send" ──► SW engine.submit(agentId, command)
  1 lock: reject if this agent OR this conversation already has a command in flight   → busy
  2 policy: empty/too long, needs-review, live rules (enabled + confirmed + 30 s)      → policy codes
  3 binding: tab by id with same canonical URL; else exactly one tab with that URL     → tab-closed / url-changed / tab-ambiguous / tab-loading / tab-discarded
  4 permission: chrome.permissions.contains(origin)                                    → permission-denied
  5 probe (one-shot script): path, online, signed-in, limit banners, composer present/
    enabled/EMPTY, no enabled Send (= non-text draft such as an attachment), not generating                                           → wrong-page / network-offline / signed-out / usage-limit /
                                                                                         conversation-limit / input-unavailable / draft-present / submit-unavailable
  6 armed window (default 1.5 s): Stop cancels                                          → stopped
  7 re-validate binding (same tab id required)
  8 mark in-flight (persisted) ─► submit script: re-check path & empty VISIBLE composer,
    insert via a synthetic paste event (ProseMirror's own paste pipeline; focus-independent),
    fallback execCommand('insertText'); verify text equals command (else remove it with the editor's
    Mod-a + Backspace keymap), wait for the send button INSIDE the composer container, re-check path,
    click ONCE, then wait ≤10 s for: composer empty AND user-turn count increased AND path unchanged
  9 verified → log + idle;  not verified → "unknown outcome", agent blocked until operator acknowledges; NEVER resent
```

If the service worker dies mid-submission, the persisted in-flight marker is turned into an "unknown outcome" on the next start.

## Identity and binding
Agents have a UUID, name, project, environment (Test/Production), source (ui/seed), `profileInstanceId` (a random id created once per Chrome profile installation), target, canonical conversation URL (`origin + path`, query and hash ignored), conversation id, current tab id, connection state, review flag, last action and last live submit time. Tab ids are treated as hints. Before every command the binding is re-resolved by URL. If exactly one tab shows the conversation, the agent is rebound to it, which covers restarts and new tab ids. Zero or several matches stop the command.

## Permissions
- Required: `sidePanel`, `storage`, `tabs` (read tab URLs for binding), `scripting` (one-shot injection).
- Host (granted when the extension is loaded): `https://chatgpt.com/*`, `https://chat.openai.com/*` (the product's purpose), `http://127.0.0.1/*` (local mock).
- Optional: `http://localhost/*` (used by the permission-denied test). The panel keeps a "Grant site access" button for any optional/revoked origin; Chrome shows its own prompt.
- No content scripts are registered, so nothing runs on ChatGPT pages unless a command is being sent.
- Live submissions are still gated in software: global live toggle (off by default) + per-send confirmation + 30 s per-agent interval.

## Live ChatGPT DOM (verified 2026-12-09 on chatgpt.com, signed-in Plus/Team UI)
| Purpose | Live marker | Notes |
|---|---|---|
| Composer | `div.ProseMirror[contenteditable=true][role=textbox][aria-label="Ask ChatGPT"]` | `#prompt-textarea` no longer exists. The SPA keeps a **hidden** second composer (the New-chat view) in the DOM: only visible composers are used. |
| Send | `button[type=submit][aria-label="Send"]` | No `data-testid`. Exists only while the composer has text. Accepted only inside the composer container (≤10 levels up, never past `<fieldset>/<form>`, never into an ancestor that holds `main/body` or chat turns). |
| User turns | `[data-conversation-role="user"]`, `[data-user-message-bubble="true"]` | `data-message-author-role` no longer exists. Counted, never read. |
| Insertion | synthetic `paste` event | `execCommand('insertText')` returned `false` on the live page; paste is handled by ProseMirror without keyboard focus. |
| Clearing own text | synthetic `Ctrl+A`, `Backspace` keydown | Handled by ProseMirror's keymap without focus. |
Older markers are kept as fallbacks and covered by a "legacy markup" e2e test.

## Pre-configured agents
`config/agents.seed.json` lists agents created on first start (each seed applied once; removing the agent does not re-create it). Phase 01 ships the *DRVO Test Agent* (Project *DRVO Agent Control*, Environment *Test*) bound to the dedicated non-production test conversation. When a tab with that conversation opens, the binding attaches automatically (event-driven via `tabs.onUpdated`).

## Compliance notes
The OpenAI Terms of Use prohibit automatically or programmatically extracting data or Output, circumventing rate limits or protective measures, and reverse engineering. This design:
- reads assistant output ONLY through the bounded `capture` mode (last reply, full text under a safety bound, after a verified completed cycle, operator-enabled Auto Pilot); all other verification uses only counts and composer state;
- uses no private APIs; it types into the visible composer and clicks the visible send button once;
- enforces single live submissions with a 30 s per-agent minimum interval; per-send confirmation can be the operator tick, the operator-enabled auto-confirm setting, an explicit Auto Continue Start, or an enabled Auto Pilot send;
- stops on signed-out, usage-limit and conversation-limit states and does not try to get around them.

Whether automated input into ChatGPT's web UI is permitted for a given account is ultimately governed by OpenAI's terms and the user's own judgment. Live mode is therefore **off by default**; per-send confirmation defaults to the operator-enabled auto-confirm setting and can be narrowed to the explicit tick in Settings.

## Adapters
| Adapter | Status | Notes |
|---|---|---|
| Chrome extension (`chrome.scripting`, isolated world) | **Primary**, implemented | Full chain: registry → binding → policy → probe → armed/Stop → single submit → verification. The operator's Send click in the panel is the human approval. |
| External page-script adapter (Claude in Chrome) | Used for the 2026-12-09 live acceptance run | **Operator-only verification path that bypasses the extension's gates.** It doesn't apply the live toggle, confirmation, 30 s interval or review gate; its only guards are an in-page engine identity check (SHA-256), an exact conversation path, and a run-once flag that resets on page reload. `tools/live-harness.mjs` builds the snippet reproducibly from the engine source, which is plain ASCII so any text transport preserves it byte-for-byte. Use it on Test conversations only, with explicit authorization per message. |

Install and interaction routes considered when the extension couldn't be loaded by an agent:
- **`--load-extension` flag:** ignored by branded Chrome since v137.
- **Chrome remote debugging (CDP) on the user's profile:** Chrome 136+ refuses it on the default profile, and it needs a relaunch, which would risk the session. Rejected.
- **Enterprise policy force-install:** needs admin registry writes and a hosted CRX. Not available, and too invasive.
- **`externally_connectable` / page-to-extension bridge:** would let web pages trigger sends, weakening the security boundary. Rejected.
- **Desktop control clicks in Chrome:** browsers are view-only by design.

Conclusion: keep the extension as the product architecture. Use the external page-script adapter only for verification runs.

## Adapter capability model
`src/adapters/capabilities.js` declares, for each adapter, every capability as `yes | limited | no | not-implemented`, along with its approval requirement (`none | per-send | operator`). There are three categories:
- **Chrome ChatGPT Adapter** (`chrome-chatgpt`): association, per-send-approved submission and checkpoints are available. Bounded bounded last-reply capture for Auto Pilot is supported; task context and autonomous execution are **not supported**.
- **Local Mock Adapter**: `mock-page` (real engine against local mock tabs) and `mock-virtual` (in-process agents). Everything is supported, simulation only.
- **Official API Adapter** (`official-api`): an interface only, with every capability *not implemented*. `OfficialApiAdapter` methods reject with `official-api-not-configured`.

Consumers read only these declarations:
- `policy.canOrchestrate` / `canReadResponseText` (`supports(...)`);
- the workspace capability matrix (`capabilityCell`, which never labels an unsupported capability as available);
- the orchestration agent picker (agents whose adapter declares autonomous execution);
- the service worker's orchestration setup.

See INTEGRATION_READINESS.md §2 for the matrix.

## Orchestration engine (Phase 01 notes — superseded by the Phase 02 overview above)
`src/orchestrator/orchestrator.js` is a pure module with no `chrome.*` or DOM access.
- **Projects, roles, routing:** projects hold executor and supervisor agents. Each agent has an `adapterId`, and a `RoutingTransport` sends each agent to its adapter's transport (only simulated transports exist).
- **Dependencies:** `dependsOn` refers to *root* tasks. A dependency is satisfied when its latest rework round is completed and, if supervised, approved. If a dependency is failed, rejected or blocked, the dependent becomes **blocked**; it recovers automatically when the dependency recovers.
- **Approvals:** `requiresApproval` tasks wait in **awaiting-approval** until the operator approves them. Pending approvals also list needs-review tasks.
- **Context checkpoints:** each agent keeps a bounded record of accepted work. When a conversation is full (`conversation-limit`, detected before sending), the task is blocked and the agent paused. `restoreContext` (automatic for mock adapters that can create a replacement; operator-driven otherwise) sends the checkpoint to a replacement conversation **first**, moves pending work there, and retires the old agent.
- **Verified progress:** only checklist items of accepted roots count. Unreviewed or rejected work counts 0.
- **Controls:** global pause, resume and stop; per-project pause and resume; per-session pause and resume; `purge('demo-')` deletes the clearly marked demo.
- **Sessions:** one per agent. Each session has a FIFO queue and at most one task in flight, and sessions run concurrently up to `maxConcurrent`.
- **Tasks:** carry an idempotency key and a checklist, and move through `queued → dispatching → awaiting-response → completed | failed | needs-review | cancelled`.
- **Checkpoints:** a checkpoint is saved after every transition, and **before** every dispatch. `restore()` turns interrupted tasks into *needs-review* and never re-dispatches them. A restored run starts paused.
- **Retries:** only for failures that happened before anything was sent, with bounded attempts and backoff. A per-session safety cut-off counts terminal failures and pauses the session.
- **Supervisor:** a supervisor agent reviews completed work. Its answer is `APPROVED` or `REWORK: …`; rework rounds are bounded.
- **Safe stops:** operator stop, dispatch budget, deadline, a usage-limit response (pauses that session), and any unknown outcome (stops the run).
- **Transports:** `SimulatedTransport` is in-process; `MockPageTransport` drives the *real* command engine against **local mock tabs only**. The orchestrator refuses any transport without `simulated === true`, `LIVE_ORCHESTRATION_ENABLED = false`, and `policy.canOrchestrate()` / `canReadResponseText()` allow only `mock` targets, so live ChatGPT agents are refused in both the service worker and the transport.
- **UI:** the workspace window's Orchestration card provides run setup, queue, start, pause, resume and stop, per-session pause and resume, and operator review resolution.

## Build channel
`src/build-info.js` exports `CHANNEL`: `'dev'` in the repository and `'release'` in the built release. In the release:
- the local mock target is not classified;
- the mock-page route doesn't exist;
- the mock-page capability is reported unavailable;
- the manifest carries no `127.0.0.1`/`localhost` permissions.

Permissions are `sidePanel`, `storage` and `scripting`; `tabs` was removed. Chrome therefore hides the URLs of tabs DRVO has no site access to, and such a bound tab is reported as `permission-denied`.

## Release and startup
- `npm run build:release` produces `build/DRVO-Agent-Control-<version>/`, the folder to *Load unpacked* for development. The production `release/` store is written only by verified signed packages (updater staging and rollback), so local builds and approved releases never share a version folder. It contains only `manifest.json`, `src`, `icons`, `config`, `desktop` and `INSTALL.txt`; tests, tools and docs are excluded, and the build fails if any slip in.
- **Startup:** both scripts share `desktop\find-chrome.cmd`, which looks in the standard paths, then the App Paths registry; an optional `desktop\chrome-profile.txt` becomes a quoted `--profile-directory`. `desktop\DRVO-Workspace.cmd` starts Chrome normally if it isn't running, waits about 4 s, then passes only `--app=chrome-extension://<fixed id>/src/ui/sidepanel.html?view=workspace`. Chrome's process singleton hands that to the running browser, so the window opens in the **existing** profile. This sequence was replayed in an isolated headed Chromium (release check). The cold-start variant without a running browser showed an extension-not-yet-loaded error page there, which is why the launcher starts Chrome first.

## Extension points (not implemented)
- `BrowserAdapter` → Native Messaging desktop controller or other browsers.
- `TARGETS` in policy.js → additional conversation hosts.
- The engine's `submit()` is the single entry point a future orchestrator would call, subject to the same guard.

## Fast signed-release discovery (v0.4.6 candidate)
The existing visible Agents header checks every 60 seconds and on visibility change (hidden windows skip checks). The local paired GET can request refresh explicitly from the in-window dialog; backend requests are coalesced, cache age is 45 seconds normally and 10 seconds for explicit refresh, and failed calls are throttled. The existing background Bridge/Workspace automatic installation interval remains 15 minutes. Discovery is not signing, publication or automatic installation; maintenance holds, signed catalog verification, schema compatibility and rollback remain unchanged. A newly published update is normally visible on the next successful check, not guaranteed real-time push. No new permissions or dependencies.

## Operator-initiated saved conversation recovery (v0.4.7)
Show conversation opens or focuses the exact stored conversation in a normal Chrome window, reusing pending or existing matching tabs and coalescing concurrent clicks. No polling, automatic opening on startup or closure, navigation of unrelated tabs, or message submissions. Recovery validates saved target and conversation identity and uses existing permissions. A disconnected Start first recovers the tab, then requires another explicit Start when connected. Existing Auto Continue policy and submission engine are unchanged. Completion events reconcile the binding and readiness observer.

## Project chat supervision — manual handoff guard (PR #34)
The operator-recorded manual send acknowledgement is accepted only while the exact assigned step is awaiting the operator. It cannot complete an engine-owned in-flight send. For structured work/review missions, both the engine send and manual acknowledgement revalidate the worker/supervisor's visible ChatGPT project paths (saved binding fallback); a known mismatch is refused before any state transition. The step identity and status are rechecked after the asynchronous binding lookup, and the accepted manual record is flushed before returning. Unknown URL membership stays unconfirmed. Already-sent reports remain importable through the existing identity-checked packet path; no messages or replies are read automatically. No new permissions, dependencies or persistence keys.

## Explicit next-chat handoff (PR #34)
`Import & open next` records the operator-pasted packet, resolves the next unit of the same mission, and stages its exact prepared instruction before focusing the saved chat. If an otherwise eligible queued recipient is disconnected, it may recover that saved chat; the availability event resumes preparation and the mission card offers explicit loading if Chrome is still connecting. No auto-send, reply extraction, additional permission, polling, or dependency is introduced. Existing drafts are protected even for manual instruction loads; changing agents clears the exact tracked instruction before losing its task association. Existing holds and per-send approval remain in force.

## Shared project memory — derived mission context
Structured work and review instructions can include up to three completed supervisor-reviewed missions from the exact same DRVO project. Explicit dependencies have priority, followed by recent eligible mission roots. Each entry contains bounded scope, title and up to three verified criteria plus the total count. Historical review is not independent evidence, does not grant credit to a new mission, and cannot override the current owner contract. Previously verified criteria in the current mission are also identified in work instructions. These are optional whole sections under the existing 4000-character command budget; omitted context is disclosed. Memory is derived from the existing task checkpoint on preparation, with no new storage keys, background process, API or dependency. It is not a synchronized transcript or a guarantee that all historical work is still valid.

## Supervision loop guard — evidence-aware comparison
The existing per-mission supervisionProgress checkpoint stores a versioned canonical comparison of the latest reviewed worker report, verified criterion IDs, reviewed criterion IDs, references, reported tests and any independent commit/workflow observation. Whitespace and reference/test ordering alone do not count as new progress. Repeated rejected claims with equivalent evidence in distinct work rounds can trigger STOP_LOOP, without granting acceptance credit. New evidence or newly verified criteria prevent this exact-repeat guard from stopping legitimate corrections; bounded continuation/rework limits still apply. This is a conservative structural comparison, not semantic detection of every possible repeated action. A prior-version fingerprint is replaced on the next review; no migration, new storage key, transport or dependency is required.

## Supervisor team overview in Agents
The existing supervisor card derives team membership from same-project default links and explicitly assigned supervised mission roots. Non-cancelled mission counts include active and accepted history; held is a subset of active (paused, blocked, needs-review, approval or rework-limit). Aggregate progress uses only the existing verified acceptance-criterion counters, not message counts or independent verification claims. Worker rows show one representative active mission, with held work prioritized, existing next-action text and the last supervisor decision. Eight rows are shown with an overflow count; existing Agents and Projects & tasks remain the full management views. The same derived mission list is reused for card rendering and the overview. No new persisted state, polling, permission, service or automatic submission.

## Multi-worker mission coordination in Agents
New supervised missions can declare existing same-project prerequisites and exact shared write-resource identifiers. The existing scheduler waits for prerequisite acceptance and serializes registered active work with matching resource identifiers, including shared infrastructure across projects. Unknown work-send outcomes retain the resource lock until resolved, even across cancellation or restoration; unresolved work steps are not compacted. The ordinary lock ends when a work result is recorded, not when a supervisor later approves it; use explicit dependencies to require approval before subsequent work. This is a cooperative orchestration lock, not a lock on an external repository, database, or manually initiated action. No new scheduler, API, persistence key or service.

## Supervisor Inbox — explicit report routing
The existing import dialog is also available from a supervisor card. The operator copies and pastes one structured worker report or supervisor decision. A bounded decoder identifies its unit, then the orchestrator checks the supervisor's exact project, root assignment, unit kind and assigned agent before using the existing full packet validator. Only an outstanding result can be accepted; duplicates and foreign assignments are refused. Import & open next reuses the existing handoff and draft protection. No clipboard reading, automatic reply extraction, unattended sends, new persistence key, or private API. Project memory is contextual and is not a guaranteed message delivery transport.

## Project cockpit (v0.5.9 candidate)
The extension Workspace adds a derived project dashboard, exact visible ChatGPT Project discovery, explicit team setup, supervisor inbox shortcuts and a project task board. Existing service-worker actions and orchestration snapshot remain the sole source of writes and task truth. No automatic assignment, response extraction or sending. Interrupted setup retains created records for explicit completion.

Project forms keep unsaved task and communication drafts scoped to their selected project for the lifetime of the workspace window. During save the form is inert; errors preserve the draft. Workspace rendering ignores unrelated log changes using existing snapshot references. No new persistence or polling.

## v0.6.0 — Project-first onboarding
Focused Projects, Agents, Attention and Project detail pages use existing state; Advanced retains the old controls. The two-step setup creates an empty DRVO project, prepares optional manual startup text, and connects an explicitly selected saved ChatGPT project chat as supervisor, then workers. Real ChatGPT project creation and initial messages remain operator actions. The binding handler rejects stale selected URLs, cross-project assignments and incompatible teams. No new engine, dependency, private API or automatic send. Goal and planned worker names are window-only; existing project/team records are durable.

## Workflow P0 — supervisor-first planning contract
Reuse the existing group/plan/work/review engine rather than adding a second workflow store. Structured mission plans are validated as a whole before any child creation or shared project knowledge mutation: bounded steps, unique identifiers, explicit criteria, valid acyclic dependencies, bounded resources. Invalid simulated plans fail without dispatching workers; invalid operator plan results are rejected before import. This is an isolated planning foundation, not live transport support. Existing Chrome conversations remain operator-mediated. Do not advertise automatic communication until supported bidirectional transport and real end-to-end evidence exist.

## Workflow P0 — durable SQL read model
The existing orchestrator checkpoint remains execution authority; the existing authenticated outbox mirrors it to SQL. Preserve structured mission contract, per-round worker report, supervisor decision, and provenance in work.Tasks.Data (existing JSON column). Do not store a duplicate raw response or prepared prompt in this projection. The snapshot debounce accumulates dirty agent/settings/orchestrator categories in fixed dependency order with one bounded delay, instead of losing earlier categories when a later storage event arrives. No schema change or new service. This is not automatic ChatGPT response ingestion, not a fully recoverable SQL scheduler, and does not resolve the pre-existing outbox bounded-drop policy.

## Workflow P0 — bounded sync safety
Keep one existing FIFO outbox. At capacity only disposable non-audit observations outside the potentially in-flight batch may be evicted. Durable records that reach the retry bound remain pending and block ordered sync; they are not discarded, and periodic retries stop until another enqueue or explicit flush. Reject malformed backend receipts. A capacity/write refusal records a bounded persistent warning without copying message content; the warning is not itself a recovery copy and remains visible in Settings. Existing callers are best-effort, so new records can still be refused at capacity or storage failure; this is not a transactional guarantee for future workflow transport. No schema change, additional service, or change to live send permissions.

## Workflow setup — registered single pair
A focused setup form selects a supervisor and a worker from registered same-project identities, including closed tabs or exact registered links. It prepares an existing orchestrator group with a supervisor-owned plan and a bounded owner objective/strategy. No new scheduler, state key, schema or runtime dependency. The service worker validates roles, project paths and existing active missions, serializes preparation with mission commands and does not send or resume global work. The overview renders verified criteria from the existing group and links to its next step. The Chrome adapter remains operator-mediated; unregistered URL creation and autonomous communication are not implemented by this slice.

## Workflow next action
The compact workflow card derives one action from authoritative engine state, prioritizes outstanding sends/results over queued siblings, identifies global/project/mission pauses, and shows failed plans as blocked. Review-and-send opens an immutable destination/message preview and requires an explicit per-message click, with existing live permissions and the original send handler. It neither loads nor overwrites the controller draft. Global resume stays explicit and separate because it affects other projects. No automatic response capture or unattended live send is introduced.

## Workflow scoped lifecycle
A structured group can be paused using its existing missionPaused field. Child units inherit the parent hold without overwriting their individual holds; newly created children and review rounds inherit it automatically. Preparation and dispatch gates consult the same hold, and already sent results remain recordable. The card offers scoped pause/resume and explicit stop confirmation. Stopping cancels unsent units and requests cancellation of a still-armed send; it cannot recall submitted work. Global run and other projects are unchanged. No new transport or data store.

## Unified plan packet
New wf- groups use the existing supervision packet envelope for supervisor-plan, worker-result and supervisor-decision. Validate full project/root/unit/agent/round/version identity and the complete bounded plan before mutation; reject stale, wrong-agent and duplicate results. Reuse a pure mission-plan validator with no new dependency. Legacy groups retain plain-line plan recording. The source remains explicitly operator-provided; this is a transport-neutral protocol improvement, not automatic ChatGPT output access.

Workflow packet import from Agents uses the same immutable plan instruction as the focused card. After a new workflow packet is recorded, the next action stays on its workflow card rather than transferring the instruction to the legacy command controller. An independently paused child exposes a child-scoped resume action without releasing its parent or other holds.

### Supervision packet length diagnostics (0.6.3 candidate)
The existing packet protocol advertises its bounded text fields in the prepared instructions. A length rejection identifies the field, actual trimmed length and limit without including private reply contents. The original captured reply remains stored; truncated captures never enter result validation. A corrected new turn is processed through the existing identity-bound path, not by resending work. Automatic generation of correction requests is not included.

### Expanded bounded mission envelope (v0.6.3 candidate)
Validated supervision packets allow up to 100,000 UTF-16 code units total; field limits are shared in mission-limits. Current-round report and decision fields retain validated values. Review preparation includes the complete current-round structured evidence, with a scoped 120,000-character command limit for exact prepared mission units only. Other commands and Auto Continue keep their original 4,000 limit. Mandatory overflow remains a hold, not silent truncation; optional history is explicitly omitted if necessary. Criterion evidence previews reference the source unit instead of duplicating large reports. Auto Pilot can revalidate an already persisted exact matching pending reply once per service-worker lifetime, without resending work; identity/schema/mission gates remain authoritative. Reply writes are serialized. Live large-paste reliability, size-aware context segmentation, automatic correction of malformed packets and storage capacity handling remain unverified or open.

### Conservative packet recovery and reply cache (0.6.3 candidate)
Auto Pilot may remove trailing JSON commas outside quoted values, then must pass the original strict identity/schema/evidence validation. It never fabricates missing fields or repairs truncated payloads. Original reply text remains unchanged. Captured replies are queued before result processing; receipt-confirmed redundant terminal-unit copies may be pruned (two recent per agent retained), never unsynced or unresolved records. Existing records without receipts are conservatively retained. Sync batches are limited by event count and a 4 MiB target (single larger event still sent). Historical context is packed by record; required current evidence is not clipped. Multi-message live segmentation and real large-paste verification remain open.

Redundant receipt-confirmed cache entries additionally share a 1 MiB global budget; active/unconfirmed records are never evicted to meet that budget. Captured turn identities are immutable. Browser fixtures exercise a 120,000-character exact paste and attachment-conversion refusal; live host behavior is not inferred from fixtures.

### v0.6.5 candidate — shared send readiness
Auto Pilot uses a fresh readiness sample before entering the existing guarded engine. A draft or active response waits for readiness events; it does not consume a send attempt or repeatedly paste. A prepared mission waits for complete multiline insertion (bounded DOM observation) before the same single-click path. The ordinary Auto Continue path is unchanged. Previously existing drafts and unknown outcomes are not adopted or retried. Exhausted transient retries remain held until explicit re-enable. The UI distinguishes accepted packets with incomplete work from validation failures.

### v0.6.6 candidate — single-line Auto Pilot transport
The internal Auto Pilot prepared-mission submission flag replaces CR/LF line separators with spaces immediately before the existing page paste. The persisted prepared text, packet identity, command association, JSON escapes and other characters remain intact; manual and Auto Continue sends retain their original text. The page still verifies the complete normalized transport text, never overwrites drafts, and clicks only once. Mismatch diagnostics expose normalized lengths, not message content.

### v0.6.7 candidate — simple Auto Pilot send
Per owner request, Auto Pilot's internal prepared single-line mission path no longer compares the inserted text character-for-character with the original instruction. It waits for a nonempty composer with at least 95% of the original normalized length (coarse truncation guard), settles 350ms, and requires the resulting draft to remain unchanged until the one verified click. Trusted edits stop the attempt. This deliberately accepts small text transformations, not an integrity guarantee. Manual and Auto Continue paths retain strict comparison. Existing draft, binding, live policy, rate limit and unknown-outcome protections remain.

### Agent Loop (v0.6.9 candidate)
A separate two-link UI starts one explicitly authorized pair. The relay reuses the guarded engine, readiness monitor and bounded last-reply capture/SQL outbox. A verified send and observed generation followed by stable READY are required for capture; replies are forwarded without flattening or packet parsing. Stop, supervisor DRVO_DONE, existing Auto Continue maximum-cycle envelope and normal safety gates bound the run. No new response timeout or polling. Session checkpoints resume only known waiting phases; interrupted send/capture stops for review. Existing workflow ownership is exclusive. No new backend, dependency or task model.

Agent Loop correlation uses the opaque new user-turn identity returned by the existing verified submit. Capture refuses an absent/superseded user turn, an assistant reply before that turn, an empty latest reply, or missing assistant identity; no fallback to old text. Legacy Auto Pilot capture and Auto Continue submission semantics stay unchanged.

### Agent Loop long paste (v0.6.10 candidate)
Agent Loop alone opts into relayPaste: send the unchanged text through the existing paste pipeline, accept the newly created nonempty draft (text, text card or attachment), and verify one submission by cleared draft and a new user turn. Existing drafts, trusted user edits, wrong conversations and uncertain outcomes remain protected. No length/equality check for the new relay draft; opaque host representations cannot be independently checked for full text integrity. Ordinary sends and Auto Continue retain their original comparison. No workflow or database change.

### Agent Loop Send readiness (v0.6.11 candidate)
Supersedes v0.6.10 relay draft detection for the send decision. Agent Loop checks the composer is initially empty and Send is not already enabled, pastes the original command once, and waits for the composer-local Send to become enabled (excluding idle/stop). No content or length detector is required for the relay click; no second insertion fallback. Existing path, user-edit, live policy and single-click guards remain. Verification requires a cleared draft, Send no longer available and a new user turn. Unknown outcomes never retry. Legacy and Auto Continue insertion checks are unchanged. The host representation's content integrity is not independently verified.

### Agent Loop delayed reply capture (v0.6.12 candidate)
The existing send decision remains unchanged. Relay verification prefers the new stable UI turn key when available, and capture matches the verified user marker by message ID or turn key. Capture checks only the latest assistant response after the verified user turn. One bounded DOM-mutation wait handles delayed rendering; temporary absence returns to waiting-response and logs the actual reason. Existing readiness observer hints now also reflect idle latest-turn metadata (no reply text) so remounts can wake a waiting relay. No recurring timer, no resend, no fallback to older replies. A truly missing anchor remains pending until the UI exposes it; superseded visible anchors stop. Auto Pilot's legacy capture remains unchanged.

### Agent Loop identity-churn recovery (v0.6.22 candidate)
Readiness samples also carry the latest assistant turn's bounded opaque identity/aliases (no reply text). Relay manual-turn detection reconciles user marker re-identification while that assistant identity is unchanged, and logs `relay.manual-turn` only after a genuinely new reply is captured, preventing duplicate manual-turn events. Re-capturing a reply whose turn key was already stored or handled remains blocked from duplicate forwarding/storage, but returns the lane to idle or its queued work instead of stopping the Agent Loop. OpenCode duplicate job receipts follow the same non-terminal dedupe rule. No new timer, permission, dependency or backend change.

### v0.6.13 — Restart & Apply restores Workspace
The existing explicit, idle, verified reload writes a one-shot reopen intent into deployPending before chrome.runtime.reload. The new worker's existing deployment-health path consumes deployPending, verifies the target files and restored storage/engine, then opens the same-profile Workspace with the existing Chrome windows API (focus existing own context, otherwise one popup). No new permission, process, service, timer or backend change. Explicit intents expire after ten minutes; the one-time 0.6.12 to 0.6.13 migration uses the matching old maintenance hold. No open on failed health; fallback remains the normal toolbar. Browser launch and user-data directory are unchanged.

### Automatic extension update (v0.6.14 candidate)
Reuses the existing signed update notice, local fixed update job, maintenance hold, disk verification, and Workspace reopening from v0.6.13. Idle-only startup/browser-event and visible UI checks can install newer packages and reload after the same target is verified. No new permission, dependency, signer or service. Duplicate/uncertain jobs are not replayed; manual rollback disables automatic updates. Existing live-send policy is unchanged. Local Windows backend and VPS updates remain separate.

### Multi-worker Agent Loop (engine phase)
The existing relay owns one supervisor and an arbitrary nonempty worker array. Each registered ID retains its exact conversation binding, FIFO queue, in-flight correlation, timer and independent phase. I/O is concurrent across lanes, not within one conversation; checkpoint writes are serialized. The supervisor receives worker-tagged reports in FIFO capture order and can reassign any worker through a small JSON array of workerId/text entries (DRVO_WAIT or DRVO_DONE); one worker keeps the legacy raw text exchange. Completion does not discard outstanding reports. Uncertain sends/captures block the affected lane without retry, while other lanes continue. Captured replies are checkpointed before idempotent reply storage and routing, which commits queue changes in one snapshot. The new local agentLoop.v2 checkpoint migrates the former session key and retains known pending work across browser restarts, subject to existing live/binding gates. Existing UI remains single-worker; the relayStart handler accepts workerUrls as well as legacy workerUrl. No dependency, backend or Auto Continue changes, and no new round cap.

### Supervisor Communication Protocol
The Agent Loop kickoff announces the roster and JSON dispatch, status, wait and request_workers actions, plus DRVO_DONE. Legacy array and single-worker raw-text dispatch remain supported. Structured commands are interpreted only for verified Supervisor replies. Worker text is forwarded verbatim with its stable ID prefix in protocol mode. Invalid JSON commands produce a protocol error on the existing Supervisor FIFO, not a team stop. Plain conversation in protocol mode is ignored as a command. Requests persist in workerRequests and are exposed by relayStatus; relayAddWorkers registers compatible existing conversation links and announces their IDs, satisfying requested counts. relaySupervisorMessage queues owner instructions through the same guarded send. No UI changes. Existing direct drafts are respected; a manually superseded Supervisor turn is not scraped or replayed, and queued reports remain. Interrupted capture with a known verified anchor may resume; unknown sends without proof retain the existing review behavior. No new dependencies or polling.

Interrupted relay sends can now recover only an exact attempt-ID receipt already verified by the existing engine and stored in its bounded activity log, with unchanged identity and no review flag. Recovery resumes the known user-turn anchor, never sends again. Missing evidence and existing unknown-outcome review remain blocked; no user-turn text scraping or review bypass.

### Relay runtime integration
During a running relay, readiness sampling requests only the Supervisor's opaque latest user-turn identity, never user-message contents. The verified baseline allows a new manual turn to take precedence over queued results; only its latest completed assistant reply is captured and interpreted. A persisted verified anchor may be captured after Chrome restarts, even if generation finished while offline. Closed tabs are reopened by exact conversation identity through the existing recovery adapter, in the background, with per-peer deduplication and no replay of pending uncertain submissions. Exact verified attempt receipts are consulted for uncertain sends; without proof the lane remains blocked. Oversize replies retain their truncated marker and original character count and explicitly notify the supervisor, never dispatch a partial reply as complete. Existing capture/storage limits remain in force.

### Native OpenCode CLI workers

OpenCode workers use the existing Agent Loop relay and supervisor protocol as synthetic lanes (`type`/`targetId` `opencode`, generated `opencode:<uuid>` conversation ids) rather than registry agents or a second task engine. The ChatGPT Supervisor and ChatGPT/OpenCode workers can share one run; the UI persists each row's type, selected project directory and returned session id in `agentLoop.links.workers` and still reads the legacy `workerUrls` shape. Each OpenCode row has a project-directory field plus a Browse action backed by the backend folder picker; each row keeps a stable Worker id. Changing the directory or type clears the stored session id and Worker id so a session can never cross projects. Subsequent tasks assigned to the same worker pass its persisted session id through `--session` until the operator changes that worker.

The paired extension calls the existing local Windows backend: `POST /opencode/pick-directory` (optional starting directory, returns an existing absolute directory path or cancelled), `POST /opencode/jobs` (UUID attempt id, prompt, model, selected `projectDir`, stable `workerId`, optional `sessionId`; default `opencode/deepseek-v4.1-flash-free`), `GET /opencode/jobs/:id` with optional bounded `?wait=`, and `POST /opencode/jobs/:id/cancel`. Routes are authenticated for the `ext` role only. The backend persists one durable JSON receipt per job under `%LOCALAPPDATA%\DRVO\opencode\jobs`, stores only a prompt hash, and spawns `opencode run --format json --model ...`. Each Worker gets one stable isolated git worktree at `%LOCALAPPDATA%\DRVO\opencode\worktrees\<workerId>` on branch `drvo/worker-<workerId>` (created from the project `HEAD`; a non-git project fails explicitly). The same worktree and branch are reused across tasks and backend restarts; dirty files and unpublished commits are preserved and worktrees are never force-removed. Worker and session identifiers stay bound to one project directory: the backend rejects reuse with a different project. The shared durable CLI job lifecycle lives in `cli-jobs.ts`; `opencode.ts` supplies only the executable, arguments, JSON-event parser and validation patterns so additional CLI providers can reuse it. JSON-line events supply the complete reply, session id, token usage and cost; rate-limit/quota/429 error events or stderr terminate and persist the job as failed with `opencode-rate-limited`, never retried and never switched to another model. Attempt id equals backend job id, so duplicate starts return the same job and terminal outcomes are never respawned. Restarts mark unfinished jobs `interrupted`; the relay recovers a persisted send by exact attempt id only, and blocks without resending when no receipt exists. Cancellation kills the CLI process tree; a cancelled or late reply is never forwarded. Complete OpenCode replies are persisted in the backend job receipt and relay checkpoint metadata (including `lastJob`/`sessionId`) rather than queued as synthetic SQL replies.

### Multi-worker Agent Loop interface integration
The Agent Loop page uses the existing relayStatus, relayStart, relayAddWorkers and relayStop handlers. It persists only the configured links in agentLoop.links, reads live lane states from the durable agentLoop.v2 checkpoint, allows adding workers while running, and shows Supervisor requests. Active links remain locked to their registered conversations. The PR #60 engine, exact-binding reconnect, verified anchors and unknown-outcome handling are retained. No new dependencies or polling in the extension.

### Selectable Supervisor and CLI-led teams (v0.7.3)

The Agent Loop Supervisor is no longer limited to a chat URL. The Supervisor row uses the same type selector as workers: ChatGPT, Freebuff, OpenCode, Kilo or Claude. Chat Supervisors keep the existing conversation URL and exact-binding rules. CLI Supervisors use the shared durable CLI lifecycle (`/<provider>/jobs`, pick-directory, cancellation, recovery, per-Worker worktree and resumed session) with a project directory and model, and the task/links model stores `supervisor: { type, projectDir, model, ... }` while keeping the legacy `supervisorUrl` field for older tasks and rollback copies. A CLI Supervisor can dispatch to chat and CLI workers, and a chat Supervisor can dispatch to CLI workers; adapter compatibility and distinct conversation/identity checks still apply per peer. The pre-flight chat project-pair rule applies only when both Supervisor and Worker are live chats. The project directory of a CLI Supervisor is reserved in task conflict keys, exactly like a CLI Worker project directory.

### Claude Code CLI Worker

The shared CLI lifecycle also runs a Claude Code CLI provider (`claude.ts`) beside OpenCode and Kilo, with `POST/GET /claude/jobs`, `/claude/pick-directory` and the same durable receipts, cancellation, restart, rate-limit and per-Worker stable worktree/branch rules. It runs the installed `claude` executable with `-p --output-format stream-json --verbose --model <model> --permission-mode bypassPermissions`, resumes with `--resume <session-id>` and sends the prompt over stdin. The default model alias is `sonnet`; each row stores an explicit model alias or full name. Authentication is the operator's existing Claude Code CLI login (Claude Pro/Max subscription or API key); DRVO stores no Claude credentials and only requires that the CLI is installed and signed in on the Windows node. Because permissions are bypassed inside the isolated worker worktree, the worker can edit files and run tests without interactive prompts. A rate-limited or failed Claude worker becomes blocked without retry or paid fallback. The UI note tells the operator that Claude uses their own subscription usage.

### Kilo CLI Worker and safe worktree cleanup

The shared CLI lifecycle also runs an optional Kilo CLI provider (`kilo.ts`) beside OpenCode, with `POST/GET /kilo/jobs`, `/kilo/pick-directory` and the same durable receipts, cancellation, restart and per-Worker stable worktree/branch rules. The default model is `kilo/upstage/solar-mini-4-5-free`; each row stores an explicit model, and Kilo CLI telemetry is off. Free models may log prompts, so the UI warns to use non-sensitive data only. ChatGPT, OpenCode and Kilo workers share one Supervisor team; a rate-limited or failed CLI worker becomes blocked without retry or paid fallback, and permitted work can be reassigned to another worker. `POST /<provider>/worktrees/cleanup` removes only unused clean worker worktrees whose branch has no commits missing from the project HEAD; dirty files, untracked files, unpublished commits and active jobs are never removed, and removal is never forced.

### Backend automatic update activation

The updater keeps a staged windows-backend pending while /health reports another version or runtime commit. Windows backend is selectable for unattended updates with the same signed catalog and schema gate. After staging, the backend runs the existing start.ps1 startup path in a detached helper after exit; start.ps1 delegates to the signed updater entry, which verifies the selected runtime commit or uses the recorded rollback. Staging retries transient Windows rename locks.

### Local updater request serialization (v0.6.20)
The Windows backend serializes updater discovery, automatic runs, manual install/rollback and paired extension jobs in one bounded FIFO (four outstanding commands, including the running command). Discovery retains its existing shared promise/cache. A failure releases the queue; excess requests fail explicitly with `update-queue-full`. The updater's cross-process lock, signed package verification, component allowlist, Chrome idle confirmation and rollback rules remain authoritative. The paired extension job still accepts one job identity at a time without automatic replay.

### Relay turn identity reconciliation (v0.6.21)
Relay readiness and verified sends carry bounded opaque turn aliases. The relay retains up to 64 previously observed opaque user-turn IDs per lane, reconciles aliases of the current user turn, ignores previously observed historical turns, and resamples a potentially changed Supervisor turn before treating it as operator input. Reply fingerprints and verified-send/unknown-outcome guards remain unchanged. No transcript text is added to readiness or identity history.

### Signed Node backend recovery (v0.6.21)
The Windows recovery task no longer launches a PowerShell script. It runs `tools/updater-entry.mjs recover-backend windows-backend` with Node through the existing quiet launcher. The bootstrap verifies the selected `windows-bridge` package against the signed update catalog and runs the recovery code from that verified package. `tools/backend-recovery.mjs` keeps the existing health, update-lock, occupied-port and selected-runtime policy, writes the same bounded watchdog status, serializes startup with a per-port lock and only rolls back during manual start. `start.ps1` and `watchdog.ps1` delegate to the same signed entry when they are run manually. No `-ExecutionPolicy Bypass` is added and machine or user execution policy is not changed. `autostart.ps1 -Action install` upgrades an owned legacy PowerShell recovery task to the Node action.

### Multi-task Agent Loops (v0.7.0)

The existing relay engine is reused unchanged as one instance per task by `src/lib/agent-tasks.js`. Each task has a persistent ID, its own Supervisor, workers, FIFO queues, conversation bindings, checkpoint (`agentLoop.run.<taskId>`), bounded activity log (100 entries) and configuration in `agentLoop.tasks.v1`: name, business (DRVO Tech, Cut Salon, Creative Marketing, Hawai, Personal or a custom name), priority (Low/Normal/High), notes and links. The former single `agentLoop.v2` run and `agentLoop.links` configuration migrate into a default task without deleting the old keys; legacy relay handlers keep working on that task.

Start, Pause, Resume and Stop act on one task only. Pause cancels pending timers and blocks new sends/captures without discarding queues; Resume continues from the persisted state. Workers can be added while a task runs. The manager rejects starting a task with a conversation or local CLI project directory already used by another active task. One task failing never stops another. On service-worker or Chrome restart, tasks, notes, paused state and pending responses are restored from the durable checkpoints; verified sends are never replayed.

Transient page conditions (`composer-not-found`, `idle-control-missing`, `url-changed`, `network-offline`, observer loss, tab disconnection and similar) now retry with bounded backoff and reconnect the saved conversation before marking a lane for review. Permanent failures (usage limit, signed-out, needs-review, draft) and explicit stops stay terminal. Temporary retries never resend a verified message. `reply-already-captured` keeps the lane alive.

The dashboard (`src/ui/agent-loops.html`) provides New Task, All Tasks, Running, Paused, Completed and Needs Attention tabs, search, business filter and cards with name, business, priority, status, worker count, current activity, last activity, elapsed time and Open/Start/Pause/Resume/Stop actions. Task details (`src/ui/agent-loop.html?task=...`) reuse the existing Agent Loop interface and add task metadata, automatic notes saving, activity log, Duplicate Task and Archive Task. No new dependency, background service, database migration or polling timer is added; visible pages refresh from storage change events.

### Supervisor command extraction from decorated replies (v0.7.5, completed v0.7.6)

The Supervisor reply parser reads a JSON command even when page capture includes rendered code-block decoration (for example a language label and toolbar text before or after the JSON). It parses only the first balanced JSON object or array when the whole reply is not valid JSON. Plain prose in a multi-worker run is still treated as waiting and now writes a `relay.supervisor-not-command` activity log entry. Single-worker legacy plain-text dispatch, protocol errors and all send, confirmation, rate-limit and unknown-outcome rules are unchanged.

Live Gemini capture showed that `innerText` of the reply markdown also interleaves code-block UI labels and per-line "Copy path" buttons inside the JSON text (and omits the closing lines), so v0.7.6 switches Gemini reply capture to a DOM walk (`replyWalk` in `GEMINI_SELECTORS`): code blocks are read from their `pre code` text with UI controls skipped, while other blocks are rendered as plain paragraphs. The ChatGPT, Freebuff and mock capture paths still use `innerText`.
