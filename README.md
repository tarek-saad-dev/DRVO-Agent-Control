# DRVO Agent Control — v0.2.5 (Phase 02 + automatic readiness and Auto Continue)

A Chrome extension that turns your **existing ChatGPT conversations** into managed agents, in your normal, signed-in Chrome profile. Each conversation is an agent with a persistent identity, a project and a role (executor or supervisor). DRVO organises the work into tasks with acceptance criteria, prepares each instruction, and records results and reviews. **You confirm every live send**, and DRVO never reads ChatGPT's replies.

Automatic multi-agent execution exists only for local **MOCK** agents, which simulate the whole workflow. An official-API adapter is an optional, inert interface: not configured, no credentials, no cost.

See `ARCHITECTURE.md` for design and compliance, `TEST_REPORT.md` for evidence, and `INTEGRATION_READINESS.md` for the capability matrix and limitations.

## Install or upgrade (about 30 seconds per release)
Releases live in `release\`, one verified folder per version. Chrome loads one of them by *Load unpacked*.
1. In `chrome://extensions` (Developer mode on): **Load unpacked** → select `release\DRVO-Agent-Control-0.2.5` → **Select Folder**.
2. Chrome replaces the running version **in place** (same extension ID `eonbilgoipcmbfneflamndjcbifckpmc`) and **keeps all DRVO data**. Do **not** click *Remove* first: removing an extension deletes its data.

Every version change switches *Allow live ChatGPT submissions* off (safety default).

**Rollback:** *Load unpacked* the previous folder (e.g. `release\DRVO-Agent-Control-0.2.4`) the same way. Earlier versions ignore the keys added later (`autoContinue`, `autoContinueActive`), and re-upgrading finds them unchanged. Verified with Chromium's *Load unpacked* API for 0.1.0 ⇄ 0.2.5 and 0.2.4 ⇄ 0.2.5 (`npm run test:release`).

Automatic upgrades from the stable `installed\` folder are **not** validated on Windows (see TEST_REPORT), so use the versioned folders.

If you use several Chrome profiles, put the profile folder name (e.g. `Profile 5`) as the only line of `desktop\chrome-profile.txt`. The extension needs no npm install and has zero runtime dependencies.

## Auto Continue (per agent)
Each agent card has an **Auto Continue** checkbox, off by default. When ticked, the card shows:
- the continuation prompt (default `كمل تنفيذ`, editable);
- the maximum execution cycles (default 5);
- completed cycles (`2 / 5`) and the current readiness;
- **Start**, **Pause** / **Resume** and **Stop**.

Start arms the run. A cycle begins with a verified send, typically your own instruction. DRVO then waits until the reply has visibly been generated (*Not Ready*) and the conversation is *Ready* again, confirmed by a second check. A conversation that merely stays *Ready* never triggers anything.

- **Local mock agents (Auto Continue).** DRVO sends the prompt itself, once per cycle, until the cycle limit.
- **ChatGPT agents (Auto Prepare).** ChatGPT does not permit unattended sending, so DRVO stages the prompt, shows **Awaiting approval** and puts a number on the toolbar icon. Click **Load prompt**, tick *Confirm* and press **Send**: each send is one approval. A reply you start directly in ChatGPT also counts as a cycle, but it can only lead to another prepared prompt.

A run stops by itself when:
- you untick Auto Continue, or press Pause or Stop;
- the status turns Unknown;
- the tab or conversation changes;
- a send outcome is uncertain (never retried);
- an unsent draft is present (never overwritten);
- a usage limit, error, sign-out or offline state appears;
- review is required;
- the cycle limit is reached.

After a browser restart a run is shown as stopped and never resumes by itself. *Ready* only means the composer is idle. It does not mean the task is complete, and it does not authorize further development, deployment or database work.

## Daily use
- **Side panel:** click the DRVO toolbar icon, or press **Alt+Shift+D**.
- **Workspace window:** *Workspace window* in the panel, or `desktop\DRVO-Workspace.cmd`. This is the central control interface.

### 1. Conversations → agents
- Open a ChatGPT conversation (`chatgpt.com/c/…` or a Project chat `chatgpt.com/g/g-p-…/c/…`).
- In the panel: **Add Agent** → pick the tab → name → **Register agent**.
- Bindings are by exact conversation ID, never "the active tab". They are restored after a restart, and DRVO follows the conversation if it is moved into, or renamed within, a ChatGPT Project.

### 2. Projects and roles (workspace)
- **Projects** → add a project.
- **Project agents** → *Assign a registered conversation* → choose the role. One agent belongs to one project, and projects never share tasks, dependencies or messages.

### 3. Tasks
*New task* takes:
- title and original requirements;
- executor, and an optional supervisor;
- acceptance criteria;
- optionally subtasks (`key: Title | criterion; criterion | after: key | writes: db:x | needs: contract`) or *ask the planner*;
- dependencies, shared resources, required contracts, and whether your approval is needed before it starts.

### 4. The workflow for ChatGPT agents
Each task card shows its **Next** action.
1. **Load instruction into controller.** DRVO prepares the instruction and associates it with the task step. Review it, tick **Confirm this single live submission**, then **Send Command**. The same step can't be sent twice or to the wrong agent.
2. When the agent has answered, **Record result**: tick the criteria it reports complete, and add commits, PRs and tests. Claims are **not progress**.
3. The supervisor's review instruction is prepared next. Send it, then **Record review verdict** (*Approved* or *Rework*, with evidence).
   - Approval verifies the criteria.
   - Rework returns only the affected criteria and prepares a rework round.
4. With no supervisor, **you verify** criteria, and evidence is mandatory.
5. **Progress = verified acceptance criteria only.** Messages, turns, time and executor claims never count.

### 5. Communication, conflicts, delivery
- **Communication** tab: project decisions, technical contracts (proposed → agreed; changing an agreed contract sends dependent work back to review), and information requests to an agent (prepared as an instruction for that agent).
- **Conflicts & delivery** tab: tasks that change the same shared resource are flagged, and a lock prevents them running at the same time. Delivery readiness lists what is outstanding.

### 6. Context recovery
- **Handover** shows the complete structured checkpoint: requirements, checklist, verified and remaining work, criteria, decisions, files, branches, commits and PRs, tests, blockers, approvals and next action.
- **Replace conversation** binds the agent to a new conversation. The identity, project, tasks and history stay; the handover is prepared as the first instruction.

### 7. Controls and history
- **Start**, **Pause all**, **Resume all** and **Stop all** in the header; Pause/Resume per project and per agent.
- **Needs attention** lists steps waiting for your send, approvals, reviews and blocked tasks.
- **History** tab: searchable and paged, per project, task and agent. Audit records are exportable.
- Retention settings are under *Settings → History retention & storage*.

### MOCK demo
*Load demo projects [MOCK]* → **Start** runs the Cut Salon / Opal Poolside scenario on virtual agents:
- independent subtasks start while dependent ones wait for the shared ledger contract;
- Executor B asks Executor A a direct question;
- a db:customers conflict is detected and locked;
- Supervisor B requests rework of one criterion;
- Executor A's conversation fills up and a handover moves it to a new conversation with the same identity;
- Opal plans itself into subtasks;
- the integration tests wait for your **Approve**.

*Delete demo projects* removes it all.

## Tests
`npm run test:autocontinue` runs the Auto Continue end-to-end suite (mock pages; chatgpt.com intercepted locally).
```
npm run test:unit     # 67 tests: engine, Phase 02 workflow, history retention, adapters, policy, harness, manifest
npm run test:e2e      # 28 tests: extension in Chromium against mock pages and chatgpt.com URLs intercepted locally
npm run test:release  # 6 checks: release contents/channel, zip load, launcher replay + restart persistence, crash recovery, upgrade 0.1.0→0.2.0 + rollback
node tools/measure-memory.mjs   # RAM (PSS), CPU time and storage: DRVO vs Chrome (Linux, virtual display)
```
`npm run build:release` builds `release\DRVO-Agent-Control-<version>\` (plus zip, source zip and SHA256SUMS) and never touches earlier versions.

Local mock page: `node tests/mock/server.mjs` → `http://127.0.0.1:4173/mock/c/<id>`. Flags: `?draft=text`, `?signedout=1`, `?limit=usage|conversation`, `?disabled=1`, `?nosend=1`, `?swallow=1`, `?generating=1`, `?nopaste=1`, `?legacy=1`, `?rework=N`.

## Documents
- `TEST_REPORT.md`: Phase 02 results, live verification, review, resources and limitations (Phase 01 evidence kept).
- `INTEGRATION_READINESS.md`: status categories, the adapter capability matrix, and remaining integration limitations.
- `ARCHITECTURE.md`: design, data model, workflow, persistence, rollback.
- `AGENTS.md`: engineering rules.
- `FINAL_ENGINEERING_GATE.md`: the Phase 01 gate (historical).

## Local signed extension updates

Windows receives the specific approved GitHub release tag using an authenticated GitHub CLI session with read access to this private repository. Credentials stay in the CLI credential store. Provision the publisher's Ed25519 public key in a trusted local directory through a separate trusted channel. Never trust a key from the downloaded release.

On the publisher, build the release, then run `node tools/signed-release.mjs sign <version> <private-key-file> <output-dir>`. Publish `drvo-extension.signed.json` on the matching `v<version>` GitHub release after approval. Store the private key outside the repository.

On Windows, run `node tools/signed-release.mjs receive <version> <trusted-public-key-file>`. The command verifies the signature, repository, tag, extension ID and release channel before staging. It leaves the installed files untouched. Deploy separately with `node tools/deploy.mjs deploy <version>` only after confirming the Chrome profile and stable path, ensuring that the extension is idle, and verifying the rollback release. Click **Reload** on the DRVO card once, reopen Workspace and verify its running version and update health. For rollback, use `node tools/deploy.mjs rollback` followed by the same Chrome Reload and checks. Do not remove the extension.

## Cloud publishing and the control plane

Use the `Publish signed extension` workflow from the current `main`, with a new manifest version. Configure the GitHub `drvo-release` environment for trusted reviewers and `main` deployments before provisioning the encrypted environment secret `DRVO_ED25519_PRIVATE_KEY`. Transfer through GitHub's environment-secret interface, with no key in Git, logs or artifacts. The signer checks that the key matches the existing updater trust anchor and verifies the signed asset before publication. Older versions cannot be overwritten.

The central service currently exposes only authenticated node health. Copy `central/` to the VPS deployment directory and use the templates in `config/vps/` after provisioning TLS. Keep `/etc/drvo/central.env` restricted and use distinct randomly generated device and read tokens. Bind the service to loopback behind the TLS proxy. On Windows, run `node backend/bridge/heartbeat.mjs` every 30 seconds through the local scheduler with `DRVO_CONTROL_URL` and the device token provided by local protected configuration. A missing heartbeat expires after 90 seconds. The bridge sends only version, schema and health and cannot accept a command from the VPS. SQL Server and local Workspace continue to use the existing backend.
