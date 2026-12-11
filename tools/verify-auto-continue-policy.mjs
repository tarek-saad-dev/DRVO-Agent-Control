import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const OWNER_KEY = '2e359e56c3b401e31c8f9246b2f5bc04648eeb8cccb4579475edb71cb4f83f77';
const FILES = ['src/lib/auto-continue-policy.js', 'src/lib/auto-continue.js'];

export function verifyAutoContinuePolicy(root, runtimeRoot = root) {
  const lock = JSON.parse(readFileSync(path.join(root, '.github', 'auto-continue-owner-lock.json'), 'utf8'));
  const key = createPublicKey(lock.publicKey);
  const sha = (value) => createHash('sha256').update(value).digest('hex');
  const payload = Buffer.from(lock.payload, 'base64');
  if (key.asymmetricKeyType !== 'ed25519' ||
      sha(key.export({ type: 'spki', format: 'der' })) !== OWNER_KEY ||
      !verify(null, payload, key, Buffer.from(lock.signature, 'base64'))) {
    throw new Error('Auto Continue policy requires the owner signature.');
  }
  const approved = JSON.parse(payload);
  if (approved.purpose !== 'DRVO Auto Continue owner approval v1' ||
      Object.keys(approved.files ?? {}).length !== FILES.length) throw new Error('Invalid Auto Continue approval.');
  for (const file of FILES) {
    const contents = readFileSync(path.join(runtimeRoot, file), 'utf8').replace(/\r\n/g, '\n');
    if (sha(contents) !== approved.files[file]) throw new Error(file + ' changed. Obtain explicit owner approval before releasing.');
  }
}
