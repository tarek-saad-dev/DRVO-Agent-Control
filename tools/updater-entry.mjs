import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CATALOG_ASSET, verifyCatalog, stageComponent } from './update-release.mjs';
import { recoverBackend, startBackend, updateCenter, updatePaths } from './update-center.mjs';

try {
  const scriptRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const root = process.env.DRVO_SOURCE_ROOT ||
    (existsSync(path.join(scriptRoot, 'manifest.json')) ? scriptRoot : '');
  if (!root || !path.isAbsolute(root)) throw new Error('Set DRVO_SOURCE_ROOT to the existing installation root.');
  const paths = updatePaths(root);
  const [command, component, ...flags] = process.argv.slice(2);
  let selected;
  try {
    const state = JSON.parse(await readFile(path.join(paths.cache, 'current.json'), 'utf8'));
    selected = paths.host === 'windows' ? state.current?.['windows-bridge'] : null;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  let run = updateCenter;
  let recover = recoverBackend;
  let start = startBackend;
  if (selected) {
    if (!/^v\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(selected.tag)) throw new Error('Invalid updater release record.');
    const approval = path.join(paths.cache, 'approved', selected.tag);
    const pem = await readFile(paths.key);
    const catalog = verifyCatalog(await readFile(path.join(approval, CATALOG_ASSET), 'utf8'), selected.tag, pem);
    const component = catalog.components['windows-bridge'];
    if (catalog.commit !== selected.commit || component.sha256 !== selected.sha256) {
      throw new Error('Updater implementation does not match its approved record.');
    }
    const staged = await stageComponent({
      root, cache: paths.cache, catalog, component: 'windows-bridge', file: path.join(approval, component.asset), pem,
    });
    const signed = await import(pathToFileURL(path.join(staged, 'tools', 'update-center.mjs')).href);
    run = signed.updateCenter;
    if (typeof signed.recoverBackend === 'function') recover = signed.recoverBackend;
    if (typeof signed.startBackend === 'function') start = signed.startBackend;
  }
  if (command === 'recover-backend') {
    console.log(JSON.stringify(await recover(paths)));
  } else if (command === 'start-backend') {
    console.log(JSON.stringify(await start(paths, { recovery: flags.includes('--recovery') })));
  } else {
    console.log(JSON.stringify(await run(command, component, paths, { chromeIdle: flags.includes('--chrome-idle') })));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
