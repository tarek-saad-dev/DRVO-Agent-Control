import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const manifest = JSON.parse(readFileSync(new URL('../../manifest.json', import.meta.url), 'utf8'));
const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
export const extensionIdFromKey = (b64) =>
  createHash('sha256').update(Buffer.from(b64, 'base64')).digest('hex').slice(0, 32).split('').map((h) => String.fromCharCode(97 + parseInt(h, 16))).join('');

test('manifest: MV3, version matches package.json, least-privilege permissions', () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, pkg.version);
  assert.deepEqual([...manifest.permissions].sort(), ['scripting', 'sidePanel', 'storage']);
  assert.ok(!manifest.content_scripts, 'no always-on content scripts');
  assert.ok(!manifest.externally_connectable, 'web pages cannot message the extension');
  assert.ok(!manifest.permissions.includes('nativeMessaging'), 'native messaging not requested until a host exists');
});

test('stable extension id from manifest key matches the Windows launcher', () => {
  const id = extensionIdFromKey(manifest.key);
  assert.match(id, /^[a-p]{32}$/);
  const launcher = readFileSync(new URL('../../desktop/DRVO-Workspace.cmd', import.meta.url), 'utf8');
  assert.ok(launcher.includes(`set "EXT_ID=${id}"`));
  assert.ok(!/--user-data-dir|--load-extension|--remote-debugging|--disable-|--no-sandbox/.test(launcher), 'launcher uses the existing profile and no debug/bypass flags');
  const helper = readFileSync(new URL('../../desktop/find-chrome.cmd', import.meta.url), 'utf8');
  assert.ok(launcher.includes('call "%~dp0find-chrome.cmd"'), 'launcher uses the shared Chrome lookup');
  assert.match(helper, /set "PROFILE_ARG=--profile-directory="%CHROME_PROFILE%""/, 'profile names with spaces stay one argument');
  assert.ok(!/skip=\d/.test(helper), 'registry parse does not skip the value line');
  for (const f of ['DRVO-Workspace.cmd', 'Open-Extension-Setup.cmd', 'find-chrome.cmd']) {
    const t = readFileSync(new URL(`../../desktop/${f}`, import.meta.url), 'utf8');
    assert.ok(/\r\n/.test(t) && !/[^\r]\n/.test(t), `${f} uses CRLF line endings`);
  }
});
