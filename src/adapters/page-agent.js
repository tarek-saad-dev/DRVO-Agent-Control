// One-shot page script injected with chrome.scripting.executeScript.
// It must be fully self-contained (Chrome serializes the function source).
//
// What it reads: whether the composer exists/is empty/is enabled, whether the
// send button is available, user-message counts and opaque DOM identities, location.pathname,
// and short status/alert banners (for limit detection).
// What it never reads: message text - with TWO bounded exceptions, both operator-authorized:
//   'rollover-collect': only when the conversation shows its maximum-length notice, it copies
//     the last few assistant replies so Auto Continue can hand them to the replacement chat.
//   'capture' (Auto Pilot): after generation finishes, reads ONLY the last assistant reply
//     (full text, cfg.maxChars safety bound) plus its opaque turn identity, for local storage
//     and orchestrator packet routing. Never streams, never reads while a stop control is present.

// Verified against live chatgpt.com on 2026-12-09 (composer = ProseMirror div with role=textbox,
// send = button[type=submit][aria-label="Send"] that only appears once text is present,
// user turns = [data-conversation-role="user"] inside virtualized [data-turn-key] turns).
// Older markers are kept as fallbacks.
export const SELECTORS = {
  composer: [
    '#prompt-textarea',
    'div.ProseMirror[contenteditable="true"][role="textbox"]',
    'div[contenteditable="true"].ProseMirror',
    'textarea[name="prompt-textarea"]',
  ],
  composerExclude: '[data-testid="chatgpt-writing-block"]',
  // Buttons are only accepted if they sit in the same composer container as the input.
  sendButton: [
    'button[data-testid="send-button"]',
    'button#composer-submit-button',
    'button[aria-label="Send prompt"]',
    'button[type="submit"][aria-label="Send"]',
    'button[aria-label="Send"]',
  ],
  stopButton: [
    'button[data-testid="stop-button"]',
    'button[aria-label="Stop streaming"]',
    'button[aria-label="Stop generating"]',
    'button[aria-label="Stop generating response"]',
    'button[aria-label="Stop"]',
  ],
  idleControl: ['button[aria-label="Start Voice"]'],
  draftAttachment: [
    '[data-testid="attachment"], [data-testid="attachment-preview"], [data-testid="file-attachment"]',
    'button[data-testid^="remove-attachment"], button[data-testid^="remove-file"]',
    'button[aria-label^="Remove attachment" i], button[aria-label^="Remove file" i]',
  ],
  // Counted per selector; the maximum is used, so either old or new markup works.
  userTurn: ['[data-message-author-role="user"]', '[data-conversation-role="user"]', '[data-user-message-bubble="true"]'],
  messageAny: '[data-message-author-role], [data-conversation-role], [data-turn-key], [data-virtualized-turn]',
  signedOut: ['[data-testid="login-button"]', 'a[href*="/auth/login"]', 'button[data-testid="welcome-login-button"]'],
  // role=status is excluded: screen-reader live regions may mirror assistant output.
  banners: '[role="alert"], [data-testid*="limit"]',
  usageLimit: 'usage cap|usage limit|you.ve (?:hit|reached) (?:your|the) .*limit|limit (?:for|resets)',
  conversationLimit: 'maximum (?:conversation )?length|conversation (?:is )?too long|reached the (?:maximum )?length',
  assistantTurn: '[data-message-author-role="assistant"], [data-conversation-role="assistant"]',
  // Sidebar only. Live ChatGPT renders the maximum-length notice itself as <aside role="alert">.
  sidebar: 'nav, [role="navigation"], aside:not([role="alert"])',
  newChatButton: '^start (?:a )?new chat$',
  busy: [],
  composerScopeLevels: 10, // live ChatGPT: send button is 5 levels up, composer root is a <fieldset> at 8
};

// Freebuff uses the same behavior as ChatGPT with its own DOM selectors.
export const FREEBUFF_SELECTORS = {
  composer: [
    '[data-composer-input]',
    'div.composer-input[role="textbox"]',
  ],
  composerExclude: '[data-freebuff-composer-exclude]',
  composerEditable: ['true', 'plaintext-only'],
  // The send control disappears while empty and can become Queue/Stop while a response runs.
  sendButton: [
    'button[aria-label="Send message"]',
    'button.send-key.ready:not([aria-label="Queue message"]):not([aria-label="Send now"]):not([aria-label="Save message"]):not(.stop)',
  ],
  stopButton: [
    'button[aria-label="Stop response"]',
    'button[aria-label="Stopping response"]',
    'button.send-key.stop',
    'button.send-key.stopping',
  ],
  // aria-busy on the assistant article is the most reliable generating indicator.
  busy: [
    'article.msg.assistant[aria-busy="true"]',
    'article[aria-label="Freebuff response"][aria-busy="true"]',
  ],
  idleControl: [],
  draftAttachment: [],
  userTurn: ['article.msg.user', 'article[aria-label="Your message"]'],
  messageAny: 'article.msg.user, article.msg.assistant, [data-msg-id], [data-run-id]',
  signedOut: ['button[data-testid="login-button"]', 'a[href*="/auth/login"]', 'a[href*="/login"]'],
  banners: '.workspace-transcript-notice[role="alert"], [data-testid*="limit"]',
  usageLimit: 'usage cap|usage limit|you.ve (?:hit|reached) (?:your|the) .*limit|limit (?:for|resets)',
  conversationLimit: 'maximum (?:conversation )?length|conversation (?:is )?too long|reached the (?:maximum )?length',
  assistantTurn: 'article.msg.assistant, article[aria-label="Freebuff response"]',
  replyBody: '.run-answer .prose',
  // Freebuff has no idle control: an empty, enabled composer with no stop/busy indicator is READY.
  readyWithoutControl: true,
  sidebar: 'nav, [role="navigation"], aside:not([role="alert"])',
  newChatButton: '^start (?:a )?new chat$',
  composerScopeLevels: 10,
  // Freebuff keeps every opened thread mounted in its own #workspace-chat-<threadId>
  // (hidden threads included, each with its own composer). Scope every DOM read to the
  // thread named in the URL so hidden threads never affect counts, identities or controls.
  threadScope: 'workspace-chat-',
};

// Gemini (gemini.google.com/app/<hex id>), probed read-only on 2026-12-19.
// The composer is a Quill editor inside rich-textarea. The send button appears only while the
// composer has text, carries no data-test-id, and its aria-label follows the UI language, so the
// English and Arabic labels are matched (Arabic built from code points to keep this file ASCII)
// with a structural fallback inside the composer container. A turn is div.conversation-container[id]
// (16 hex) wrapping one user-query and one model-response; the messages themselves have no id.
const geminiText = (...codes) => String.fromCharCode(...codes);
const GEMINI_SEND_AR = 'button[aria-label="' + geminiText(0x625, 0x631, 0x633, 0x627, 0x644, 0x20, 0x631, 0x633, 0x627, 0x644, 0x629) + '"]';
const GEMINI_STOP_AR = 'button[aria-label="' + geminiText(0x625, 0x64a, 0x642, 0x627, 0x641, 0x20, 0x627, 0x644, 0x631, 0x62f) + '"]';
export const GEMINI_SELECTORS = {
  composer: [
    'rich-textarea .ql-editor[contenteditable="true"][role="textbox"]',
    '.ql-editor[contenteditable="true"][role="textbox"]',
    'rich-textarea .ql-editor[contenteditable="true"]',
  ],
  composerExclude: '[data-drvo-composer-exclude]',
  // input-area-v2 holds the editor and its buttons. The editor also sits inside
  // fieldset.input-area-fieldset, which would stop the generic parent climb.
  composerRoot: ['input-area-v2', '[data-node-type="input-area"]'],
  sendButton: [
    'button[aria-label="Send message"]',
    GEMINI_SEND_AR,
    'button[data-test-id="send-button"]',
    // Any icon button in the composer that is not the upload menu or the dictation control.
    'button.mdc-icon-button:not([aria-haspopup]):not([aria-label*="^"]):not([aria-hidden="true"])',
  ],
  stopButton: [
    'button[aria-label="Stop response"]',
    GEMINI_STOP_AR,
    'button[data-test-id="stop-button"]',
  ],
  busy: ['.markdown[aria-busy="true"]'],
  idleControl: [],
  draftAttachment: [],
  userTurn: ['user-query'],
  messageAny: 'user-query, model-response, .conversation-container',
  signedOut: ['a[href*="accounts.google.com/ServiceLogin"]'],
  banners: '[role="alert"]',
  usageLimit: 'usage cap|usage limit|you.ve (?:hit|reached) (?:your|the) .*limit|limit (?:for|resets)',
  conversationLimit: 'maximum (?:conversation )?length|conversation (?:is )?too long|reached the (?:maximum )?length',
  assistantTurn: 'model-response',
  replyBody: '.markdown.markdown-main-panel',
  // Gemini renders replies as markdown with custom code-block elements whose
  // innerText includes toolbar labels and per-line "Copy path" buttons. Walk
  // the reply DOM and take code blocks from their code element (clean text).
  replyWalk: true,
  replyCode: 'pre code[data-test-id="code-content"], pre code, pre',
  // No idle control: an empty, enabled composer with no stop/busy indicator is READY.
  readyWithoutControl: true,
  sidebar: 'nav, [role="navigation"], aside:not([role="alert"])',
  newChatButton: '^new chat$',
  composerScopeLevels: 12,
  turnIdentity: [{ sel: '.conversation-container[id]', attr: 'id', key: true }],
};

export const selectorsForTarget = (targetId) => targetId === 'freebuff' ? FREEBUFF_SELECTORS : targetId === 'gemini' ? GEMINI_SELECTORS : SELECTORS;

/**
 * @param {'probe'|'submit'|'readiness'|'capture'|'rollover-collect'|'rollover-send'} mode
 * @param {{ expectedPath:string, command?:string, selectors:object, verifyTimeoutMs?:number }} cfg
 * @returns {Promise<{status:string, code?:string, clicked:boolean, evidence?:object}>}
 */
export async function pageAgent(mode, cfg) {
  const S = cfg.selectors;
  const threadId = S.threadScope ? (new URLSearchParams(location.search).get('thread') || '') : '';
  const scopeRoot = () => (S.threadScope && threadId ? document.getElementById(S.threadScope + threadId) : null);
  const queryAll = (sel) => [...(scopeRoot() || document).querySelectorAll(sel)];
  const visible = (el) => !!el && !el.closest('[hidden], [inert], [aria-hidden="true"]') &&
    el.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true });
  const pick = (list, accept = () => true) => {
    for (const sel of list) {
      for (const el of queryAll(sel)) if (visible(el) && accept(el)) return el;
    }
    return null;
  };
  const pickComposer = () => pick(S.composer, (el) => !el.closest(S.composerExclude));
  const isTextarea = (el) => el && el.tagName === 'TEXTAREA';
  const ZWSP = String.fromCharCode(0x200b); // kept out of the source text so it stays plain ASCII
  const composerText = (el) => (isTextarea(el) ? el.value : el.innerText || '').split(ZWSP).join('').trim();
  const draftTextLength = (el) => {
    const count = (value) => value.replace(/[\s\p{Default_Ignorable_Code_Point}]/gu, '').length;
    if (isTextarea(el)) return count(el.value);
    // CSS placeholders have no text node. Only skip explicitly marked UI placeholders.
    const placeholder = '[data-testid="composer-placeholder"], [data-placeholder][contenteditable="false"], [data-placeholder][aria-hidden="true"]';
    if (!el.querySelector(placeholder)) return count(composerText(el));
    let length = 0;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.parentElement.closest(placeholder)) length += count(node.nodeValue);
    }
    return length;
  };
  const hasDraftText = (el) => draftTextLength(el) > 0;
  const editableValues = S.composerEditable || ['true'];
  const composerDisabled = (el) =>
    isTextarea(el) ? el.disabled || el.readOnly : !editableValues.includes(el.getAttribute('contenteditable')) || el.getAttribute('aria-disabled') === 'true';
  const sendEnabled = (b) => !!b && !b.matches(':disabled') && b.getAttribute('aria-disabled') !== 'true';
  const userTurns = () => Math.max(0, ...S.userTurn.map((sel) => queryAll(sel).length));
  // Identity of each turn. Default: data-message-id (older ChatGPT markup), data-turn-key (ChatGPT),
  // data-msg-id / data-run-id (Freebuff), where older turns may be unmounted as new ones mount.
  // A target may declare its own list in S.turnIdentity ({ sel, attr, key }).
  const turnIdentity = S.turnIdentity || [
    { sel: '[data-message-id]', attr: 'data-message-id' },
    { sel: '[data-turn-key]', attr: 'data-turn-key', key: true },
    { sel: '[data-msg-id]', attr: 'data-msg-id' },
    { sel: '[data-run-id]', attr: 'data-run-id', key: true },
  ];
  const identityOf = (el, item) => el ? (el.closest(item.sel)?.getAttribute(item.attr) || null) : null;
  const userTurnId = (el) => {
    for (const item of turnIdentity) { const id = identityOf(el, item); if (id) return id; }
    return undefined;
  };
  const userTurnIds = () => queryAll(S.userTurn.join(','))
    .map(userTurnId).filter(Boolean);
  const turnKeyOf = el => {
    for (const item of turnIdentity) if (item.key) { const id = identityOf(el, item); if (id) return id; }
    return null;
  };
  const userTurnAliases = el => el ? [...new Set(turnIdentity.map(item => identityOf(el, item))
    .filter(id => id && id.length <= 512))] : [];
  const responseInProgress = (composer) =>
    (composer ? !!pickNear(S.stopButton, composer) : !!pick(S.stopButton)) || !!pick(S.busy || []);
  const userMarkers = () => queryAll(S.userTurn.join(',')).filter(h => !h.closest(S.sidebar));
  // True if el sits inside the composer container: climb from the composer at most N levels,
  // never past a <form>/<fieldset>, and never into anything that holds main/body or chat messages.
  const nearComposer = (el, composer) => {
    const root = scopeRoot();
    if (root && root.contains(composer) && root.contains(el)) return true;
    // A target may declare the composer container itself (Gemini: input-area-v2).
    for (const sel of S.composerRoot || []) {
      const box = composer.closest(sel);
      if (box) return box.contains(el);
    }
    let a = composer;
    for (let i = 0; a && i <= S.composerScopeLevels; i++, a = a.parentElement) {
      if (['BODY', 'MAIN', 'HTML'].includes(a.tagName) || a.querySelector(S.messageAny)) return false;
      if (a.contains(el)) return true;
      if (a.tagName === 'FORM' || a.tagName === 'FIELDSET') return false;
    }
    return false;
  };
  const pickNear = (list, composer) => {
    if (!composer) return null;
    for (const sel of list) for (const el of document.querySelectorAll(sel)) if (visible(el) && nearComposer(el, composer)) return el;
    return null;
  };
  const draftAttachmentSelector = S.draftAttachment.join(',') || '[data-drvo-no-match]';
  const draftAttachmentCount = (composer) => Math.max(
    [...document.querySelectorAll(draftAttachmentSelector)].filter((el) => visible(el) && nearComposer(el, composer)).length,
    [...document.querySelectorAll('input[type="file"]')].reduce((n, el) => n + (nearComposer(el, composer) ? el.files?.length || 0 : 0), 0),
  );
  const hasDraftAttachment = (composer) => draftAttachmentCount(composer) > 0;
  // Long pasted text may appear as a card beside the text field.
  const hasPastedTextCard = composer => [...document.querySelectorAll('button, a, [role="button"], [role="link"], span')]
    .some(el=>/^show in text field\b/i.test((el.getAttribute('aria-label')||el.textContent||'').trim()) &&
      visible(el)&&nearComposer(el,composer));
  const hasDraftContent = composer => hasDraftText(composer)||hasDraftAttachment(composer)||hasPastedTextCard(composer);
  const draftEvidence = (composer, detector, reason) => ({
    textbox: S.composer.find((selector) => composer.matches(selector)) || 'unknown',
    cleanedTextLength: draftTextLength(composer), attachmentCount: draftAttachmentCount(composer), detector, reason,
  });
  const pathNow = () => {
    const p = location.pathname.replace(/\/+$/, '');
    const q = String(cfg.expectedPath || '').split('?')[1];
    if (!q) return p;
    const expected = new URLSearchParams(q);
    const current = new URLSearchParams(location.search);
    return `${p || '/'}?${[...expected.keys()].map(k => `${k}=${current.get(k) ?? ''}`).join('&')}`;
  };
  const states = {
    'wrong-page': 'CONVERSATION_MISMATCH',
    'input-unavailable': 'COMPOSER_NOT_FOUND',
    'draft-present': 'EXISTING_DRAFT',
    'response-in-progress': 'RESPONSE_IN_PROGRESS',
    'submit-unavailable': 'SEND_UNAVAILABLE',
  };
  const fail = (code, clicked = false, evidence) => ({
    status: 'failed', code, clicked, evidence: { state: states[code], ...evidence },
  });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // Wait (event-driven, bounded) for predicate to become true.
  const waitFor = (pred, timeoutMs) =>
    new Promise((resolve) => {
      if (pred()) return resolve(true);
      const obs = new MutationObserver(() => { if (pred()) { cleanup(); resolve(true); } });
      const timer = setTimeout(() => { cleanup(); resolve(pred()); }, timeoutMs);
      function cleanup() { obs.disconnect(); clearTimeout(timer); }
      obs.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    });

  // Message CONTENT only (a user bubble or the reply body after its "ChatGPT said:" heading) - not the
  // turn wrappers: live ChatGPT renders the maximum-length notice inside the last [data-turn-key] turn.
  const inMessageContent = (el) => {
    for (let a = el; a && a !== document.body; a = a.parentElement) {
      if (a.matches('[data-user-message-bubble], [data-message-author-role], [data-conversation-role], .markdown, .user-message-text, .run-answer .prose')) return true;
      if (a.previousElementSibling?.matches('[data-conversation-role="assistant"], [data-conversation-role="user"]')) return true;
    }
    return false;
  };
  // The notice is found by its text (it has no alert role); the text may be split across inline elements.
  const findLimitNotice = () => {
    const re = new RegExp(S.conversationLimit, 'i');
    if (!document.body) return null;
    const walker = document.createTreeWalker(scopeRoot() || document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!/maximum|length|too long/i.test(n.nodeValue || '')) continue;
      for (let el = n.parentElement, i = 0; el && i < 4; i++, el = el.parentElement) {
        const text = el.innerText || '';
        if (text.length > 600) break;
        if (!re.test(text)) continue;
        if (!inMessageContent(el) && !el.closest(S.sidebar) && visible(el)) return el;
        break;
      }
    }
    return null;
  };

  // ChatGPT's "maximum length" notice has no alert role, so it is also found by its text
  // (outside chat messages and the sidebar only).
  function bannerState() {
    if (findLimitNotice()) return 'conversation-limit';
    // Only status/alert elements that are NOT inside a chat message.
    const texts = queryAll(S.banners)
      .filter((el) => visible(el) && (!el.closest(S.messageAny) || el.matches('.workspace-transcript-notice[role="alert"]')))
      .map((el) => (el.innerText || '').slice(0, 300));
    const joined = texts.join(' \n ');
    if (new RegExp(S.conversationLimit, 'i').test(joined)) return 'conversation-limit';
    if (new RegExp(S.usageLimit, 'i').test(joined)) return 'usage-limit';
    return null;
  }

  function preflight() {
    if (pathNow() !== cfg.expectedPath) return fail('wrong-page');
    if (!navigator.onLine) return fail('network-offline');
    if (pick(S.signedOut)) return fail('signed-out');
    const banner = bannerState();
    if (banner) return fail(banner);
    const composer = pickComposer();
    if (!composer || composerDisabled(composer)) return fail('input-unavailable');
    if (hasDraftText(composer)) return fail('draft-present', false, { draft: draftEvidence(composer, 'preflight', 'composer-text') });
    if (hasDraftAttachment(composer) || hasPastedTextCard(composer)) return fail('draft-present', false, { nonTextDraft: true, draft: draftEvidence(composer, 'preflight', 'attachment') });
    if (responseInProgress(composer)) return fail('response-in-progress', false, { generating: true });
    return { status: 'ok', composer };
  }

  if (mode === 'readiness') {
    // cfg.detail: also return the reason (a fixed code, never page text) for Auto Continue stop rules.
    const out = (status, reason = null, draft) => {
      const identity = () => {
        if (!(cfg.turnIdentity && location.origin === cfg.expectedOrigin && pathNow() === cfg.expectedPath)) return {};
        const user = userMarkers().at(-1);
        const assistant = queryAll(S.assistantTurn).filter(h => !h.closest(S.sidebar)).at(-1);
        const idOf = el => el ? (turnKeyOf(el) || userTurnId(el)) : null;
        return { latestUserTurnId: idOf(user), latestUserTurnAliases: userTurnAliases(user),
          latestAssistantTurnId: idOf(assistant), latestAssistantTurnAliases: userTurnAliases(assistant) };
      };
      return cfg.detail ? { status, reason, ...(draft ? { draft } : {}), ...identity() } : status;
    };
    if (location.origin !== cfg.expectedOrigin || pathNow() !== cfg.expectedPath) return out('UNKNOWN', 'wrong-page');
    if (document.readyState === 'loading') return out('NOT_READY', 'loading');
    if (pick(S.stopButton.filter((selector) => selector !== 'button[aria-label="Stop"]')) || pick(S.busy || [])) return out('NOT_READY', 'response-in-progress');
    const check = preflight();
    if (check.code === 'input-unavailable') return pickComposer() ? out('NOT_READY', 'input-unavailable') : out('UNKNOWN', 'composer-not-found');
    if (check.status !== 'ok') return out('NOT_READY', check.code, check.evidence?.draft);
    const composer = check.composer;
    if (composer.closest('[aria-busy="true"]') ||
      pickNear(['[aria-busy="true"]'], composer)) return out('NOT_READY', 'busy');
    // Freebuff: the empty composer has no Send button and no idle control, so the
    // verified empty/enabled/non-busy composer itself is READY.
    if (S.readyWithoutControl) return out('READY');
    // The empty live ChatGPT composer normally replaces Send with Start Voice. Missing
    // or unfamiliar controls do not establish readiness.
    const send = pickNear(S.sendButton, composer);
    if (sendEnabled(pickNear(S.idleControl, composer)) || sendEnabled(send)) return out('READY');
    return out('UNKNOWN', send ? 'send-control-visible' : 'idle-control-missing');
  }

  if (mode === 'capture') {
    // Read ONLY the last assistant reply (full text up to a generous safety bound), after
    // generation has finished. Used by Auto Pilot / reply storage (operator-authorized).
    // Never streams, never reads while a stop/generating control is present, never touches
    // the composer. Also returns the turn's opaque identity so identical reply text in a NEW
    // turn is not mistaken for the same reply.
    if (location.origin !== cfg.expectedOrigin || pathNow() !== cfg.expectedPath) return fail('wrong-page');
    if (pick(S.stopButton) || pick(S.busy || [])) return fail('response-in-progress');
    if (document.readyState === 'loading') return fail('input-unavailable');
    // Live ChatGPT wraps a .markdown body; Freebuff uses .run-answer .prose. Mock/heading markup:
    // an H1-H6 label ("ChatGPT said:", often sr-only) followed by a text node in the turn wrapper.
    const replyBodies = (h) => {
      if (!S.replyBody) {
        const el = h.querySelector('.markdown') || h;
        return el && visible(el) ? [el] : [];
      }
      return [...h.querySelectorAll(S.replyBody)].filter(visible);
    };
    // UI chrome that is never part of the reply text.
    const uiSkip = (el) => ['BUTTON', 'GEM-ICON-BUTTON', 'MAT-ICON', 'SCRIPT', 'STYLE', 'SVG'].includes(el.tagName) ||
      el.getAttribute('aria-hidden') === 'true' ||
      el.classList.contains('code-block-decoration') ||
      el.classList.contains('cdk-visually-hidden') ||
      el.classList.contains('screen-reader');
    const codeText = (el) => {
      let out = '';
      const walk = (n) => {
        for (let c = n.firstChild; c; c = c.nextSibling) {
          if (c.nodeType === 3) out += c.textContent;
          else if (c.nodeType === 1) {
            if (uiSkip(c)) continue;
            if (c.tagName === 'BR') out += '\n';
            else walk(c);
          }
        }
      };
      walk(el);
      return out;
    };
    const structuredReplyText = (root) => {
      let out = '';
      const blocks = new Set(['P', 'DIV', 'LI', 'UL', 'OL', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TR', 'BLOCKQUOTE', 'PRE', 'TABLE', 'SECTION', 'ARTICLE']);
      const walk = (n) => {
        for (let c = n.firstChild; c; c = c.nextSibling) {
          if (c.nodeType === 3) { out += c.textContent; continue; }
          if (c.nodeType !== 1 || uiSkip(c)) continue;
          if (c.tagName === 'CODE-BLOCK') {
            const code = (S.replyCode && c.querySelector(S.replyCode)) || c.querySelector('pre') || c;
            out += '\n' + codeText(code) + '\n';
            continue;
          }
          if (c.tagName === 'BR') { out += '\n'; continue; }
          if (blocks.has(c.tagName)) { out += '\n'; walk(c); out += '\n'; }
          else walk(c);
        }
      };
      walk(root);
      return out.split('\n').map((l) => l.replace(/[ \t]+$/, '')).join('\n').replace(/\n{3,}/g, '\n\n').trim();
    };
    const replyBodyText = (bodies) => {
      if (!S.replyWalk) return bodies.map((b) => b.innerText || '').join('\n\n').trim();
      return bodies.map((b) => structuredReplyText(b)).join('\n\n').trim();
    };
    const replyText = (h) => {
      let el = h;
      if (/^H[1-6]$/.test(h.tagName)) el = h.parentElement;
      else if (!S.replyBody) el = h.querySelector('.markdown') || h;
      if (S.replyBody) {
        const bodies = replyBodies(h);
        if (!bodies.length) return '';
        return replyBodyText(bodies);
      }
      if (!el || !visible(el)) return '';
      return (el.innerText || '')
        .split('\n').filter((l) => !/^\s*(You|ChatGPT) said:\s*$/i.test(l)).join('\n').trim();
    };
    const turns = queryAll(S.assistantTurn).filter((h) => !h.closest(S.sidebar));
    // Agent Loop must capture only the reply to its verified user turn.
    // Do not inspect any reply text when that turn is missing, superseded, or unanswered.
    if (cfg.afterUserTurnId !== undefined) {
      const inspect = () => {
        if (location.origin !== cfg.expectedOrigin || pathNow() !== cfg.expectedPath) return fail('wrong-page');
        if (pick(S.stopButton) || pick(S.busy || [])) return fail('response-in-progress');
        const users = userMarkers();
        // Match either the stable turn wrapper or the message ID. An optimistic
        // message ID may change while the same turn is being rendered.
        const anchor = users.filter(h => userTurnId(h) === cfg.afterUserTurnId || turnKeyOf(h) === cfg.afterUserTurnId).at(-1);
        if (!anchor) return fail('reply-user-turn-unavailable');
        const lastUser = users.at(-1);
        if (lastUser !== anchor && userTurnId(lastUser) !== cfg.afterUserTurnId &&
            turnKeyOf(lastUser) !== cfg.afterUserTurnId &&
            !(turnKeyOf(anchor) && turnKeyOf(anchor) === turnKeyOf(lastUser))) return fail('reply-user-turn-mismatch');
        const last = queryAll(S.assistantTurn).filter(h => !h.closest(S.sidebar)).at(-1);
        if (!last || !(anchor.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_FOLLOWING)) return fail('no-replies-found');
        let text = '';
        if (S.replyBody) {
          const bodies = replyBodies(last);
          if (!bodies.length) return fail('no-replies-found');
          text = replyBodyText(bodies);
        } else {
          const el = /^H[1-6]$/.test(last.tagName) ? last.parentElement : last.querySelector('.markdown') || last;
          if (!el || !visible(el)) return fail('no-replies-found');
          text = el.innerText || '';
          // Remove only the actual heading, never matching lines inside code.
          if (/^H[1-6]$/.test(last.tagName)) {
            const heading = last.innerText || '';
            if (heading && text.startsWith(heading)) text = text.slice(heading.length).replace(/^\r?\n/, '');
          }
        }
        if (!text.trim()) return fail('no-replies-found');
        const turnKey = turnKeyOf(last) || last.closest('[data-message-id]')?.getAttribute('data-message-id') || userTurnId(anchor);
        if (!turnKey) return fail('reply-turn-identity-missing');
        const max = Math.max(1000, Math.min(200000, cfg.maxChars || 100000));
        return { status:'ok', clicked:false, text:text.slice(0,max), truncated:text.length>max, ...(text.length>max?{originalChars:text.length}:{}), turnKey, afterUserTurnId:cfg.afterUserTurnId };
      };
      let result = inspect();
      const temporary = x => ['reply-user-turn-unavailable','no-replies-found','reply-turn-identity-missing'].includes(x.code);
      // A single bounded DOM-mutation wait handles delayed rendering. No
      // polling, and never inspect a reply while generation has resumed.
      if (cfg.waitForReplyMs && temporary(result)) {
        await waitFor(() => !temporary(result = inspect()), Math.min(12000,cfg.waitForReplyMs));
      }
      return result;
    }
    for (let i = turns.length - 1; i >= 0; i--) {
      const text = replyText(turns[i]);
      if (!text) continue;
      const max = Math.max(1000, Math.min(200000, cfg.maxChars || 100000));
      const turnKey = turnKeyOf(turns[i]) ||
        turns[i].closest('[data-message-id]')?.getAttribute('data-message-id') ||
        `reply-turn-${turns.length}`;
      return { status: 'ok', clicked: false, text: text.slice(0, max), truncated: text.length > max, turnKey };
    }
    return fail('no-replies-found');
  }

  if (mode === 'rollover-collect') {
    // The conversation is full: copy the last N assistant replies, then press "Start new chat" once.
    if (pathNow() !== cfg.expectedPath) return fail('wrong-page');
    const notice = findLimitNotice();
    if (!notice) return { status: 'failed', code: 'limit-not-shown', clicked: false };
    // Live ChatGPT only mounts the turns near the viewport, and the newest turns are often the refused
    // prompts (no reply). Scroll up step by step until enough non-empty replies are seen, then restore.
    const want = cfg.maxReplies || 5;
    const seen = []; // [{ key, text }] oldest first
    const harvest = () => {
      const batch = [];
      for (const h of queryAll(S.assistantTurn)) {
        const body = /^H[1-6]$/.test(h.tagName) ? h.nextElementSibling : h;
        const text = (body?.innerText || '').trim();
        const key = h.closest('[data-turn-key]')?.getAttribute('data-turn-key') || h.closest('[data-message-id]')?.getAttribute('data-message-id') || text.slice(0, 64);
        if (text && !seen.some((x) => x.key === key)) batch.push({ key, text });
      }
      seen.unshift(...batch); // anything new found while scrolling up is older
    };
    const firstTurn = document.querySelector('[data-turn-key], [data-message-author-role], [data-conversation-role]');
    let scroller = document.querySelector('[class*="thread-scroll-container"]') || firstTurn?.parentElement || null;
    while (scroller && !scroller.matches('[class*="thread-scroll-container"]') && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    const startTop = scroller ? scroller.scrollTop : 0;
    harvest();
    for (let step = 0; scroller && seen.length < want && step < 30 && scroller.scrollTop > 0; step++) {
      scroller.scrollTop = Math.max(0, scroller.scrollTop - Math.round(scroller.clientHeight * 0.8));
      await wait(350);
      harvest();
    }
    if (scroller) { scroller.scrollTop = startTop; await wait(300); }
    const replies = seen.slice(-want).map((x) => x.text);
    if (!replies.length) return { status: 'failed', code: 'no-replies-found', clicked: false };
    const re = new RegExp(S.newChatButton, 'i');
    const label = (b) => (b.innerText || b.getAttribute('aria-label') || '').trim();
    let button = null;
    // Prefer the button inside the notice itself; climb a few levels from the notice text.
    for (let a = notice, i = 0; a && i < 6 && !button; i++, a = a.parentElement) {
      button = [...a.querySelectorAll('button, a')].find((b) => visible(b) && re.test(label(b)) && !inMessageContent(b) && !b.closest(S.sidebar)) || null;
    }
    if (!button) return { status: 'failed', code: 'new-chat-button-missing', clicked: false, replies: replies.length };
    button.click(); // exactly once
    return { status: 'ok', clicked: true, replies };
  }

  if (mode === 'rollover-send') {
    // Wait for the empty new-chat page that "Start new chat" opened, then submit there exactly once.
    // "Start new chat" carries the refused prompt over as a draft: that exact text (and only that)
    // is cleared; any other draft is left alone and nothing is sent.
    const carried = (cfg.carriedDraft || '').replace(/\s+/g, ' ').trim();
    const draftOk = (c) => !hasDraftAttachment(c) && (!hasDraftText(c) ||
      (!!carried && composerText(c).replace(/\s+/g, ' ').trim() === carried));
    const isNewChat = () => pathNow() !== cfg.oldPath && !/\/c\/[^/]+$/.test(pathNow()) &&
      !!pickComposer() && !composerDisabled(pickComposer()) && draftOk(pickComposer());
    if (!(await waitFor(isNewChat, cfg.pageTimeoutMs || 20000))) return { status: 'failed', code: 'new-chat-not-ready', clicked: false };
    await wait(1500); // the carried draft is restored a moment after the page appears
    const fresh = pickComposer();
    if (!fresh) return fail('input-unavailable');
    if (!draftOk(fresh)) return fail('draft-present', false, { draft: draftEvidence(fresh, 'rollover-send', hasDraftAttachment(fresh) ? 'attachment' : 'unexpected-carried-text') });
    if (hasDraftText(fresh)) {
      const key = (k, code, ctrlKey) => fresh.dispatchEvent(new KeyboardEvent('keydown', { key: k, code, ctrlKey, bubbles: true, cancelable: true }));
      key('a', 'KeyA', true);
      key('Backspace', 'Backspace', false);
      await waitFor(() => !composerText(fresh), 1500);
      if (composerText(fresh)) {
        fresh.focus();
        getSelection().selectAllChildren(fresh);
        document.execCommand('delete');
        await waitFor(() => !composerText(fresh), 1500);
      }
      if (composerText(fresh)) return fail('draft-present', false, { carriedDraft: true, draft: draftEvidence(fresh, 'rollover-send', 'carried-text-not-cleared') });
      await wait(300);
    }
    cfg.expectedPath = pathNow();
    cfg.newChat = true;
    mode = 'submit';
  }

  let pre = preflight();
  if (pre.code === 'input-unavailable') {
    await waitFor(() => (pre = preflight()).code !== 'input-unavailable', 3000);
  }
  if (pre.status !== 'ok') return pre;
  if (mode === 'probe') {
    return { status: 'ok', clicked: false, evidence: { state: 'COMPOSER_READY', userTurns: userTurns() } };
  }

  // ---- submit ----
  const composer = pre.composer;
  // Auto Pilot sends one plain-text line through the original paste/click path.
  // The prepared instruction and its hash stay unchanged in the orchestrator.
  // Only actual CR/LF separators change; JSON escapes and every other character remain intact.
  const simpleMission = cfg.preparedMission === true && cfg.singleLineMission === true && !cfg.newChat;
  const relayPaste = cfg.preparedMission === true && cfg.relayPaste === true && !simpleMission && !cfg.newChat;
  const command = simpleMission ? cfg.command.replace(/\r\n|[\r\n]/g, ' ') : cfg.command;
  const norm = (t) => t.replace(/^[\s\p{Default_Ignorable_Code_Point}]+|[\s\p{Default_Ignorable_Code_Point}]+$/gu, '').replace(/\s+/g, ' ');

  // Auto Pilot: no character-by-character comparison against the original
  // command. Keep only a coarse nonempty/truncation guard and protect against
  // a user editing the composer during the attempt. Manual/legacy sends stay exact.
  const minInsertedLength = simpleMission ? Math.max(1, Math.floor(norm(command).length * 0.95)) : 0;
  // Agent Loop trusts the host's Send control, not the shape of its paste.
  // A Send already available before insertion may be an unrecognized draft.
  const relaySend = c => {
    const b = pickNear(S.sendButton, c);
    return sendEnabled(b) && b !== pickNear(S.idleControl, c) && b !== pickNear(S.stopButton, c) ? b : null;
  };
  if (relayPaste && relaySend(composer)) return fail('draft-present', false, { draft: draftEvidence(composer, 'relay-preflight', 'send-already-enabled') });
  const inserted = () => simpleMission
    ? hasDraftText(composer) && norm(composerText(composer)).length >= minInsertedLength
    : norm(composerText(composer)) === norm(command);
  // Only Agent Loop accepts the result of its own text paste in any draft form.
  const unexpectedAttachment = () => !relayPaste && (hasDraftAttachment(composer)||hasPastedTextCard(composer));
  let userEdited = false;
  const inputGuard = new AbortController();
  if (simpleMission || relayPaste) {
    for (const type of ['beforeinput','input','paste','drop','keydown']) {
      composer.addEventListener(type, e => { if (e.isTrusted) userEdited = true; }, {capture:true, signal:inputGuard.signal});
    }
    if (relayPaste) for (const type of ['pointerdown','click','drop','change','paste','beforeinput']) {
      document.addEventListener(type,e=>{if(e.isTrusted && e.target instanceof Element && nearComposer(e.target,composer))userEdited=true;},{capture:true,signal:inputGuard.signal});
    }
  }
  try {
  // Insertion does not depend on keyboard focus (the operator's focus is in the side panel).
  // 1) a paste event, which ProseMirror-based composers handle through their own paste pipeline;
  // 2) fallback: execCommand('insertText').
  const insertMethods = [];
  if (isTextarea(composer)) {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(composer, command);
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    insertMethods.push('textarea-value');
  } else {
    const dt = new DataTransfer();
    dt.setData('text/plain', command);
    const pasteHandled = !composer.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    insertMethods.push('paste-event');
    if (!relayPaste) await waitFor(() => hasDraftText(composer) || pathNow() !== cfg.expectedPath, pasteHandled ? 3000 : 600);
    if (!relayPaste && !pasteHandled && !hasDraftContent(composer) && !userEdited && pathNow() === cfg.expectedPath &&
      pickComposer() === composer && document.hasFocus()) {
      composer.focus();
      const range = document.createRange();
      range.selectNodeContents(composer);
      range.collapse(false);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      document.execCommand('insertText', false, command);
      insertMethods.push('execCommand');
    }
  }
  // A multiline mission paste can render in stages. The first visible text
  // is not evidence that the whole instruction was inserted. Wait on DOM
  // changes for the complete normalized command, never paste it a second time.
  if (!relayPaste && cfg.preparedMission === true && !cfg.newChat) {
    await waitFor(() => pathNow() !== cfg.expectedPath || pickComposer() !== composer ||
      composerDisabled(composer) || unexpectedAttachment() || userEdited ||
      responseInProgress(composer) || inserted(), 10000);
    if (pathNow() !== cfg.expectedPath) return fail('wrong-page', false, { insertMethods });
    if (pickComposer() !== composer || composerDisabled(composer)) return fail('input-unavailable', false, { insertMethods });
    if (unexpectedAttachment()) return fail('draft-present', false, { insertMethods, draft: draftEvidence(composer, 'mission-insertion', 'attachment') });
    if (responseInProgress(composer)) return fail('response-in-progress', false, { insertMethods });
  }
  await wait(simpleMission ? 350 : 80);
  const insertedSnapshot = simpleMission ? composerText(composer) : null;

  // Removes only text we inserted (the composer was verified empty before insertion).
  async function clearOwnText() {
    if (pathNow() !== cfg.expectedPath || pickComposer() !== composer || hasDraftAttachment(composer) || hasPastedTextCard(composer) || norm(composerText(composer)) !== norm(command)) return false;
    if (isTextarea(composer)) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(composer, '');
      composer.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      const key = (k, code, ctrlKey) => composer.dispatchEvent(new KeyboardEvent('keydown', { key: k, code, ctrlKey, bubbles: true, cancelable: true }));
      key('a', 'KeyA', true);
      key('Backspace', 'Backspace', false);
      await wait(80);
      if (norm(composerText(composer)) === norm(command) && !hasDraftAttachment(composer) && document.hasFocus() &&
        pathNow() === cfg.expectedPath && pickComposer() === composer) {
        composer.focus();
        getSelection().selectAllChildren(composer);
        document.execCommand('delete');
      }
    }
    await wait(80);
    return !hasDraftText(composer);
  }

  if ((simpleMission || relayPaste) && userEdited) return fail('draft-present', false, { insertMethods, draft: draftEvidence(composer, 'submit-before-click', 'user-edited') });
  if (!relayPaste && !inserted()) {
    const cleaned = simpleMission ? false : await clearOwnText();
    return fail('insert-mismatch', false, { insertMethods, cleaned, expectedLength: norm(command).length, observedLength: norm(composerText(composer)).length, previousState: 'INPUT_INSERTED' });
  }

  // Send button usually enables a moment after input.
  let send = null;
  await waitFor(() => pathNow() !== cfg.expectedPath || pickComposer() !== composer ||
    responseInProgress(composer) || (relayPaste && userEdited) || sendEnabled((send = relayPaste ? relaySend(composer) : pickNear(S.sendButton, composer))), cfg.preparedMission === true ? 10000 : 5000);
  if (pathNow() !== cfg.expectedPath) return fail('wrong-page', false, { insertMethods });
  if (pickComposer() !== composer || composerDisabled(composer)) return fail('input-unavailable', false, { insertMethods });
  if ((relayPaste ? userEdited : simpleMission ? userEdited || !inserted() || composerText(composer) !== insertedSnapshot : !inserted()) || unexpectedAttachment()) {
    return fail('draft-present', false, { insertMethods, draft: draftEvidence(composer, 'submit-before-click', hasDraftAttachment(composer) ? 'attachment' : 'composer-changed') });
  }
  if (responseInProgress(composer)) {
    const cleaned = relayPaste ? false : await clearOwnText();
    return fail('response-in-progress', false, { insertMethods, cleaned });
  }
  if (!sendEnabled(send = relayPaste ? relaySend(composer) : pickNear(S.sendButton, composer))) {
    const cleaned = relayPaste ? false : await clearOwnText();
    return fail('submit-unavailable', false, { insertMethods, cleaned, previousState: 'INPUT_INSERTED' });
  }

  const before = userTurns();
  const idsBefore = new Set(userTurnIds());
  const turnKeysBefore = relayPaste ? new Set(userMarkers().map(turnKeyOf).filter(Boolean)) : null;
  const previousUserTurnIds = relayPaste ? [...new Set(userMarkers().slice(-64).flatMap(userTurnAliases))].slice(-64) : null;
  send.click(); // exactly once
  const clickedAt = Date.now();

  const evidence = () => {
    const c = pickComposer();
    const lastId = userTurnIds().at(-1);
    const stableKey = relayPaste ? turnKeyOf(userMarkers().at(-1)) : null;
    return {
      userTurnsBefore: before,
      userTurnsAfter: userTurns(),
      newUserTurnIdentity: idsBefore.size > 0 && !!lastId && !idsBefore.has(lastId),
      submittedUserTurnId: lastId && !idsBefore.has(lastId) ? (stableKey && !turnKeysBefore?.has(stableKey) ? stableKey : lastId) : null,
      ...(relayPaste ? { submittedUserTurnAliases:userTurnAliases(userMarkers().at(-1)), previousUserTurnIds } : {}),
      composerCleared: !!c && !hasDraftContent(c) && (!relayPaste || !relaySend(c)),
      generatingIndicator: responseInProgress(c),
      pathUnchanged: pathNow() === cfg.expectedPath,
    };
  };
  // In a new chat the path moving to /c/<id> IS the evidence that the first message was accepted.
  const newChatPath = () => (cfg.newChat && /\/c\/[^/]+$/.test(pathNow()) ? pathNow() : null);
  const confirmed = (e) => (cfg.newChat
    ? e.composerCleared && !!newChatPath()
    : e.pathUnchanged && e.composerCleared && (e.userTurnsAfter > e.userTurnsBefore || e.newUserTurnIdentity));
  let pathChanged = false;
  await waitFor(() => (!cfg.newChat && (pathChanged ||= pathNow() !== cfg.expectedPath)) || confirmed(evidence()), cfg.verifyTimeoutMs || 20000);
  // Freebuff first renders the new user turn WITHOUT data-msg-id/data-run-id and replaces
  // it with the identified turn after the server accepts it. When the send is already
  // verified but the new turn has no identity yet, wait (bounded, event-driven) for it.
  if (!pathChanged && relayPaste && confirmed(evidence()) && !evidence().submittedUserTurnId) {
    await waitFor(() => (pathChanged ||= pathNow() !== cfg.expectedPath) || !!evidence().submittedUserTurnId,
      cfg.identityTimeoutMs || Math.min(8000, cfg.verifyTimeoutMs || 8000));
  }
  const e = { ...evidence(), msToEvidence: Date.now() - clickedAt, insertMethods, previousState: 'SEND_ATTEMPTED', newPath: newChatPath(), ...(simpleMission ? { verificationMode:'simple-mission', expectedLength:norm(command).length, insertedLength:norm(insertedSnapshot).length } : {}), ...(relayPaste ? { verificationMode:'relay-send-ready', expectedLength:command.length } : {}) };
  if (!pathChanged && confirmed(e)) return { status: 'verified', clicked: true, evidence: { ...e, state: 'SUBMISSION_VERIFIED' } };
  return { status: 'unverified', code: 'unknown-outcome', clicked: true, evidence: { ...e, state: 'SUBMISSION_UNKNOWN' } };
  } finally { inputGuard.abort(); }
}
