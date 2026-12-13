// Browser layout verification of the built HTML/CSS. Synthetic display data only:
// no extension service worker, no conversation connection, no submission or network.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const version = JSON.parse(await readFile('manifest.json', 'utf8')).version;
const dir = path.resolve('release', 'DRVO-Agent-Control-' + version, 'src/ui');
const html = (await readFile(path.join(dir, 'sidepanel.html'), 'utf8'))
  .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
  .replace(/<link\b[^>]*>/gi, '');
const css = await readFile(path.join(dir, 'sidepanel.css'), 'utf8');
const browser = await chromium.launch({ channel: 'chromium', headless: true });
try {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.route('**/*', route => route.abort());
  const page = await context.newPage();
  await page.setContent(html);
  await page.addStyleTag({ content: css });
  await page.evaluate(() => {
    document.body.classList.add('workspace');
    document.getElementById('agents-empty').hidden = true;
    const list = document.getElementById('agent-list');
    for (const group of ['Cut Salon', 'DRVO Tech']) {
      const heading = document.createElement('li');
      heading.className = 'group-h';
      heading.textContent = group;
      list.append(heading);
      for (let n = 0; n < 3; n++) {
        const card = document.createElement('li');
        card.className = 'agent';
        card.dataset.testid = 'agent';
        card.innerHTML = '<div class="row"><span class="name">Synthetic Agent</span><span class="st warn">Conversation changed</span></div><div class="meta"></div><div class="block-reason">Not connected — open the conversation in a tab.</div><div class="ac"><label class="check"><input type="checkbox">Continuation settings</label><label>Prompt<textarea rows="2"></textarea></label><label>Maximum cycles<input type="number" value="5"></label><div class="row"><button disabled>Start</button><button disabled>Pause</button><button disabled>Stop</button></div></div><div class="row"><button>Select</button><button>Show conversation</button><button>Remove</button></div>';
        card.querySelector('.meta').textContent = 'Synthetic identifier ' + 'a'.repeat(180);
        list.append(card);
      }
    }
    document.getElementById('q-agents').textContent = 'Synthetic warning ' + 'w'.repeat(180);
    document.getElementById('advanced-workspace').open = true;
    document.getElementById('caps').textContent = 'Synthetic diagnostic ' + 'x'.repeat(160);
  });
  for (const width of [1920, 1366, 1100, 900, 760, 480, 360]) {
    await page.setViewportSize({ width, height: 900 });
    const result = await page.evaluate(() => {
      const r = e => e.getBoundingClientRect();
      const list = document.getElementById('agent-list');
      const group = list.querySelector('.group-h');
      const cards = [...list.querySelectorAll('.agent')];
      return {
        width: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
        groupFull: Math.abs(r(group).width - r(list).width) < 2,
        firstCardStartsAtLeft: Math.abs(r(cards[0]).left - r(list).left) < 2,
        twoCards: Math.abs(r(cards[0]).top - r(cards[1]).top) < 2,
        controllerFits: r(document.getElementById('h-cmd')).right <= document.documentElement.clientWidth,
        linksValid: [...document.querySelectorAll('.workspace-nav a')].every(a => !!document.getElementById(a.hash.slice(1))),
      };
    });
    assert(result.scrollWidth <= result.width + 1, 'horizontal overflow at ' + width + ': ' + JSON.stringify(result));
    assert(result.groupFull && result.firstCardStartsAtLeft && result.controllerFits && result.linksValid, JSON.stringify(result));
    if (width >= 1366) assert(result.twoCards, 'desktop uses more than one card column');
    console.log('PASS workspace layout ' + width + 'px');
  }
  // Verify focused navigation CSS in all supported widths, independently of the extension.
  for(const width of [1920,1366,1100,900,760,480,360]){
    await page.setViewportSize({width,height:900});
    for(const [screen,visible,hidden] of [['projects','#project-cockpit','#advanced-workspace'],['agents','#agent-list','#project-cockpit'],['attention','#h-queues','#agent-list'],['project','#focused-project-header','#team-list']]){
      await page.evaluate(screen=>document.body.dataset.workspaceScreen=screen,screen);
      assert(await page.locator(visible).isVisible(),screen+' visible at '+width);
      assert(await page.locator(hidden).isHidden(),screen+' hidden at '+width);
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth+1),'focused layout overflow '+screen+' '+width);
    }
  }
  await page.evaluate(()=>delete document.body.dataset.workspaceScreen);
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.locator('.workspace-nav a[href="#h-set"]').click();
  assert(await page.evaluate(() => location.hash === '#h-set'), 'settings navigation anchor works');
  await page.evaluate(() => document.body.classList.remove('workspace'));
  await page.setViewportSize({ width: 420, height: 900 });
  assert(await page.locator('.workspace-nav').isHidden(), 'navigation is workspace-only');
  assert(await page.locator('#h-cmd').isVisible(), 'sidepanel command controller retained');
  console.log('PASS navigation and sidepanel visibility');
  await context.close();
} finally { await browser.close(); }
