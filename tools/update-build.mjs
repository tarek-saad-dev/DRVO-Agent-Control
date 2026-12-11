import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { verifyAutoContinuePolicy } from './verify-auto-continue-policy.mjs';
import { packageComponent, signCatalog } from './update-release.mjs';

const [mode, target, source, out, signingKey] = process.argv.slice(2);
const version = JSON.parse(readFileSync('manifest.json', 'utf8')).version;
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const schema = Math.max(...readdirSync('backend/migrations').filter((f) => /^\d{3}_.*\.sql$/.test(f)).map((f) => Number(f.slice(0, 3))));
if (mode === 'pack') {
  const runtimeVersion = target === 'windows-backend'
    ? JSON.parse(readFileSync(path.join(source, 'package.json'), 'utf8')).version : version;
  await packageComponent(target, source, out, { version, commit, schema, runtimeVersion });
} else if (mode === 'sign') {
  verifyAutoContinuePolicy(process.cwd());
  verifyAutoContinuePolicy(process.cwd(), path.join(source, 'release', 'DRVO-Agent-Control-' + version));
  await signCatalog({ extensionRoot: source, out, tag: target, commit, schema, pem: readFileSync(signingKey) });
} else {
  throw new Error('Usage: update-build.mjs pack <component> <source> <output> | sign <tag> <extension-build-root> <output> <private-key-file>');
}
