import { execFile } from 'node:child_process';
import { createHash, createPublicKey } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const trustedFingerprint = '2e359e56c3b401e31c8f9246b2f5bc04648eeb8cccb4579475edb71cb4f83f77';

export function releaseReceiver(dataDir: string) {
  let receiving = false;
  return async (version: unknown) => {
    if (typeof version !== 'string' || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version)) {
      throw Object.assign(new Error('release-version-invalid'), { status: 400 });
    }
    if (receiving) throw Object.assign(new Error('release-receive-busy'), { status: 409 });
    receiving = true;
    try {
      const keyFile = path.join(dataDir, 'release-signing', 'publisher-public.pem');
      const key = createPublicKey(await readFile(keyFile));
      const fingerprint = createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex');
      if (key.asymmetricKeyType !== 'ed25519' || fingerprint !== trustedFingerprint) throw Error('untrusted-key');
      const receiver = path.join(process.env.DRVO_SOURCE_ROOT || path.resolve(__dirname, '..', '..'), 'tools', 'signed-release.mjs');
      await run(process.execPath, [receiver, 'receive', version, keyFile], {
        cwd: path.dirname(path.dirname(receiver)), windowsHide: true, timeout: 130_000, maxBuffer: 64 * 1024,
      });
      return { version, staged: true };
    } catch {
      throw Object.assign(new Error('release-receive-failed: check local GitHub sign-in, approved tag, and trusted key'), { status: 502 });
    } finally {
      receiving = false;
    }
  };
}
