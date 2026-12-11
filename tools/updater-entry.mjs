import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CATALOG_ASSET, verifyCatalog, stageComponent } from './update-release.mjs';
import { updateCenter, updatePaths } from './update-center.mjs';

try {
  const root = process.env.DRVO_SOURCE_ROOT;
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
    run = (await import(pathToFileURL(path.join(staged, 'tools', 'update-center.mjs')).href)).updateCenter;
  }
  console.log(JSON.stringify(await run(command, component, paths, { chromeIdle: flags.includes('--chrome-idle') })));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
