// Behaviour of the locally owned mock conversation page.
// Default markup mirrors live chatgpt.com as observed on 2026-12-09:
//   composer  = div.ProseMirror[contenteditable][role=textbox]
//   send      = button[type=submit][aria-label="Send"], present only while the composer has text
//   user turn = [data-conversation-role="user"]
// ?legacy=1 renders the older markup (#prompt-textarea, data-testid="send-button", data-message-author-role).
// ?ui=live mirrors the live idle/generating controls: Start Voice while idle and empty,
// 'Stop generating response' while a reply is generated (used by the readiness/Auto Continue tests).
// Failure flags: ?attachment=1 (file-only draft) ?draft=text ?signedout=1 ?limit=usage|conversation ?nosend=1 ?disabled=1 ?swallow=1 ?generating=1
(() => {
  const q = new URLSearchParams(location.search);
  // Agent Loop browser fixture survives exact-URL reopen without query flags.
  if(location.pathname.includes('/mock/c/relay-e2e-')){q.set('ui','live');q.set('persist','1');q.set('duration','900');}
  const legacy = q.get('legacy') === '1';
  const thread = document.getElementById('thread');
  const input = document.getElementById('composer-input');
  const slot = document.getElementById('btn-slot');
  const state = document.getElementById('composer').dataset;
  Object.assign(state, {
    drvoMockState: '', documentId: crypto.randomUUID(), accepted: '0', started: '0', finished: '0',
    sendAvailable: String(!q.has('nosend')), busy: 'false',
  });
  if (legacy) input.id = 'prompt-textarea';
  document.getElementById('cid').textContent = location.pathname.split('/').pop();
  document.getElementById('flags').textContent = q.toString() || 'none';
  window.__mock = { sendClicks: 0, submitted: [] };
  window.__hiddenText = () => document.getElementById('hidden-composer').innerText;

  // ?persist=1: the conversation transcript and submitted list survive page reloads and browser
  // restarts (localStorage is per-origin), like a real ChatGPT conversation. Opt-in only.
  const persistKey = q.get('persist') ? `drvo-mock:${location.pathname}` : null;
  let saved = null;
  if (persistKey) { try { saved = JSON.parse(localStorage.getItem(persistKey) || 'null'); } catch { saved = null; } }
  const persist = () => {
    if (!persistKey) return;
    try { localStorage.setItem(persistKey, JSON.stringify({ turns: window.__mockTurns || [], submitted: window.__mock.submitted })); } catch { /* quota */ }
  };

  const add = (role, text, turnKey = null) => {
    const d = document.createElement('div');
    d.className = `turn ${role}`;
    if (legacy) d.dataset.messageAuthorRole = role;
    else {
      d.dataset.turnKey = turnKey || crypto.randomUUID();
      const h = document.createElement('h4');
      h.className = 'sr-only';
      h.dataset.conversationRole = role;
      h.textContent = role === 'user' ? 'You said:' : 'ChatGPT said:';
      d.append(h);
    }
    d.append(document.createTextNode(text));
    thread.append(d);
    (window.__mockTurns ||= []).push({ role, text, key: d.dataset.turnKey || null });
    persist();
  };
  if (saved?.turns?.length) {
    window.__mock.submitted = Array.isArray(saved.submitted) ? [...saved.submitted] : [];
    for (const tn of saved.turns) add(tn.role, tn.text, tn.key || null);
  } else {
    add('user', 'Earlier message in this mock conversation.');
    add('assistant', 'Earlier mock reply.');
  }

  if (q.get('draft')) input.textContent = q.get('draft');
  if (q.get('attachment')) {
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.setAttribute('aria-label', 'Remove attachment');
    remove.textContent = 'Remove attachment';
    slot.before(remove);
  }
  if (q.get('signedout')) {
    const b = document.createElement('button');
    b.dataset.testid = 'login-button'; b.textContent = 'Log in';
    document.querySelector('header').append(b);
  }
  const limit = q.get('limit');
  if (limit) {
    const a = document.createElement('div');
    a.setAttribute('role', 'alert');
    a.textContent = limit === 'usage' ? "You've reached your usage limit. Your limit resets later." : 'This conversation has reached the maximum length.';
    document.body.insertBefore(a, document.getElementById('composer'));
  }
  if (q.get('disabled')) input.setAttribute('contenteditable', 'false');
  if (q.get('generating')) {
    const s = document.createElement('button');
    s.setAttribute('aria-label', 'Stop streaming'); s.textContent = '■';
    document.getElementById('composer').append(s);
  }
  // A harmless "Send" button elsewhere on the page must never be clicked.
  const decoy = document.createElement('button');
  decoy.setAttribute('aria-label', 'Send');
  decoy.id = 'decoy-send';
  decoy.addEventListener('click', () => { window.__mock.decoyClicks = (window.__mock.decoyClicks || 0) + 1; });
  document.querySelector('header').append(decoy);

  let send = null;
  function makeSend() {
    const b = document.createElement('button');
    if (legacy) { b.dataset.testid = 'send-button'; b.id = 'composer-submit-button'; b.setAttribute('aria-label', 'Send prompt'); }
    else { b.type = 'submit'; b.setAttribute('aria-label', 'Send'); }
    b.textContent = '↑';
    b.addEventListener('click', onSend);
    return b;
  }
  const liveUi = q.get('ui') === 'live';
  let voice = null; let stopBtn = null;
  const syncLive = () => {
    if (!liveUi) return;
    const busy = state.busy === 'true';
    const empty = !input.innerText.trim();
    if (busy && !stopBtn) { stopBtn = document.createElement('button'); stopBtn.setAttribute('aria-label', 'Stop generating response'); stopBtn.textContent = '■'; slot.append(stopBtn); }
    if (!busy && stopBtn) { stopBtn.remove(); stopBtn = null; }
    const wantVoice = !busy && empty;
    if (wantVoice && !voice) { voice = document.createElement('button'); voice.setAttribute('aria-label', 'Start Voice'); voice.textContent = '🎙'; slot.append(voice); }
    if (!wantVoice && voice) { voice.remove(); voice = null; }
  };
  const sync = () => {
    syncLive();
    if (q.get('nosend')) return;
    const has = !!input.innerText.trim() || !!q.get('attachment');
    if (legacy) { if (!send) slot.append((send = makeSend())); send.disabled = !has; return; }
    if (has && !send) slot.append((send = makeSend()));
    if (!has && send) { send.remove(); send = null; }
  };
  input.addEventListener('input', sync);
  // Emulate ProseMirror: handle synthetic paste and the Mod-a / Backspace keymap (no focus needed).
  let allSelected = false;
  if (!q.get('nopaste')) {
    input.addEventListener('paste', (e) => {
      const t = e.clipboardData && e.clipboardData.getData('text/plain');
      if (!t) return;
      e.preventDefault();
      input.textContent = allSelected ? t : input.textContent + t;
      allSelected = false;
      sync();
    });
  }
  input.addEventListener('keydown', (e) => {
    if (e.key === 'a' && e.ctrlKey) { allSelected = true; e.preventDefault(); }
    else if (e.key === 'Backspace' && allSelected) { input.textContent = ''; allSelected = false; e.preventDefault(); sync(); }
    else allSelected = false;
  });
  sync();

  // Deterministic local "model": completes every '- item' checklist line; reviews are approved
  // unless ?rework=N asks for N rework rounds first.
  let reworksLeft = Number(q.get('rework') || 0);
  // Auto Pilot fixture: a mission instruction embeds the drvo-supervision/1 packet template.
  // Echo it back as the assistant reply with a deterministic valid result so the captured
  // reply can be routed through orchestrator.operatorPacket like a real ChatGPT answer.
  let packetReworksLeft = Number(q.get('packetRework') || 0);
  function supervisionReply(text) {
    // Find the actual packet template, not earlier worker-report JSON. A
    // balanced JSON object has the same boundary in a multiline or one-line prompt.
    const m = /\{\s*"protocol"\s*:\s*"drvo-supervision\/1"/.exec(text);
    if (!m) return null;
    let depth = 0, quoted = false, escaped = false, end = -1;
    for (let i = m.index; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) { end = i + 1; break; }
    }
    if (end < 0) return null;
    let p;
    try { p = JSON.parse(text.slice(m.index, end)); } catch { return null; }
    const allowed = /Allowed criterion IDs:\s*(.*?)\s*(?:\r?\n|(?=Limits(?: \(characters\))?:)|$)/.exec(text.slice(end));
    if (!allowed) return null;
    const ids = allowed[1].trim() === '(none)' ? [] : allowed[1].split(',').map(s => s.trim()).filter(Boolean);
    if (p.kind === 'worker-result') {
      p.result = {
        summary: 'mock completed the assigned step', claimed: ids,
        refs: { repos: [], files: [], branches: [], commits: [], prs: [] },
        tests: [], remaining: '', proposedNext: '',
      };
    } else if (p.kind === 'supervisor-decision') {
      if (packetReworksLeft > 0) {
        packetReworksLeft -= 1;
        p.result = {
          verdict: 'rework', notes: 'mock supervisor requests one correction round',
          reworkCriteria: ids.slice(0, 1), evidence: 'mock fixture review; criterion needs another pass',
        };
      } else {
        p.result = {
          verdict: 'approved', notes: 'mock supervisor review: criteria are covered by the worker report',
          reworkCriteria: [], evidence: 'mock fixture reply; no external verification',
        };
      }
    } else {
      return null; // plan packets are not part of this fixture
    }
    return JSON.stringify(p);
  }
  function mockReply(text) {
    if(location.pathname.includes('/mock/c/relay-e2e-')&&typeof window.__mockNextReply==='string'){const next=window.__mockNextReply;delete window.__mockNextReply;return next;}
    if(location.pathname.includes('/mock/c/relay-e2e-supervisor'))return 'DRVO_WAIT';
    const packet = supervisionReply(text);
    if (packet) return packet;
    if (/^REVIEW /.test(text)) {
      if (reworksLeft > 0) { reworksLeft -= 1; return 'REWORK: mock supervisor wants more detail\nDONE: verdict'; }
      return 'APPROVED\nDONE: verdict';
    }
    const items = text.split('\n').filter((l) => l.startsWith('- ')).map((l) => `DONE: ${l.slice(2).trim()}`);
    return items.length ? items.join('\n') : 'MOCK_REPLY';
  }

  function onSend() {
    window.__mock.sendClicks++;
    if (q.get('swallow')) return; // simulates a click that does nothing observable
    const text = input.innerText.trim();
    if (!text) return;
    window.__mock.submitted.push(text);
    persist();
    const cycle = window.__mock.submitted.length;
    state.accepted = String(cycle);
    add('user', text);
    input.textContent = '';
    sync();
    const start = () => {
      state.started = String(cycle);
      state.busy = 'true';
      syncLive();
      const finish = () => {
        const result = mockReply(text);
        add('assistant', result);
        state.mockResult = result; // Fixture-owned simulated result for the existing scheduler.
        state.finished = String(cycle);
        state.busy = 'false';
        syncLive();
      };
      const duration = Number(q.get('duration') ?? 300);
      if (duration === 0) finish();
      else setTimeout(finish, duration);
    };
    const delay = Number(q.get('startDelay') || 0);
    if (delay) setTimeout(start, delay);
    else start();
  }
})();
