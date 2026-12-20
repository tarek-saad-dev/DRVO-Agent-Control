// Injected via chrome.scripting.executeScript (serialized function + args).
// Watches permitted composer/control UI only. Never reads message text, never types, never clicks.
// Each exported function must be FULLY SELF-CONTAINED: Chrome serializes only the function
// source, so nothing may be referenced from module scope (same rule as page-agent.js).

/** Attach (or replace) a single observer in this document. Returns immediately. */
export function attachReadinessObserver(cfg) {
  const KEY = '__drvoReadinessObserver';
  const pathNow = () => {
    const p = location.pathname.replace(/\/+$/, '');
    const q = String(cfg.expectedPath || '').split('?')[1];
    if (!q) return p;
    const expected = new URLSearchParams(q);
    const current = new URLSearchParams(location.search);
    return `${p || '/'}?${[...expected.keys()].map(k => `${k}=${current.get(k) ?? ''}`).join('&')}`;
  };
  const visible = (el) => !!el && !el.closest('[hidden], [inert], [aria-hidden="true"]') &&
    el.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true });
  const pick = (list, accept = () => true) => {
    for (const sel of list) {
      for (const el of document.querySelectorAll(sel)) if (visible(el) && accept(el)) return el;
    }
    return null;
  };
  const fingerprint = (S) => {
    const composer = pick(S.composer, (el) => !el.closest(S.composerExclude));
    const text = composer ? (composer.tagName === 'TEXTAREA' ? composer.value : composer.innerText || '') : '';
    const editableValues = S.composerEditable || ['true'];
    const disabled = composer
      ? (composer.tagName === 'TEXTAREA'
        ? composer.disabled || composer.readOnly
        : !editableValues.includes(composer.getAttribute('contenteditable')) || composer.getAttribute('aria-disabled') === 'true')
      : true;
    const stop = pick(S.stopButton.filter((selector) => selector !== 'button[aria-label="Stop"]')) || pick(S.busy || []);
    const send = pick(S.sendButton);
    const idle = pick(S.idleControl);
    const alerts = document.querySelectorAll(S.banners).length;
    const attachments = document.querySelectorAll(S.draftAttachment.join(',') || '[data-drvo-no-match]').length;
    const files = [...document.querySelectorAll('input[type="file"]')].reduce((n, input) => n + (input.files?.length || 0), 0);
    const latest = list => [...document.querySelectorAll(Array.isArray(list) ? list.join(',') : list)].filter(el=>!el.closest(S.sidebar)).at(-1);
    const identityOf = (el, sel, attr) => el.closest(sel)?.getAttribute(attr);
    const turnIdentity = S.turnIdentity || [
      { sel: '[data-message-id]', attr: 'data-message-id' },
      { sel: '[data-turn-key]', attr: 'data-turn-key' },
      { sel: '[data-msg-id]', attr: 'data-msg-id' },
      { sel: '[data-run-id]', attr: 'data-run-id' },
    ];
    const identity = el => el ? [...turnIdentity.map(item => identityOf(el, item.sel, item.attr)),el.getAttribute('aria-busy')||el.closest('[aria-busy]')?.getAttribute('aria-busy'),el.childElementCount,visible(el)].join(':') : '';
    const turns = stop ? '' : [identity(latest(S.userTurn)),identity(latest(S.assistantTurn))].join('|');
    return [pathNow(), document.readyState, !!composer, text.length, /[^\s\p{Default_Ignorable_Code_Point}]/u.test(text),
      disabled, !!stop, !!send && !send.disabled && send.getAttribute('aria-disabled') !== 'true', !!idle, alerts, attachments, files, turns].join('|');
  };

  const prev = globalThis[KEY];
  if (prev?.token === cfg.token && prev.origin === cfg.expectedOrigin && prev.path === cfg.expectedPath) {
    return { attached: true, duplicate: true };
  }
  prev?.disconnect();

  let last = '';
  let scheduled = false;
  const emit = () => {
    const fp = fingerprint(cfg.selectors);
    if (fp === last) return;
    last = fp;
    try {
      chrome.runtime.sendMessage({
        type: 'readiness.hint',
        token: cfg.token,
        path: pathNow(),
        origin: location.origin,
      }, () => void chrome.runtime.lastError);
    } catch { /* extension context gone */ }
    if (location.origin !== cfg.expectedOrigin || pathNow() !== cfg.expectedPath) disconnect();
  };
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => { scheduled = false; emit(); });
  };

  const obs = new MutationObserver(schedule);
  obs.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['aria-label', 'aria-disabled', 'disabled', 'hidden', 'contenteditable', 'data-testid', 'aria-busy', 'aria-hidden', 'data-turn-key', 'data-message-id', 'data-msg-id', 'data-run-id', 'data-empty', 'data-conversation-role', 'data-message-author-role'],
  });
  const onGone = () => disconnect();
  window.addEventListener('pagehide', onGone);
  window.addEventListener('popstate', schedule);
  document.addEventListener('input', schedule, true);
  document.addEventListener('change', schedule, true);

  function disconnect() {
    obs.disconnect();
    window.removeEventListener('pagehide', onGone);
    window.removeEventListener('popstate', schedule);
    document.removeEventListener('input', schedule, true);
    document.removeEventListener('change', schedule, true);
    if (globalThis[KEY]?.token === cfg.token) delete globalThis[KEY];
  }

  globalThis[KEY] = { token: cfg.token, origin: cfg.expectedOrigin, path: cfg.expectedPath, disconnect };
  emit();
  return { attached: true, duplicate: false };
}

export function detachReadinessObserver(cfg) {
  const prev = globalThis['__drvoReadinessObserver'];
  if (!prev) return { detached: false };
  if (cfg?.token && prev.token !== cfg.token) return { detached: false, stale: true };
  prev.disconnect();
  return { detached: true };
}
