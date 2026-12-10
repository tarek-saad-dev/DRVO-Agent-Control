import { createHash, createPublicKey } from 'node:crypto';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { signRelease, stageSignedRelease } from './signed-release.mjs';

const TRUSTED_PUBLISHER = '2e359e56c3b401e31c8f9246b2f5bc04648eeb8cccb4579475edb71cb4f83f77';
const root = process.cwd();
const version = process.env.DRVO_VERSION;
const manifest = JSON.parse(readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const key = process.env.DRVO_PUBLISHER_KEY;
if (!key) throw new Error('Provision the protected release environment signing secret.');
if (version !== manifest.version) throw new Error('Requested version does not match the manifest.');
const publicKey = createPublicKey(key);
const fingerprint = createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
if (fingerprint !== TRUSTED_PUBLISHER) throw new Error('Signing key does not match the pinned updater trust anchor.');
const envelope = signRelease(root, version, key);
const check = mkdtempSync(path.join(tmpdir(), 'drvo-cloud-release-'));
try {
  stageSignedRelease(check, version, envelope, publicKey.export({ type: 'spki', format: 'pem' }));
  writeFileSync(path.join(root, 'release', 'drvo-extension.signed.json'), envelope, { flag: 'wx' });
} finally {
  rmSync(check, { recursive: true, force: true });
}
