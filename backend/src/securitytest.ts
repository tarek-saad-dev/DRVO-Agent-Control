// Black-box security test against the RUNNING backend (forged Host/Origin/tokens). Exit 1 on failure.
import fs from 'node:fs';
import http from 'node:http';
import { loadConfig, EXTENSION_ID } from './config';
import { loadTokens } from './auth';

const cfg = loadConfig();
const tokens = loadTokens(cfg.dataDir);
const EXT = `chrome-extension://${EXTENSION_ID}`;
const SELF = `http://127.0.0.1:${cfg.port}`;
const checks: { name: string; ok: boolean; got?: any }[] = [];

function call(method: string, path: string, h: Record<string, string> = {}, body?: any): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const headers: any = { Host: `127.0.0.1:${cfg.port}`, ...h };
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    const r = http.request({ host: '127.0.0.1', port: cfg.port, method, path, headers }, (res) => {
      let t = ''; res.on('data', (c) => (t += c)); res.on('end', () => resolve({ status: res.statusCode || 0, text: t }));
    });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
}
async function expect(name: string, p: Promise<{ status: number; text: string }>, status: number, has?: string) {
  const r = await p; checks.push({ name, ok: r.status === status && (!has || r.text.includes(has)), got: `${r.status} ${r.text.slice(0, 80)}` });
}

async function main() {
  const ui = { 'X-DRVO-Token': tokens.ui }, ext = { 'X-DRVO-Token': tokens.ext };
  await expect('health stays open (setup/status scripts)', call('GET', '/health'), 200);
  await expect('no token on data read -> 401', call('GET', '/agents'), 401);
  await expect('no token on sync -> 401', call('POST', '/sync', { Origin: EXT }, { events: [] }), 401);
  await expect('wrong token -> 401', call('GET', '/projects', { 'X-DRVO-Token': 'x'.repeat(64) }), 401);
  await expect('DNS-rebinding Host is refused', call('GET', '/health', { Host: 'evil.example.com' }), 403);
  await expect('web page origin cannot use even a valid ui token', call('GET', '/projects', { ...ui, Origin: 'https://evil.example.com' }), 403);
  await expect('ui token reads with page origin', call('GET', '/projects', { ...ui, Origin: SELF }), 200);
  await expect('ext token cannot call /manage', call('POST', '/manage/project', { ...ext, Origin: EXT }, {}), 403, 'forbidden-for-role');
  await expect('ext token cannot read projects', call('GET', '/projects', { ...ext, Origin: EXT }), 403);
  await expect('ui token cannot write /sync', call('POST', '/sync', { ...ui, Origin: SELF }, { events: [] }), 403);
  await expect('ext token with foreign origin refused', call('GET', '/agents/x/hub', { ...ext, Origin: 'https://evil.example.com' }), 403);
  await expect('pairing refused from a web page', call('POST', '/pair', { Origin: 'https://evil.example.com' }, {}), 403);
  await expect('pairing refused while window closed', call('POST', '/pair', { Origin: EXT }, {}), 403, 'pairing-closed');
  await expect('page is not served to cross-site script/fetch/iframe loads', call('GET', '/', { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Dest': 'script' }), 403);
  await expect('page cannot be framed by another site', call('GET', '/', { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'iframe' }), 403);
  const page = await call('GET', '/', { 'Sec-Fetch-Site': 'none' });
  checks.push({ name: 'served page embeds the ui token (not the ext token)', ok: page.status === 200 && page.text.includes(tokens.ui) && !page.text.includes(tokens.ext) });
  await expect('opening pairing window needs the ui token', call('POST', '/manage/pair/open', { Origin: SELF }, {}), 401);
  await expect('ui opens pairing window', call('POST', '/manage/pair/open', { ...ui, Origin: SELF }, {}), 200);
  const pr = await call('POST', '/pair', { Origin: EXT }, {});
  checks.push({ name: 'extension pairs once with its own token', ok: pr.status === 200 && pr.text.includes(tokens.ext) });
  await expect('pairing is single use', call('POST', '/pair', { Origin: EXT }, {}), 403, 'pairing-closed');
  const perm = process.platform !== 'win32' ? (fs.statSync(`${cfg.dataDir}/api-tokens.json`).mode & 0o077) === 0 : true;
  checks.push({ name: 'token file not group/world readable', ok: perm });
  const out = { at: new Date().toISOString(), passed: checks.filter((c) => c.ok).length, failed: checks.filter((c) => !c.ok).length, checks };
  const text = JSON.stringify(out, null, 2); console.log(text);
  if (process.argv[2]) fs.writeFileSync(process.argv[2], text);
  process.exit(out.failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
