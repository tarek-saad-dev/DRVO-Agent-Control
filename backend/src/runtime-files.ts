import fs from 'node:fs';
import path from 'node:path';

type Runtime = { sha256: string; schema: number; version: string; commit: string };

export function managedRuntime(dataDir: string, component: string): Runtime | null {
  const file = path.join(process.env.DRVO_UPDATE_CACHE || path.join(dataDir, 'updates'), 'current.json');
  let state;
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  const selected = state.current?.[component];
  if (!selected) return null;
  if (!/^[0-9a-f]{64}$/.test(selected.sha256) || !/^[0-9a-f]{40}$/.test(selected.commit)) {
    throw new Error('Invalid managed runtime selection.');
  }
  return selected;
}

export function workspaceFile(dataDir: string, fallback: string) {
  const selected = managedRuntime(dataDir, 'workspace');
  return selected ? path.join(process.env.DRVO_UPDATE_CACHE || path.join(dataDir, 'updates'), 'packages', 'workspace', selected.sha256, 'backend', 'ui', 'index.html') : fallback;
}
