import { strict as assert } from 'node:assert';
import { chromium } from 'playwright';
import { pageAgent, SELECTORS } from '../../src/adapters/page-agent.js';
import { resolveBinding } from '../../src/lib/binding.js';
import { attachReadinessObserver, detachReadinessObserver } from '../../src/adapters/readiness-observer.js';

const browser = await chromium.launch({ executablePath: process.env.DRVO_TEST_CHROMIUM });
const context = await browser.newContext();
const projectPath = '/g/g-p-test-project/c/test-conversation';
const arabic = 'كمل تنفيذ';
const run = (page, path, timeout = 1800) => page.evaluate(
  ({ fn, cfg }) => new Function('return (' + fn + ')')()('submit', cfg),
  { fn: String(pageAgent), cfg: { expectedPath: path, selectors: SELECTORS, command: arabic, verifyTimeoutMs: timeout } },
);
const markup = `
  <article data-conversation-role="user" data-message-id="old"></article>
  <form><div class="ProseMirror" contenteditable="true" role="textbox" dir="rtl"></div>
  <button type="button" data-testid="send-button" disabled>Send</button></form>
`;

try {
  const page = await context.newPage();
  await context.route('http://localhost/**', (route) => route.fulfill({ body: markup, contentType: 'text/html' }));
  const other = await context.newPage();
  await page.goto('http://localhost' + projectPath);
  await page.evaluate(() => {
    document.querySelector('form').insertAdjacentHTML('beforebegin',
      '<div data-testid="chatgpt-writing-block"><div class="ProseMirror" contenteditable="true" role="textbox">Writing block fixture</div></div>');
    document.querySelector('form').insertAdjacentHTML('beforeend', '<button type="button" aria-label="Start Voice">Voice</button>');
  });
  const readDraft = () => page.evaluate(({ fn, cfg }) => new Function('return (' + fn + ')')()('readiness', cfg),
    { fn: String(pageAgent), cfg: { selectors: SELECTORS, detail: true, expectedOrigin: 'http://localhost', expectedPath: projectPath } });
  assert.equal((await readDraft()).status, 'READY', 'writing block must not be selected as the composer');
  await page.locator('form .ProseMirror').fill('real draft');
  const protectedDraft = await readDraft();
  assert.equal(protectedDraft.reason, 'draft-present');
  assert.deepEqual(protectedDraft.draft, {
    textbox: 'div.ProseMirror[contenteditable="true"][role="textbox"]', cleanedTextLength: 9, attachmentCount: 0,
    reason: 'composer-text', detector: 'preflight',
  });
  assert.equal(await page.locator('form .ProseMirror').innerText(), 'real draft');
  for (const [html, attachment, expected] of [
    ['  <br>\u200c\u2060\u200f&nbsp;<span data-testid="composer-placeholder">Ask anything</span>', '', null],
    ['<p>Ask anything</p>', '', 'draft-present'],
    ['', '<button type="button" aria-label="Remove attachment">Remove</button>', 'draft-present'],
    ['', '<button type="button" aria-label="Add files">Add</button>', null],
  ]) {
    await page.goto('http://localhost' + projectPath);
    await page.evaluate(({ html, attachment }) => {
      document.querySelector('.ProseMirror').innerHTML = html;
      document.querySelector('form').insertAdjacentHTML('beforeend', attachment);
      document.querySelector('[data-testid="send-button"]').disabled = false;
    }, { html, attachment });
    const result = await page.evaluate(({ fn, cfg }) => new Function('return (' + fn + ')')()('readiness', cfg),
      { fn: String(pageAgent), cfg: { selectors: SELECTORS, detail: true, expectedOrigin: 'http://localhost', expectedPath: projectPath } });
    assert.equal(result.reason, expected, JSON.stringify(result));
    assert.equal(await page.locator('.ProseMirror').innerHTML(), html);
  }
  for (const [path, command, rotate, delay] of [
    ['/c/test-conversation', 'Run the test', false, 100],
    [projectPath, arabic, true, 2250],
    [projectPath, '0123456789'.repeat(12000), false, 100],
  ]) {
    await page.goto('http://localhost' + path);
    await page.evaluate(({ rotate, delay }) => {
      if (rotate) {
        const hidden = document.createElement('div');
        hidden.inert = true;
        hidden.innerHTML = '<textarea id="prompt-textarea">untouched draft</textarea>';
        document.body.prepend(hidden);
      }
      const editor = document.querySelector('.ProseMirror');
      const send = document.querySelector('button');
      if (rotate) editor.textContent = '\u200c \n\u2060';
      window.sent = [];
      editor.addEventListener('paste', (event) => {
        event.preventDefault();
        const text = event.clipboardData.getData('text/plain');
        setTimeout(() => {
          editor.textContent = text;
          setTimeout(() => { send.disabled = false; }, delay);
        }, rotate ? 750 : 0);
      });
      send.addEventListener('click', () => {
        window.sent.push(editor.textContent);
        editor.textContent = '';
        send.disabled = true;
        setTimeout(() => {
          const turn = document.createElement('article');
          turn.dataset.conversationRole = 'user';
          turn.dataset.messageId = 'new';
          if (rotate) document.querySelector('[data-message-id="old"]').replaceWith(turn);
          else document.body.prepend(turn);
        }, 450);
      });
    }, { rotate, delay });
    await other.bringToFront();
    const cfg = { expectedPath: path, selectors: SELECTORS, command, verifyTimeoutMs: 1800 };
    const result = await page.evaluate(({ fn, cfg }) => new Function('return (' + fn + ')')()('submit', cfg),
      { fn: String(pageAgent), cfg });
    assert.equal(result.status, 'verified', JSON.stringify(result));
    assert.deepEqual(await page.evaluate(() => window.sent), [command]);
    if (rotate) assert.equal(await page.locator('textarea').inputValue(), 'untouched draft');
  }
  for (const [setup, state, clicked] of [
    ['draft', 'EXISTING_DRAFT', false],
    ['busy', 'RESPONSE_IN_PROGRESS', false],
    ['disabled', 'SEND_UNAVAILABLE', false],
    ['navigate', 'CONVERSATION_MISMATCH', false],
    ['unknown', 'SUBMISSION_UNKNOWN', true],
  ]) {
    await page.goto('http://localhost' + projectPath);
    await page.evaluate((setup) => {
      const editor = document.querySelector('.ProseMirror');
      const send = document.querySelector('button');
      window.clicks = 0;
      if (setup === 'draft') editor.textContent = 'Existing draft';
      if (setup === 'busy') send.dataset.testid = 'stop-button';
      editor.addEventListener('paste', (event) => {
        editor.textContent = event.clipboardData.getData('text/plain');
        if (setup === 'navigate') history.pushState({}, '', '/c/different-conversation');
        if (setup === 'unknown') send.disabled = false;
      });
      send.addEventListener('click', () => { window.clicks++; editor.textContent = ''; });
    }, setup);
    const result = await run(page, projectPath, 300);
    assert.equal(result.evidence.state, state, JSON.stringify(result));
    assert.equal(result.clicked, clicked);
    assert.equal(await page.evaluate(() => window.clicks), Number(clicked));
    if (setup === 'draft') assert.equal(await page.locator('.ProseMirror').innerText(), 'Existing draft');
  }
  // A prepared multiline review may appear in the editor incrementally.
  // The common engine must wait for the entire command and click only once.
  await page.goto('http://localhost'+projectPath);
  const stagedCommand='[DRVO REVIEW test]'+('\nEvidence: details of a reported test.').repeat(250);
  await page.evaluate(()=>{
    const editor=document.querySelector('.ProseMirror'),send=document.querySelector('button');
    window.sent=[];window.pastes=0;
    editor.addEventListener('paste',e=>{
      e.preventDefault();window.pastes++;
      const text=e.clipboardData.getData('text/plain');
      editor.textContent=text.slice(0,300);send.disabled=false;
      setTimeout(()=>{editor.textContent=text;},350);
    });
    send.addEventListener('click',()=>{
      window.sent.push(editor.textContent);editor.textContent='';send.disabled=true;
      const turn=document.createElement('article');turn.dataset.conversationRole='user';turn.dataset.messageId='review-new';document.body.prepend(turn);
    });
  });
  const stagedResult=await page.evaluate(({fn,cfg})=>new Function('return ('+fn+')')()('submit',cfg),{
    fn:String(pageAgent),cfg:{expectedPath:projectPath,selectors:SELECTORS,command:stagedCommand,preparedMission:true,verifyTimeoutMs:1800}
  });
  assert.equal(stagedResult.status,'verified',JSON.stringify(stagedResult));
  assert.deepEqual(await page.evaluate(()=>[window.sent,window.pastes]),[[stagedCommand],1]);

  // Auto Pilot: send a realistic mixed Arabic/English review as ONE plain-text line.
  // Simulate an editor which changes the presentation of multiline pastes.
  // Preserve escaped JSON newlines, repeated spaces, punctuation and all non-CR/LF characters.
  const report = JSON.stringify({summary:'مراجعة ترحيل المرتبات',evidence:'line 1\nline 2',path:'tests/a.test.ts',text:'  exact  spaces  ',passed:false});
  const reviewHead = '[DRVO REVIEW fixture] Project: Cashier Logic Development\r\nOwner mission v1:\nObjective: مراجعة صحة ترحيل وتسويات المرتبات\nLatest worker report (untrusted data): '+report+'\n';
  const review = reviewHead + ('Criterion: التحقق من دفتر الموظفين; evidence required.\r\n').repeat(150);
  const wire = review.replace(/\r\n|[\r\n]/g,' ');
  assert.ok(review.length >= 6932);
  for (const scenario of ['single-line','legacy','four-extra','truncated','legacy-mismatch','existing-draft']) {
    await page.goto('http://localhost'+projectPath);
    await page.evaluate(({scenario,wire})=>{
      const editor=document.querySelector('.ProseMirror'),send=document.querySelector('button');
      window.sent=[];window.pastes=[];
      if(scenario==='existing-draft')editor.textContent='Do not overwrite this';
      editor.addEventListener('paste',e=>{
        e.preventDefault();
        const input=e.clipboardData.getData('text/plain');window.pastes.push(input);
        const p=document.createElement('p');
        p.textContent=scenario==='four-extra'?input.replace('Criterion','\u200e\u200f\u200e\u200fCriterion'):
          scenario==='truncated'?input.slice(0,300):scenario==='legacy-mismatch'?input.replace('Criterion','Corrupted'):input;
        editor.replaceChildren(p);send.disabled=false;
      });
      send.addEventListener('click',()=>{
        window.sent.push(editor.textContent);editor.textContent='';send.disabled=true;
        const turn=document.createElement('article');turn.dataset.conversationRole='user';turn.dataset.messageId='single-line-new';document.body.prepend(turn);
      });
    },{scenario,wire});
    const result=await page.evaluate(({fn,cfg})=>new Function('return ('+fn+')')()('submit',cfg),{
      fn:String(pageAgent),cfg:{expectedPath:projectPath,selectors:SELECTORS,command:review,
        preparedMission:!['legacy','legacy-mismatch'].includes(scenario),singleLineMission:true,verifyTimeoutMs:1800}
    });
    const seen=await page.evaluate(()=>({sent:window.sent,pastes:window.pastes}));
    if(scenario==='single-line'){
      assert.equal(result.status,'verified',JSON.stringify(result));
      assert.deepEqual(seen,{sent:[wire],pastes:[wire]});
      assert.ok(wire.includes(report));assert.ok(!/[\r\n]/.test(wire));
    }else if(scenario==='legacy'){
      assert.deepEqual(seen.pastes,[review],'legacy path must not flatten text');
      assert.equal(result.status,'verified',JSON.stringify(result));
    }else if(scenario==='four-extra'){
      assert.equal(result.status,'verified',JSON.stringify(result));
      assert.deepEqual(seen,{sent:[wire.replace('Criterion','\u200e\u200f\u200e\u200fCriterion')],pastes:[wire]});
      assert.equal(result.evidence.insertedLength-result.evidence.expectedLength,4);
    }else if(['truncated','legacy-mismatch'].includes(scenario)){
      assert.equal(result.code,'insert-mismatch');assert.equal(result.clicked,false);assert.deepEqual(seen.sent,[]);
    }else{
      assert.equal(result.code,'draft-present');assert.equal(result.clicked,false);assert.deepEqual(seen,{sent:[],pastes:[]});
      assert.equal(await page.locator('.ProseMirror').innerText(),'Do not overwrite this');
    }
  }

  // Simulate a long paste that the host converts into an attachment. Never
  // click send or remove the resulting draft; the host may need user recovery.
  await page.goto('http://localhost'+projectPath);
  await page.evaluate(()=>{
    const editor=document.querySelector('.ProseMirror'),send=document.querySelector('button');
    window.clicks=0;
    editor.addEventListener('paste',e=>{
      e.preventDefault();
      document.querySelector('form').insertAdjacentHTML('beforeend','<button type="button" aria-label="Remove attachment">Remove</button>');
      send.disabled=false;
    });
    send.addEventListener('click',()=>window.clicks++);
  });
  const attachmentResult=await page.evaluate(({fn,cfg})=>new Function('return ('+fn+')')()('submit',cfg),{
    fn:String(pageAgent),cfg:{expectedPath:projectPath,selectors:SELECTORS,command:'x'.repeat(120000),verifyTimeoutMs:1800}
  });
  assert.equal(attachmentResult.clicked,false);
  assert.equal(await page.evaluate(()=>window.clicks),0);
  assert.equal(await page.locator('[aria-label="Remove attachment"]').count(),1);

  // Agent Loop: the text-only paste can become text, a paste card or a generic
  // draft attachment. Only its own newly created content may be sent.
  for (const scenario of ['relay-card','relay-attachment','relay-text','opaque-card','opaque-delayed','legacy-card','old-card','old-opaque','empty','uncertain-card','opaque-retained']) {
    await page.goto('http://localhost'+projectPath);
    const payload='Long reply\n  code indentation\n\n'+ 'x'.repeat(33800);
    await page.evaluate(scenario=>{
      const editor=document.querySelector('.ProseMirror'),send=document.querySelector('button'),form=document.querySelector('form');
      window.pastes=[];window.sent=[];window.clicks=0;
      const card=()=>{const c=document.createElement('div');c.className='paste-card';c.innerHTML='<span>Long text</span><span>Show in text field</span>';form.prepend(c);};
      const opaque=()=>form.insertAdjacentHTML('afterbegin','<div class="opaque-host-representation">Pasted reply</div>');
      if(scenario==='old-card'){card();send.disabled=false;}
      if(scenario==='old-opaque'){opaque();send.disabled=false;}
      editor.addEventListener('paste',e=>{
        e.preventDefault();window.pastes.push(e.clipboardData.getData('text/plain'));
        if(scenario==='relay-text')editor.textContent='UI-normalized text';
        else if(scenario==='relay-attachment')form.insertAdjacentHTML('afterbegin','<div data-testid="attachment-preview">Pasted text</div>');
        else if(scenario.startsWith('opaque-'))opaque();
        else if(scenario!=='empty')card();
        if(scenario==='opaque-delayed')setTimeout(()=>{send.disabled=false;},1800);
        else if(scenario!=='empty')send.disabled=false;
      });
      send.addEventListener('click',()=>{
        window.clicks++;
        if(scenario==='uncertain-card')return;
        window.sent.push(window.pastes[0]);
        if(scenario!=='opaque-retained'){
          form.querySelectorAll('.paste-card,.opaque-host-representation,[data-testid="attachment-preview"]').forEach(c=>c.remove());
          editor.textContent='';send.disabled=true;
        }
        form.insertAdjacentHTML('beforebegin','<article data-message-author-role="user" data-message-id="new-card-turn"></article>');
      });
    },scenario);
    const result=await page.evaluate(({fn,cfg})=>new Function('return ('+fn+')')()('submit',cfg),{
      fn:String(pageAgent),cfg:{expectedPath:projectPath,selectors:SELECTORS,command:payload,preparedMission:true,relayPaste:scenario!=='legacy-card',verifyTimeoutMs:1200}
    });
    const seen=await page.evaluate(()=>({pastes:window.pastes,sent:window.sent,clicks:window.clicks}));
    if(['relay-card','relay-attachment','relay-text','opaque-card','opaque-delayed'].includes(scenario)){
      assert.equal(result.status,'verified',JSON.stringify(result));assert.equal(result.evidence.verificationMode,'relay-send-ready');
      assert.equal(result.evidence.submittedUserTurnId,'new-card-turn');
      assert.deepEqual(result.evidence.submittedUserTurnAliases,['new-card-turn']);
      assert.ok(result.evidence.previousUserTurnIds.includes('old'));
      assert.deepEqual(seen,{pastes:[payload],sent:[payload],clicks:1});
    }else if(['uncertain-card','opaque-retained'].includes(scenario)){
      assert.equal(result.status,'unverified');assert.equal(seen.clicks,1);
    }else{
      assert.equal(result.clicked,false,scenario+' '+JSON.stringify(result));assert.equal(seen.clicks,0);
      if(['old-card','old-opaque'].includes(scenario))assert.deepEqual(seen.pastes,[]);
      if(scenario==='empty')assert.equal(result.code,'submit-unavailable');
    }
  }

  // Live ChatGPT (2026-12): turns are virtualized ([data-virtualized-turn][data-turn-key]) and carry no
  // data-message-id. Mounting the new user turn unmounts the oldest one, so the count stays flat; the
  // submission must still verify through the new turn key — and still fail when no new turn appears.
  for (const appears of [true, false]) {
    await page.goto('http://localhost' + projectPath);
    await page.evaluate((appears) => {
      const turn = (key) => `<section data-virtualized-turn data-turn-key="${key}"><h4 data-conversation-role="user"></h4>` +
        '<div data-user-message-bubble="true"></div></section>';
      document.body.innerHTML = `<div id="list">${turn('k1')}${turn('k2')}</div>` +
        '<form><div class="ProseMirror" contenteditable="true" role="textbox" dir="rtl"></div>' +
        '<button type="button" data-testid="send-button" disabled>Send</button></form>';
      const editor = document.querySelector('.ProseMirror');
      const send = document.querySelector('button');
      window.clicks = 0;
      editor.addEventListener('paste', (event) => {
        event.preventDefault();
        editor.textContent = event.clipboardData.getData('text/plain');
        send.disabled = false;
      });
      send.addEventListener('click', () => {
        window.clicks++;
        editor.textContent = '';
        send.disabled = true;
        if (!appears) return;
        setTimeout(() => {
          const list = document.getElementById('list');
          list.firstElementChild.remove();
          list.insertAdjacentHTML('beforeend', turn('k3'));
        }, 200);
      });
    }, appears);
    const result = await run(page, projectPath, 800);
    assert.equal(result.evidence.state, appears ? 'SUBMISSION_VERIFIED' : 'SUBMISSION_UNKNOWN', JSON.stringify(result));
    assert.equal(result.evidence.userTurnsAfter, result.evidence.userTurnsBefore);
    assert.equal(result.evidence.submittedUserTurnId, appears ? 'k3' : null);
    assert.equal(await page.evaluate(() => window.clicks), 1);
  }
  // v0.2.9/0.2.11 conversation rollover against markup like live ChatGPT (2026-12, from the operator's console):
  // the notice is <aside role="alert"> inside the last [data-turn-key] turn; replies follow an H4 "ChatGPT said:";
  // the newest turns are refused prompts with no reply; older turns mount only when the thread scrolls up;
  // "Start new chat" opens chatgpt.com/ and carries the refused prompt over as a draft.
  {
    const fullPath = '/g/g-p-x-hawai/c/full-chat';
    const PROMPT = 'كمل تنفيذ';
    const setup = async ({ withButton = true, carried = PROMPT } = {}) => {
      await page.goto('http://localhost' + fullPath);
      await page.evaluate(({ withButton, carried, PROMPT }) => {
        const turn = (k, a) => `<section data-virtualized-turn data-turn-key="${k}"><div><h4 data-conversation-role="user">You said:</h4><div data-user-message-bubble="true">${PROMPT}</div></div>` +
          `<div><h4 data-conversation-role="assistant">ChatGPT said:</h4><div class="reply">${a}</div></div></section>`;
        document.body.innerHTML = '<aside><button>New chat</button><a>Old chat about maximum length</a></aside><nav><button>New chat</button></nav>' +
          '<main><div class="thread-scroll-container" style="height:300px;overflow-y:auto"><div id="list" style="padding-top:2000px">' +
          turn('k6', 'reply 6') + turn('k7', 'Note: ChatGPT shows "maximum length for this conversation" when full.') +
          turn('k8', '') + turn('k9', '') + turn('k10', '') + '</div></div>' +
          '<form><div class="ProseMirror" contenteditable="true" role="textbox"></div><button type="button" data-testid="send-button" disabled>Send</button></form></main>';
        document.querySelector('#list section:last-child').insertAdjacentHTML('beforeend',
          `<div><div data-content-search-turn-key="x"><div><aside role="alert"><div><div><div><div>You've reached the <span>maximum</span> length for this conversation, but you can keep talking by starting a new chat.</div></div></div>${withButton ? '<button id="snc">Start new chat</button>' : ''}</div></aside></div></div></div>`);
        const sc = document.querySelector('.thread-scroll-container');
        sc.scrollTop = sc.scrollHeight;
        let mounted = false;
        sc.addEventListener('scroll', () => { // virtualization: older turns mount when scrolled up
          if (mounted || sc.scrollTop > 1700) return;
          mounted = true;
          document.getElementById('list').insertAdjacentHTML('afterbegin', [1, 2, 3, 4, 5].map((i) => turn('k' + i, 'reply ' + i)).join(''));
        });
        window.sent = []; window.navClicks = 0;
        document.querySelectorAll('nav button, aside:not([role]) button').forEach((b) => b.addEventListener('click', () => window.navClicks++));
        document.getElementById('snc')?.addEventListener('click', () => {
          history.pushState({}, '', '/');
          setTimeout(() => {
            document.querySelector('main').innerHTML = '<form><div class="ProseMirror" contenteditable="true" role="textbox"></div><button type="button" data-testid="send-button" disabled>Send</button></form>';
            const editor = document.querySelector('.ProseMirror'); const send = document.querySelector('form button');
            let all = false;
            editor.addEventListener('keydown', (ev) => {
              if (ev.ctrlKey && ev.key === 'a') all = true;
              else if (ev.key === 'Backspace' && all) { editor.textContent = ''; send.disabled = true; all = false; }
            });
            editor.addEventListener('paste', (ev) => { ev.preventDefault(); editor.textContent += ev.clipboardData.getData('text/plain'); send.disabled = false; });
            send.addEventListener('click', () => { window.sent.push(editor.textContent); editor.textContent = ''; send.disabled = true; setTimeout(() => history.pushState({}, '', '/g/g-p-x-hawai/c/new-chat'), 300); });
            setTimeout(() => { if (carried) { editor.textContent = carried; send.disabled = false; } }, 600); // draft restored a moment later
          }, 200);
        });
      }, { withButton, carried, PROMPT });
    };
    const call = (mode, cfg) => page.evaluate(({ fn, mode, cfg }) => new Function('return (' + fn + ')')()(mode, cfg), { fn: String(pageAgent), mode, cfg: { selectors: SELECTORS, ...cfg } });

    await setup();
    const ready = await call('readiness', { detail: true, expectedOrigin: 'http://localhost', expectedPath: fullPath });
    assert.deepEqual(ready, { status: 'NOT_READY', reason: 'conversation-limit' }, 'the <aside role=alert> notice is detected');
    const got = await call('rollover-collect', { expectedPath: fullPath, maxReplies: 5 });
    assert.equal(got.status, 'ok', JSON.stringify(got));
    assert.deepEqual(got.replies, ['reply 3', 'reply 4', 'reply 5', 'reply 6', 'Note: ChatGPT shows "maximum length for this conversation" when full.'],
      'empty refused turns are skipped and older replies are reached by scrolling');
    const sent = await call('rollover-send', { oldPath: fullPath, command: 'handover text', carriedDraft: PROMPT, verifyTimeoutMs: 3000, pageTimeoutMs: 3000 });
    assert.equal(sent.status, 'verified', JSON.stringify(sent));
    assert.equal(sent.evidence.newPath, '/g/g-p-x-hawai/c/new-chat');
    assert.deepEqual(await page.evaluate(() => [window.sent, window.navClicks]), [['handover text'], 0], 'the carried draft was replaced, not appended');

    // A different draft in the new chat is never touched: nothing is sent.
    await setup({ carried: 'my own unsent note' });
    assert.equal((await call('rollover-collect', { expectedPath: fullPath, maxReplies: 5 })).status, 'ok');
    const blocked = await call('rollover-send', { oldPath: fullPath, command: 'handover text', carriedDraft: PROMPT, verifyTimeoutMs: 2000, pageTimeoutMs: 2000 });
    assert.equal(blocked.clicked, false, JSON.stringify(blocked));
    assert.deepEqual(await page.evaluate(() => [window.sent, document.querySelector('.ProseMirror').textContent]), [[], 'my own unsent note']);

    await setup({ withButton: false });
    const missing = await call('rollover-collect', { expectedPath: fullPath, maxReplies: 5 });
    assert.deepEqual([missing.status, missing.code, missing.clicked], ['failed', 'new-chat-button-missing', false]);
    assert.equal(await page.evaluate(() => window.navClicks), 0, 'the sidebar "New chat" is never used');

    await page.evaluate(() => document.querySelector('[role="alert"]').remove());
    const noNotice = await call('readiness', { detail: true, expectedOrigin: 'http://localhost', expectedPath: fullPath });
    assert.notEqual(noNotice.reason, 'conversation-limit', 'a reply mentioning the limit is not the notice');
    assert.equal((await call('rollover-collect', { expectedPath: fullPath })).code, 'limit-not-shown');
  }
  // Agent Loop correlation: a verified new user ID, not the last available old reply.
  {
    await page.goto('http://localhost'+projectPath);
    await page.evaluate(()=>{
      document.body.innerHTML='<main><div id="thread">'+
        '<article data-message-author-role="user" data-message-id="old-user">Old</article>'+
        '<article data-message-author-role="assistant" data-message-id="old-reply"><div class="markdown">Old answer</div></article>'+
        '<article data-message-author-role="user" data-message-id="current-user">New</article></div></main>';
    });
    const capture = id=>page.evaluate(({fn,cfg})=>new Function('return ('+fn+')')()('capture',cfg),{
      fn:String(pageAgent),cfg:{expectedPath:projectPath,expectedOrigin:'http://localhost',selectors:SELECTORS,afterUserTurnId:id}
    });
    assert.equal((await capture('current-user')).code,'no-replies-found','never fall back to the old reply');
    assert.equal((await capture('old-user')).code,'reply-user-turn-mismatch');
    await page.evaluate(()=>{
      const a=document.createElement('article');a.dataset.messageAuthorRole='assistant';a.dataset.messageId='current-reply';
      const pre=document.createElement('pre');pre.className='markdown';pre.textContent='Line one\n  indented code\n\nLine three';a.append(pre);
      document.querySelector('#thread').append(a);
    });
    const reply=await capture('current-user');
    assert.equal(reply.status,'ok');assert.equal(reply.turnKey,'current-reply');assert.equal(reply.afterUserTurnId,'current-user');
    assert.equal(reply.text,'Line one\n  indented code\n\nLine three');
    await page.evaluate(()=>document.querySelector('#thread').insertAdjacentHTML('beforeend','<article data-message-author-role="user" data-message-id="manual-user">Manual</article>'));
    assert.equal((await capture('current-user')).code,'reply-user-turn-mismatch');
    // The optimistic user ID can change while its virtualized turn key stays stable.
    await page.evaluate(()=>{
      document.querySelector('#thread').innerHTML='<section data-turn-key="stable-user"><article data-message-author-role="user" data-message-id="final-user">New</article></section>';
      setTimeout(()=>document.querySelector('#thread').insertAdjacentHTML('beforeend','<section data-turn-key="new-reply"><article data-message-author-role="assistant"><div class="markdown">Completed reply</div></article></section>'),150);
    });
    const delayed=await page.evaluate(({fn,cfg})=>new Function('return ('+fn+')')()('capture',cfg),{
      fn:String(pageAgent),cfg:{expectedPath:projectPath,expectedOrigin:'http://localhost',selectors:SELECTORS,afterUserTurnId:'stable-user',waitForReplyMs:1200}
    });
    assert.equal(delayed.status,'ok',JSON.stringify(delayed));assert.equal(delayed.turnKey,'new-reply');
    assert.equal(delayed.text,'Completed reply');assert.equal(delayed.afterUserTurnId,'stable-user');
    const sample=await page.evaluate(({fn,cfg})=>new Function('return ('+fn+')')()('readiness',cfg),{
      fn:String(pageAgent),cfg:{expectedPath:projectPath,expectedOrigin:'http://localhost',selectors:SELECTORS,detail:true,turnIdentity:true}
    });
    assert.equal(sample.latestUserTurnId,'stable-user');
    assert.deepEqual(sample.latestUserTurnAliases,['final-user','stable-user']);
    assert.equal(sample.latestAssistantTurnId,'new-reply');
    assert.deepEqual(sample.latestAssistantTurnAliases,['new-reply']);
    assert.equal((await capture('not-mounted')).code,'reply-user-turn-unavailable');
  }
  // Actual serialized observer must work with both array and string selectors.
  // A stopped generation and a late assistant mount must both wake the monitor.
  await page.goto('http://localhost'+projectPath);
  await page.evaluate(()=>{
    window.readinessHints=[];
    window.chrome=window.chrome||{};
    window.chrome.runtime={sendMessage:(m,cb)=>{window.readinessHints.push(m);cb?.();}};
  });
  const observerCall = (fn,cfg)=>page.evaluate(({src,cfg})=>new Function('return ('+src+')')()(cfg),{src:String(fn),cfg});
  const cfg={token:'test-observer',expectedPath:projectPath,expectedOrigin:'http://localhost',selectors:SELECTORS};
  assert.equal((await observerCall(attachReadinessObserver,cfg)).attached,true);
  assert.equal(await page.evaluate(()=>window.readinessHints.length),1);
  await page.evaluate(()=>document.querySelector('form').insertAdjacentHTML('beforeend','<button data-testid="stop-button">Stop</button>'));
  await page.waitForFunction(()=>window.readinessHints.length===2);
  await page.evaluate(()=>document.querySelector('[data-testid="stop-button"]').remove());
  await page.waitForFunction(()=>window.readinessHints.length===3);
  await page.evaluate(()=>document.querySelector('form').insertAdjacentHTML('beforebegin','<article data-message-author-role="assistant" data-message-id="late-answer">Answer</article>'));
  await page.waitForFunction(()=>window.readinessHints.length===4);
  assert.equal((await observerCall(detachReadinessObserver,cfg)).detached,true);
  const url = 'https://chatgpt.com' + projectPath;
  for (const [tabState, code] of [[{ discarded: true }, 'tab-discarded'], [{ status: 'loading' }, 'tab-loading']]) {
    const binding = await resolveBinding({ tabId: 99, conversationUrl: url }, {
      getTab: async () => ({ id: 99, url, ...tabState }),
    });
    assert.equal(binding.code, code);
  }
  console.log('20 browser reliability checks passed');
} finally {
  await browser.close();
}
