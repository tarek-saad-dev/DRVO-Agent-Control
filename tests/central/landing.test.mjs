import test from 'node:test';
import assert from 'node:assert/strict';
import { createControlPlane } from '../../central/server.mjs';

const deviceToken = 'd'.repeat(64);
const viewToken = 'v'.repeat(64);

async function start(t) {
  const server = createControlPlane({ deviceId: 'windows', deviceToken, viewToken });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

const workspace = (base, path = '/?section=overview') => fetch(base + path, {
  headers: { authorization: 'Basic ' + Buffer.from('workspace:' + viewToken).toString('base64') },
});

test('the public front door renders without private data and every page opens without a credential', async (t) => {
  const base = await start(t);
  const landing = await fetch(base + '/');
  assert.equal(landing.status, 200);
  assert.match(landing.headers.get('content-type'), /text\/html/);
  assert.equal(landing.headers.get('x-robots-tag'), 'noindex');
  assert.match(landing.headers.get('content-security-policy'), /default-src 'none'/);
  const html = await landing.text();
  assert.match(html, /كل شغل DRVO في شاشة واحدة/);
  assert.doesNotMatch(html, /الجهاز متصل|الجهاز غير متصل/);
  assert.doesNotMatch(html, /ops\.cutsaloon\.com|opalpoolside\.com|zalinaarabianvillage\.com/);
  assert.doesNotMatch(html, /drvo-central\.service|\/opt\/drvo|DRVO_VIEW_TOKEN/);
  // The owner removed the browser password on 24 Dec 2026: the pages open to anyone with the
  // link. Nothing that changes anything moved with them.
  for (const path of ['/?section=overview', '/?section=instinct', '/?view=projects', '/?section=development', '/?section=updates']) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-type'), /text\/html/);
    assert.equal(response.headers.get('www-authenticate'), null, path);
  }
});

test('the signed-in overview carries the registered project portfolio', async (t) => {
  const base = await start(t);
  const response = await workspace(base);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /محفظة DRVO/);
  assert.match(html, /مشاريع مسجّلة/);
  assert.match(html, /على السيرفر/);
  assert.match(html, /تجريبي/);
  // The page is open to anyone with the link: no project names, summaries or domains.
  assert.doesNotMatch(html, /Casher/);
  assert.doesNotMatch(html, /DRVO Agent Control/);
  assert.doesNotMatch(html, /cutsaloon\.com/);
  // The portfolio stays on the overview, not inside a catalog list.
  const list = await (await workspace(base, '/?view=projects')).text();
  assert.doesNotMatch(list, /محفظة DRVO/);
  assert.match(list, /<section class="panel directory-panel">/);
});

test('an unknown project domain never becomes a link', async () => {
  const { href } = await import('../../central/html.mjs');
  assert.equal(href('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(href('javascript:alert(1)'), '#');
  assert.equal(href('http://example.com/'), '#');
  assert.equal(href('https://example.com/"><script>'), '#');
});
