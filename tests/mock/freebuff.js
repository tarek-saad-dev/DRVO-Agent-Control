// Local Freebuff DOM fixture for DRVO Agent Loop tests.
// Mirrors the observed freebuff.com markup:
//   thread    = #workspace-chat-<threadId> (hidden threads stay mounted, each with a composer)
//   composer  = [data-composer-input] / div.composer-input[role=textbox], contenteditable
//   send      = button.send-key.ready[aria-label="Send message"] (present only with text)
//   turn      = section.workspace-turn[data-run-id]
//   user      = article.msg.user[data-msg-id] > .user-message-text
//   assistant = article.msg.assistant[aria-label="Freebuff response"][aria-busy]
//               > .run-answer > .prose
// A new turn renders first without data-run-id / data-msg-id (optimistic turn) and gets
// those attributes a moment later, like the server-accepted turn in the real page.
(() => {
  const threadId = new URLSearchParams(location.search).get('thread') || 'missing';
  const chat = document.getElementById('workspace-chat');
  chat.id = `workspace-chat-${threadId}`;
  const thread = document.getElementById('thread-body');
  const input = chat.querySelector('[data-composer-input]');
  const slot = document.getElementById('btn-slot');
  window.__fb = { sendClicks: 0, submitted: [], threadId };

  let send = null;
  let stop = null;
  let busy = false;

  const syncComposer = () => {
    const has = input.innerText.trim().length > 0;
    input.setAttribute('data-empty', String(!has));
    if (send && (busy || !has)) { send.remove(); send = null; }
    if (!send && !busy && has) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'send-key ready';
      b.setAttribute('aria-label', 'Send message');
      b.textContent = '↑';
      b.addEventListener('click', onSend);
      slot.append(b);
      send = b;
    }
  };
  input.addEventListener('input', syncComposer);
  let allSelected = false;
  input.addEventListener('paste', (e) => {
    const t = e.clipboardData && e.clipboardData.getData('text/plain');
    if (!t) return;
    e.preventDefault();
    input.textContent = allSelected ? t : input.textContent + t;
    allSelected = false;
    syncComposer();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'a' && e.ctrlKey) { allSelected = true; e.preventDefault(); }
    else if (e.key === 'Backspace' && allSelected) { input.textContent = ''; allSelected = false; e.preventDefault(); syncComposer(); }
    else allSelected = false;
  });
  syncComposer();

  function replyFor(text) {
    if (text.includes('Start execution')) {
      const m = /Workers: (\[[^\n]*\])\nDispatch:/.exec(text);
      if (m) {
        const workers = JSON.parse(m[1]);
        return JSON.stringify({ action: 'dispatch', tasks: [{ workerId: workers[0].workerId, text: 'Freebuff task' }] });
      }
      return '{"action":"wait"}';
    }
    if (text === 'Freebuff task') return 'Freebuff worker done';
    if (text.includes('Freebuff worker done')) return 'DRVO_DONE';
    return 'MOCK_FREEBUFF_REPLY';
  }

  function addTurn(text, reply) {
    const runId = crypto.randomUUID();
    const section = document.createElement('section');
    section.className = 'workspace-turn';
    section.setAttribute('aria-label', 'Conversation turn');
    const user = document.createElement('article');
    user.className = 'msg user workspace-user-message';
    user.setAttribute('aria-label', 'Your message');
    const ut = document.createElement('div');
    ut.className = 'user-message-text';
    ut.textContent = text;
    user.append(ut);
    const assistant = document.createElement('article');
    assistant.className = 'msg assistant workspace-response';
    assistant.setAttribute('aria-label', 'Freebuff response');
    assistant.setAttribute('aria-busy', 'true');
    section.append(user, assistant);
    thread.append(section);
    // Server accepts the turn: the optimistic turn gets its identity, then the reply finishes.
    const identify = () => {
      section.dataset.runId = runId;
      user.dataset.msgId = runId;
      ut.id = `user-message-${runId}`;
    };
    setTimeout(identify, 120);
    const finish = () => {
      const answer = document.createElement('div');
      answer.className = 'run-answer';
      const prose = document.createElement('div');
      prose.className = 'prose';
      const p = document.createElement('p');
      p.textContent = reply;
      prose.append(p);
      answer.append(prose);
      assistant.append(answer);
      assistant.setAttribute('aria-busy', 'false');
      busy = false;
      if (stop) { stop.remove(); stop = null; }
      syncComposer();
    };
    setTimeout(finish, 420);
  }

  function onSend() {
    window.__fb.sendClicks++;
    const text = input.innerText.trim();
    if (!text || busy) return;
    window.__fb.submitted.push(text);
    input.textContent = '';
    busy = true;
    if (send) { send.remove(); send = null; }
    stop = document.createElement('button');
    stop.type = 'button';
    stop.className = 'send-key stop';
    stop.setAttribute('aria-label', 'Stop response');
    stop.textContent = '■';
    slot.append(stop);
    syncComposer();
    addTurn(text, replyFor(text));
  }
})();
