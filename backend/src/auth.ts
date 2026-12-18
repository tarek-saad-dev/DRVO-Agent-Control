// Local API authentication. localhost alone is not enough: every request needs a secret token, and the
// token decides what the caller may do (role "ui" = the Workspace page, role "ext" = the paired extension).
// Tokens live in %LOCALAPPDATA%\DRVO\api-tokens.json (outside the database and the repo).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export type Role = 'ui' | 'ext';
export interface Tokens { ui: string; ext: string }

export function loadTokens(dataDir: string): Tokens {
  const file = path.join(dataDir, 'api-tokens.json');
  try {
    const t = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
    if (typeof t.ui === 'string' && t.ui.length >= 32 && typeof t.ext === 'string' && t.ext.length >= 32) return t;
  } catch { /* create below */ }
  const t: Tokens = { ui: crypto.randomBytes(32).toString('hex'), ext: crypto.randomBytes(32).toString('hex') };
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(t), { encoding: 'utf8', mode: 0o600 });
  return t;
}

function eq(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function roleOf(tokens: Tokens, header: string | undefined): Role | null {
  if (!header) return null;
  if (eq(header, tokens.ui)) return 'ui';
  if (eq(header, tokens.ext)) return 'ext';
  return null;
}

/** What each role may call. ext: sync, files, per-agent reads. ui: everything else (never /sync, never /pair). */
export function allowed(role: Role, method: string, pathname: string): boolean {
  const parts = pathname.split('/').filter(Boolean);
  if (role === 'ext') {
    if (method === 'POST') return pathname === '/sync' || pathname === '/files' || pathname === '/updates/extension/job' ||
      /^\/(?:opencode|kilo|claude)\/(?:jobs|pick-directory|worktrees\/cleanup)$/.test(pathname) ||
      /^\/(?:opencode|kilo|claude)\/jobs\/[0-9a-f-]{36}\/cancel$/i.test(pathname);
    if (method === 'GET' && ['/updates/extension', '/updates/extension/job'].includes(pathname)) return true;
    if (method === 'GET' && /^\/(?:opencode|kilo|claude)\/jobs\/[0-9a-f-]{36}$/i.test(pathname)) return true;
    if (method === 'GET' && pathname === '/evidence/github/commit') return true;
    if (parts[0] === 'files' && parts[1]) return true;
    return parts[0] === 'agents' && !!parts[1] && ['context', 'queue', 'hub'].includes(parts[2]) && method === 'GET';
  }
  if (pathname === '/sync' || pathname === '/pair') return false;
  // Native CLI jobs execute local commands and belong only to the paired extension.
  if (parts[0] === 'opencode' || parts[0] === 'kilo' || parts[0] === 'claude') return false;
  return true;
}

/** Pairing: the Workspace opens a short window; the extension (by Origin + window) receives its token once. */
export class Pairing {
  private until = 0;
  open(ms = 120000) { this.until = Date.now() + ms; return this.until; }
  isOpen() { return Date.now() < this.until; }
  close() { this.until = 0; }
}

export function hostOk(host: string | undefined, port: number): boolean {
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}
