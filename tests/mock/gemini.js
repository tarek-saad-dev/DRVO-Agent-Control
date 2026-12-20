// Local Gemini DOM fixture for DRVO Agent Loop tests.
// Mirrors the observed gemini.google.com markup:
//   composer  = rich-textarea .ql-editor[contenteditable][role=textbox] inside input-area-v2
//   send      = button.mdc-icon-button[aria-label="Send message"] (present only with text)
//   stop      = button.mdc-icon-button[aria-label="Stop response"] (replaces send while running)
//   turn      = div.conversation-container[id] (16 hex) > user-query + model-response
//   reply     = model-response .markdown.markdown-main-panel[aria-busy]
(() => {
  const turns = document.getElementById('turns');
  const editor = document.querySelector('rich-textarea .ql-editor');
  const slot = document.getElementById('action-slot');
  window.__gm = { sendClicks: 0, submitted: [] };

  let send = null;
  let stop = null;
  let busy = false;
  let allSelected = false;

  const syncComposer = () => {
    const has = editor.innerText.trim().length > 0;
    editor.classList.toggle('ql-blank', !has);
    if (send && (busy || !has)) { send.remove(); send = null; }
    if (!send && !busy && has) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'mdc-icon-button mat-mdc-icon-button';
      b.setAttribute('aria-label', 'Send message');
      b.setAttribute('aria-disabled', 'false');
      b.textContent = '\u2191';
      b.addEventListener('click', onSend);
      slot.append(b);
      send = b;
    }
  };
  editor.addEventListener('input', syncComposer);
  editor.addEventListener('paste', (e) => {
    const t = e.clipboardData && e.clipboardData.getData('text/plain');
    if (!t) return;
    e.preventDefault();
    editor.textContent = allSelected ? t : editor.textContent + t;
    allSelected = false;
    syncComposer();
  });
  editor.addEventListener('keydown', (e) => {
    if (e.key === 'a' && e.ctrlKey) { allSelected = true; e.preventDefault(); }
    else if (e.key === 'Backspace' && allSelected) { editor.textContent = ''; allSelected = false; e.preventDefault(); syncComposer(); }
    else allSelected = false;
  });
  syncComposer();

  function hex16() {
    const a = new Uint8Array(8);
    crypto.getRandomValues(a);
    return [...a].map((x) => x.toString(16).padStart(2, '0')).join('');
  }

  function replyFor(text) {
    if (text.includes('Start execution')) {
      const m = /Workers: (\[[^\n]*\])\nDispatch:/.exec(text);
      if (m) {
        const workers = JSON.parse(m[1]);
        return JSON.stringify({ action: 'dispatch', tasks: [{ workerId: workers[0].workerId, text: 'Gemini task' }] });
      }
      return '{"action":"wait"}';
    }
    if (text === 'Gemini task') return 'Gemini worker done';
    if (text.includes('Gemini worker done')) return 'DRVO_DONE';
    return 'MOCK_GEMINI_REPLY';
  }

  function addTurn(text, reply) {
    const container = document.createElement('div');
    container.className = 'conversation-container message-actions-hover-boundary turn-content-visibility';
    container.id = hex16();
    const uq = document.createElement('user-query');
    uq.textContent = text;
    const mr = document.createElement('model-response');
    const md = document.createElement('div');
    md.className = 'markdown markdown-main-panel';
    md.setAttribute('aria-busy', 'true');
    mr.append(md);
    container.append(uq, mr);
    turns.append(container);
    const finish = () => {
      if (reply.trim().startsWith('{')) {
        // Real Gemini renders JSON replies in a <code-block> with a toolbar
        // (language + Tree/Code buttons) and a per-line "Copy path" button.
        const cb = document.createElement('code-block');
        const deco = document.createElement('div');
        deco.className = 'code-block-decoration';
        const lang = document.createElement('span'); lang.textContent = 'JSON';
        const tree = document.createElement('button'); tree.textContent = 'Tree';
        const view = document.createElement('button'); view.textContent = 'Code';
        deco.append(lang, tree, view);
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        code.setAttribute('data-test-id', 'code-content');
        for (const line of reply.split('\n')) {
          const row = document.createElement('div');
          const copy = document.createElement('button'); copy.textContent = 'Copy path';
          row.append(copy, document.createTextNode(line + '\n'));
          code.append(row);
        }
        pre.append(code);
        cb.append(deco, pre);
        md.append(cb);
      } else {
        const p = document.createElement('p');
        p.textContent = reply;
        md.append(p);
      }
      md.setAttribute('aria-busy', 'false');
      busy = false;
      if (stop) { stop.remove(); stop = null; }
      syncComposer();
    };
    setTimeout(finish, 420);
  }

  function onSend() {
    window.__gm.sendClicks++;
    const text = editor.innerText.trim();
    if (!text || busy) return;
    window.__gm.submitted.push(text);
    editor.textContent = '';
    busy = true;
    if (send) { send.remove(); send = null; }
    stop = document.createElement('button');
    stop.type = 'button';
    stop.className = 'mdc-icon-button mat-mdc-icon-button';
    stop.setAttribute('aria-label', 'Stop response');
    stop.textContent = '\u25A0';
    slot.append(stop);
    syncComposer();
    addTurn(text, replyFor(text));
  }
})();
