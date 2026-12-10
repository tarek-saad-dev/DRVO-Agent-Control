# Final Engineering Gate — DRVO Agent Control 0.1.0

> **Historical (Phase 01 gate).** Phase 02 (v0.2.0) status, tests, review and limitations: `TEST_REPORT.md` and `INTEGRATION_READINESS.md`.

Date: 2026-12-09 · Phase 01 status: **Complete (accepted 2026-12-09).** The installed DRVO application performed one verified live send from its side panel (07:33 local; `docs/evidence/live-installed-2026-12-09.json`). Rows 1 and 3 are now *Verified and operational*; row 2 is verified for a regular conversation.

## 1. Definitions used (strict)
| Category | Meaning |
|---|---|
| **Verified and operational** | Observed working in the real environment *through the installed DRVO application* |
| **Implemented but unverified** | Code exists and passes automated tests, but hasn't been observed working in the real environment through the application |
| **Mock only** | Exists only against simulated or local mock agents |
| **Blocked by environment capabilities** | Can't be done or verified because the tools available here lack a capability. This is not a platform rule. |
| **Blocked by platform restrictions** | Prohibited or unsupported by the platform's terms or security model (OpenAI terms, Chrome security) |

## 2. Assessment of the original requirements

| # | Requirement | Classification | Evidence and reasoning |
|---|---|---|---|
| 1 | Existing authenticated Chrome profile | **Verified and operational** | Installed as an extension in the user's real signed-in profile; the side panel bound and drove the test conversation with no cookie or session access (07:33 send, `docs/evidence/live-installed-2026-12-09.json`). |
| 2 | Existing ChatGPT projects and conversations | **Verified and operational** (regular conversation); project conversations unit-tested only | The installed app bound the existing test conversation by URL and sent into it. Project conversations (`/g/<project>/c/<id>`) are matched by the same rule but have not been exercised live. |
| 3 | Automatic command submission (DRVO enters and submits; operator confirms each send) | **Verified and operational** | Through the installed panel: `submission.verified … user turns 2→3, input cleared`; message present exactly once. |
| 3b | …*unattended* submission (no per-send human confirmation) | **Mock only** | Unattended dispatch exists only for mock adapters. For ChatGPT it is disabled by design: the adapter declares autonomous execution unsupported. It is only meaningful together with #4–#7, which are blocked below. |
| 4 | Response completion detection | **Mock only** | Implemented for mock agents only. For ChatGPT, detecting *that* generation finished from UI state (the stop/send button) without reading text is technically possible but **not implemented**, because it is the first step of an unattended loop and needs your explicit approval. Detection that depends on the reply's content falls under #5. |
| 5 | Supervisor verification | **Blocked by platform restrictions** | Verifying an executor's work means programmatically reading the executor's ChatGPT reply and passing it to a supervisor conversation. OpenAI's Terms of Use prohibit automatically or programmatically extracting Output. A mock-only implementation exists (supervisor approve/rework). |
| 6 | Automatic continuation of tasks | **Blocked by platform restrictions** | Deciding the next step automatically requires the content of the previous reply (#5) and an unattended loop. Mock-only implementation exists (dependencies, queues, rework, approvals). |
| 7 | Conversation context recovery | **Blocked by platform restrictions** | Restoring context into a fresh conversation automatically requires summarising the full conversation's content, which means reading Output. Mock-only implementation exists (checkpoint → replacement conversation). A *manual* variant (the operator pastes a DRVO-held task summary) would not be blocked, but isn't built. |
| 8 | Multiple agents working concurrently | **Mock only** | Concurrent sessions, independent queues and per-project control exist and are tested against mock agents only. For ChatGPT, the engine allows parallel *operator-confirmed* sends to different conversations (unverified). Unattended concurrency depends on #4–#6. |
| 9 | Future GitHub and VPS operations | **Not implemented (out of scope)**. None of the five categories applies, and I'm not forcing one. | No code exists. A supported path would be official APIs (GitHub API / GitHub App, SSH through a native-messaging desktop companion) with explicit approvals. That needs your approval before any work. |

**Bottom line.** Through the ChatGPT *web* conversations, DRVO can satisfy #1–#3: binding existing conversations in your real profile, and DRVO entering and submitting operator-confirmed commands. Its multi-project workspace and orchestration engine are ready, but they run only against mocks. Once installed, #1–#3 can be verified in about five minutes. The **closed loop** (#4–#8: detect completion, read the result, supervise, continue, recover context, run many agents unattended) cannot be built on the ChatGPT web UI without programmatically reading ChatGPT output, which the platform prohibits. Closing that loop requires a different, officially supported integration: API conversations, *not* your existing ChatGPT chats. Per your rules, that hasn't been built and needs your approval.

## 3. Independent release review (separate reviewer, read-only) — findings and fixes
| # | Sev. | Finding | Resolution |
|---|---|---|---|
| 1 | Med | The mock-page transport could inject into a bound tab after it navigated away (for example to ChatGPT) and read text there | `#tab` now accepts only a tab that **currently** shows the agent's mock conversation, and both injected functions return early unless the host is `127.0.0.1`/`localhost`. Unit test `live-isolation` |
| 2 | Med | Test-only mock-page support and the `http://127.0.0.1/*` permission shipped in the release | **Build channel:** the release rewrites `src/build-info.js` to `release`, so the mock target, mock-page route and capability are absent or unavailable, and the release manifest has no 127.0.0.1/localhost permissions. Release check #2 + matrix assertion |
| 3 | Med | Launchers didn't choose a Chrome profile | Optional `desktop\chrome-profile.txt`, passed as a quoted `--profile-directory`; documented in INSTALL.txt |
| 4 | Med | `chrome://extensions` may not open from the command line | The setup helper tells the user to type it if it didn't open (Windows behaviour unverified) |
| 5–8 | Low | Silent exit without Chrome; running from inside the zip; quoting and Unicode clipboard; loose `tasklist` check | Shared `find-chrome.cmd` (standard paths + App Paths registry, value line parsed correctly, `pause` on failure); `manifest.json` check; quoted echo; PowerShell `Set-Clipboard`; per-user `tasklist` filter |
| 9 | Low | The seed ships the developer's test conversation | **Kept intentionally:** it is your own test conversation on your own machine and is needed for the Phase 01 verification. Ship `{"agents":[]}` for any other distribution |
| 10 | Low | The `tabs` permission isn't needed | **Removed**, so there's no "Read your browsing history" warning. A bound tab whose URL Chrome hides is reported as `permission-denied` (e2e test adapted) |
| 11 | Low | Preparing a new simulation run could replace one with in-flight work or unresolved reviews | Refused until the run is idle and its reviews are resolved |

The reviewer verified: only the operator `send` handler passes `liveConfirmed`; a crafted registry, seed or snapshot entry can't bypass the guards (the target always comes from the URL); no path leads from a crash to a resend; no ChatGPT reply text is read; no external messaging, content scripts or web-accessible resources exist.

## 4. Live-isolation proof (automated, `tests/unit/live-isolation.test.mjs`, 6 tests)
- The mock-page transport refuses a ChatGPT agent **before** the engine is called, and injects nothing.
- A `chatgpt.com` URL is always classified as ChatGPT, whatever its path, and ChatGPT can never be orchestrated or have its replies read.
- No transport route exists for the ChatGPT adapter, and the orchestrator rejects non-simulated transports.
- The MOCK demo contains no URLs; everything in it is prefixed `demo-` and labelled `[MOCK]`.
- A static scan finds exactly two `engine.submit` call sites: the operator send from extension pages only, and the mock route, which never passes `liveConfirmed`.
- No test-only code (route interception, Playwright, harness flags) appears in runtime sources.

## 5. Launcher, installation, persistence, recovery (release check, isolated Chromium)
1. The release zip contains runtime files only and is complete. Release channel: no mock target and no 127.0.0.1 permission; permissions are `sidePanel`, `storage`, `scripting`; hosts are `chatgpt.com` and `chat.openai.com`.
2. The extension loads from the **extracted zip** with ID `eonbilgoipcmbfneflamndjcbifckpmc`, which equals the launcher's.
3. **Launcher replay:** with the browser running, the launcher's exact `--app=` invocation hands off (exit 0) and opens the workspace window. Settings, agents (seed applied once) and the orchestration checkpoint survive a full browser restart, with no auto-resume. The release UI shows mock-page as unavailable.
4. **Crash recovery:** with an in-flight marker present at restart, the agent is flagged *needs review*, `submission.unknown` is logged, nothing is re-sent, and further sends are refused (`needs-review`) until acknowledged.

The Windows `.cmd` files themselves were reviewed statically and unit-checked (no bypass flags, shared Chrome lookup, quoted profile argument, CRLF). They have **not been executed on Windows**, because no Windows shell is available here.

## 6. Memory: DRVO versus Chrome (`tools/measure-memory.mjs`, `docs/evidence/release/memory.json`)
Measured on Linux Chromium 158 (headed, virtual display, fresh profile per phase), using PSS per process with component background extensions disabled so that the only extension process is DRVO's. Windows figures will differ.

| Phase | Chrome total (all processes) | DRVO extension process | DRVO-attributable increase in Chrome total |
|---|---|---|---|
| A Baseline, no extension | ≈ 412 MB (10 processes) | — | — |
| B DRVO loaded, idle | ≈ 428 MB (11) | **≈ 29 MB** | ≈ +14–17 MB* |
| B2 Idle 45 s | ≈ 426 MB (11) | ≈ 29 MB | ≈ +14 MB* |
| C Workspace window + MOCK demo | ≈ 486 MB (12) | **≈ 70 MB** (window and service worker share this process) | ≈ +75 MB (includes the extra window's GPU/browser bookkeeping) |

\*The total-Chrome delta is smaller than the extension process's PSS because the other processes vary from run to run by a few MB; treat ±5 MB as noise. The JavaScript heap inside the workspace window is ≈ 2.1 MB, so most of the extension process is the fixed V8/Blink cost of any extension renderer. The side panel shares the same extension process.

## 7. Checks, tree and recoverability
- **71 automated checks pass:** 39 unit (including 6 live-isolation) + 27 e2e + 5 release. All 63 earlier checks are preserved; two were adapted to the hardened behaviour (permission test, launcher test).
- **Recoverable versions:**
  - `release/DRVO-Agent-Control-0.1.0.zip` (runtime);
  - `release/DRVO-Agent-Control-0.1.0-source.zip` (full source, tests, tools, docs, evidence);
  - `release/SHA256SUMS.txt` (both zips and every release file);
  - `docs/evidence/EVIDENCE_SHA256SUMS.txt`.
- **Cleanup:** only one release version exists (no obsolete releases). Temporary profiles, staging copies, carriers and virtual displays in the build environment were removed, and nothing was deleted from your computer. The device tree is compared byte-for-byte after sync (see the final report).

## 8. Exact remaining blocker and the minimum procedure
**Blocker (environment capability):** loading the extension needs a human click in Chrome's own UI. Desktop control is view-only for browsers, Claude in Chrome refuses `chrome://` pages, and no setting changes this.

**Minimum procedure** (about 30 s, once), then verification (about 5 min):
1. Run `release\DRVO-Agent-Control-0.1.0\desktop\Open-Extension-Setup.cmd` → Developer mode → Load unpacked → paste → Select Folder.
2. Run `desktop\DRVO-Workspace.cmd`, open the test conversation, and confirm *DRVO Test Agent* shows **Connected**. This verifies #1, #2, the launcher and persistence.
3. One authorized live send through the panel: Allow live → Insert test message → Confirm → Send. This verifies #3. I then verify it by screenshot without reading the reply. Only after that can #1–#3 be marked *Verified and operational* and Phase 01 closed.
