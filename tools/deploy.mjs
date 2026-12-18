#!/usr/bin/env node
// DRVO deployment tool — stable installation folder, verified upgrades, rollback, retention.
// Zero dependencies (Node ≥ 18). Works on Windows and on the synced folder.
//
//   node tools/deploy.mjs status                 what is installed, is it intact, what can be rolled back
//   node tools/deploy.mjs deploy <version>       verify release/DRVO-Agent-Control-<version> and install it into installed/
//   node tools/deploy.mjs rollback               re-install the previous version recorded in installed/deploy.json
//   node tools/deploy.mjs verify                 check installed/ against its deployment record
//   node tools/deploy.mjs retention [--apply]    keep the installed + rollback + newest release; retire the rest
//   options: --root <repo>  --accept-permission-change  --force (redeploy the same version)
//            --previous <v>  rollback target to record on the FIRST deployment (e.g. the version Chrome ran before)
//
// Layout
//   installed/                      the folder Chrome loads ONCE ("Load unpacked"); never moved or renamed
//   installed/deploy.json           deployment record: version, extension id, SHA-256 of every file, previous version
//   installed/desktop/chrome-profile.txt   local launcher setting — preserved across deployments
//   release/DRVO-Agent-Control-<v>/ verified release folders (+ zip, source zip); release/SHA256SUMS.txt
//   release/DEPLOYMENTS.jsonl       append-only deployment log
//   _to_delete/                     replaced/stale/retired files are MOVED here, never deleted by this tool
//
// Safety: a release is installed only if every file matches release/SHA256SUMS.txt, it has the same
// extension key (same id → same storage), its channel is 'release', and it requests no new permissions
// (unless --accept-permission-change). Files are written via temp + rename; deploy.json and then
// manifest.json are written LAST, so DRVO (src/lib/updater.js) never applies a partial deployment.
// DRVO verifies all checksums again and reports when the operator can reload.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, renameSync, copyFileSync, appendFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PRESERVE = ['desktop/chrome-profile.txt']; // local settings inside installed/ kept across deployments
const NAME = 'DRVO-Agent-Control';
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const posix = (p) => p.split(path.sep).join('/');

export function extensionIdFromKey(key) {
  const h = sha(Buffer.from(key, 'base64')).slice(0, 32);
  return [...h].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

function walk(dir, base = dir, out = []) {
  for (const e of readdirSync(dir)) {
    const p = path.join(dir, e);
    if (statSync(p).isDirectory()) walk(p, base, out); else out.push(posix(path.relative(base, p)));
  }
  return out.sort();
}

const semver = (v) => v.split('.').map(Number);
const cmpVer = (a, b) => { const x = semver(a), y = semver(b); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };

export class Deployer {
  constructor(root, { now = () => new Date(), log = () => {}, releaseDir } = {}) {
    this.root = path.resolve(root);
    this.installed = path.join(this.root, 'installed');
    this.releaseDir = releaseDir ? path.resolve(releaseDir) : path.join(this.root, 'release');
    this.trash = path.join(this.root, '_to_delete');
    this.now = now;
    this.log = log;
  }

  releases() {
    if (!existsSync(this.releaseDir)) return [];
    return readdirSync(this.releaseDir)
      .filter((n) => existsSync(path.join(this.releaseDir, n, 'manifest.json'))) // ignore incomplete/locked leftovers
      .map((n) => n.match(new RegExp(`^${NAME}-(\\d+\\.\\d+\\.\\d+)$`))?.[1]).filter(Boolean).sort(cmpVer);
  }

  installedRecord() {
    const f = path.join(this.installed, 'deploy.json');
    return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
  }

  /** Verify a release folder (and its zips) against release/SHA256SUMS.txt. */
  verifyRelease(version) {
    const folder = `${NAME}-${version}`;
    const dir = path.join(this.releaseDir, folder);
    if (!existsSync(dir)) throw new Error(`release ${version} not found (${dir})`);
    const sumsFile = path.join(this.releaseDir, 'SHA256SUMS.txt');
    if (!existsSync(sumsFile)) throw new Error('release/SHA256SUMS.txt missing');
    const sums = new Map();
    for (const line of readFileSync(sumsFile, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^([0-9a-f]{64})\s+\*?(.+)$/);
      if (m && (m[2].startsWith(`${folder}/`) || m[2] === `${folder}.zip`)) sums.set(m[2], m[1]);
    }
    const files = walk(dir);
    const listed = [...sums.keys()].filter((k) => k.startsWith(`${folder}/`)).map((k) => k.slice(folder.length + 1));
    if (!listed.length) throw new Error(`no checksums listed for ${folder}`);
    const missing = listed.filter((f) => !files.includes(f));
    const extra = files.filter((f) => !listed.includes(f));
    if (missing.length) throw new Error(`release ${version}: files missing: ${missing.join(', ')}`);
    if (extra.length) throw new Error(`release ${version}: unlisted files present: ${extra.join(', ')}`);
    const hashes = {};
    for (const f of files) {
      const h = sha(readFileSync(path.join(dir, f)));
      if (h !== sums.get(`${folder}/${f}`)) throw new Error(`release ${version}: checksum mismatch ${f}`);
      hashes[f] = h;
    }
    const manifest = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const channel = (readFileSync(path.join(dir, 'src/build-info.js'), 'utf8').match(/CHANNEL\s*=\s*'(\w+)'/) || [])[1];
    return { version, dir, files: hashes, manifest, channel };
  }

  /** Compatibility of a verified release with what is installed. */
  compatibility(rel, { acceptPermissionChange = false, force = false } = {}) {
    const problems = [];
    if (rel.manifest.version !== rel.version) problems.push(`manifest version ${rel.manifest.version} ≠ folder ${rel.version}`);
    if (rel.channel !== 'release') problems.push(`channel '${rel.channel}' is not 'release' (dev builds contain test-only targets)`);
    if (!rel.manifest.key) problems.push('manifest has no fixed key');
    const cur = this.installedRecord();
    const curManifestPath = path.join(this.installed, 'manifest.json');
    if (cur && existsSync(curManifestPath)) {
      const m = JSON.parse(readFileSync(curManifestPath, 'utf8'));
      if (m.key !== rel.manifest.key) problems.push('different extension key → different id → the installed data would not be visible');
      if (m.version === rel.version) {
        const a = cur?.files || {}, b = rel.files || {};
        const same = Object.keys(a).length === Object.keys(b).length && Object.keys(b).every((f) => a[f] === b[f]);
        if (!same || !force) problems.push(same
          ? `v${rel.version} is already installed (use --force to redeploy)`
          : `v${rel.version} is installed with different content. Use a new approved version.`);
      }
      const perms = (x) => new Set([...(x.permissions || []), ...(x.host_permissions || [])]);
      const added = [...perms(rel.manifest)].filter((p) => !perms(m).has(p));
      if (added.length && !acceptPermissionChange) problems.push(`requests new permissions: ${added.join(', ')} (review, then re-run with --accept-permission-change; Chrome may ask you to approve)`);
    }
    return { ok: !problems.length, problems, from: cur?.version || null };
  }

  // The lock is a status file that is OVERWRITTEN (never deleted), so it also works where the tool may
  // not delete files (e.g. a synced folder). A lock older than 15 minutes is treated as abandoned.
  #lock() {
    const lock = path.join(this.root, 'installed.deploy.lock');
    if (existsSync(lock)) {
      let st = null;
      try { st = JSON.parse(readFileSync(lock, 'utf8')); } catch { st = { state: 'active', at: 0, legacy: true }; }
      const age = Date.now() - Date.parse(st.at || 0);
      if (st.state === 'active' && age < 15 * 60_000) throw new Error(`another deployment is running (${lock}, since ${st.at}); if none is, wait 15 minutes or set its state to "released"`);
    }
    const write = (state) => { writeFileSync(`${lock}.drvo-tmp`, JSON.stringify({ state, pid: process.pid, at: new Date().toISOString() })); renameSync(`${lock}.drvo-tmp`, lock); };
    write('active');
    return () => write('released');
  }

  deploy(version, opts = {}) {
    const release = this.#lock();
    try {
      const rel = this.verifyRelease(version);
      const compat = this.compatibility(rel, opts);
      if (!compat.ok) throw new Error(`refused: ${compat.problems.join('; ')}`);
      const stamp = this.now().toISOString().replace(/[:.]/g, '-');
      const prev = this.installedRecord();
      const record = {
        format: 'drvo-deploy/1', version, extensionId: extensionIdFromKey(rel.manifest.key), channel: rel.channel,
        deployedAt: this.now().toISOString(), previousVersion: prev?.version || this.#readInstalledVersion() || opts.previousVersion || null,
        source: `release/${NAME}-${version}`, files: rel.files,
      };
      mkdirSync(this.installed, { recursive: true });
      // 1) every file except manifest.json: copy to a temp name inside installed/, verify, rename over
      const order = Object.keys(rel.files).filter((f) => f !== 'manifest.json');
      for (const f of order) this.#place(path.join(rel.dir, f), f, rel.files[f]);
      // 2) stale files of the previous deployment (not part of the new one) are moved out, never deleted
      const before = prev ? Object.keys(prev.files || {}) : this.#untrackedFiles();
      const stale = before.filter((f) => !rel.files[f] && !PRESERVE.includes(f) && f !== 'deploy.json');
      for (const f of stale) {
        const src = path.join(this.installed, f);
        if (!existsSync(src)) continue;
        const dst = path.join(this.trash, `stale-${stamp}`, f);
        mkdirSync(path.dirname(dst), { recursive: true });
        renameSync(src, dst);
      }
      // 3) deployment record, then 4) manifest.json LAST (the extension applies only a complete set)
      this.#writeAtomic('deploy.json', Buffer.from(JSON.stringify(record, null, 2) + '\n'));
      this.#place(path.join(rel.dir, 'manifest.json'), 'manifest.json', rel.files['manifest.json']);
      const check = this.verifyInstalled();
      if (!check.ok) throw new Error(`post-deploy verification failed: ${check.problems.join('; ')}`);
      appendFileSync(path.join(this.releaseDir, 'DEPLOYMENTS.jsonl'), JSON.stringify({ at: record.deployedAt, action: opts.action || 'deploy', from: record.previousVersion, to: version, files: Object.keys(rel.files).length, stale: stale.length }) + '\n');
      return { version, from: record.previousVersion, files: Object.keys(rel.files).length, stale: stale.length, extensionId: record.extensionId, applies: prev ? 'manual: when idle, click Reload on DRVO in chrome://extensions' : 'first install: Load unpacked once', previouslyDeployed: prev?.version || null };
    } finally {
      release();
    }
  }

  rollback(opts = {}) {
    const cur = this.installedRecord();
    if (!cur?.previousVersion) throw new Error('no previous version recorded in installed/deploy.json');
    return this.deploy(cur.previousVersion, { ...opts, force: true, action: 'rollback' });
  }

  verifyInstalled() {
    const rec = this.installedRecord();
    if (!rec) return { ok: false, problems: ['installed/deploy.json missing (not installed with this tool)'] };
    const problems = [];
    for (const [f, h] of Object.entries(rec.files)) {
      const p = path.join(this.installed, f);
      if (!existsSync(p)) problems.push(`missing ${f}`);
      else if (sha(readFileSync(p)) !== h) problems.push(`changed ${f}`);
    }
    const m = JSON.parse(readFileSync(path.join(this.installed, 'manifest.json'), 'utf8'));
    if (m.version !== rec.version) problems.push(`manifest ${m.version} ≠ record ${rec.version}`);
    return { ok: !problems.length, problems, version: rec.version, files: Object.keys(rec.files).length };
  }

  status() {
    const rec = this.installedRecord();
    const releases = this.releases();
    return {
      installed: rec ? { version: rec.version, deployedAt: rec.deployedAt, previousVersion: rec.previousVersion, extensionId: rec.extensionId, integrity: this.verifyInstalled() } : null,
      releases,
      rollbackTarget: rec?.previousVersion && releases.includes(rec.previousVersion) ? rec.previousVersion : null,
      retention: this.retentionPlan(),
    };
  }

  /** Keep: installed version, its rollback target, and the newest release; retire the rest (moved, not deleted). */
  retentionPlan({ keepNewest = 1 } = {}) {
    const rec = this.installedRecord();
    const all = this.releases();
    // Until Chrome loads installed/, we cannot know which release folder it runs from: retire nothing.
    if (!rec) return { keep: all, retire: [], note: 'nothing retired: installed/ is not set up yet' };
    const keep = new Set([rec?.version, rec?.previousVersion, ...all.slice(-keepNewest)].filter(Boolean));
    for (const v of this.pinned || []) keep.add(v);
    return { keep: all.filter((v) => keep.has(v)), retire: all.filter((v) => !keep.has(v)) };
  }

  applyRetention(opts) {
    const plan = this.retentionPlan(opts);
    const stamp = this.now().toISOString().replace(/[:.]/g, '-');
    for (const v of plan.retire) {
      const dst = path.join(this.trash, `retired-releases-${stamp}`);
      mkdirSync(dst, { recursive: true });
      for (const n of [`${NAME}-${v}`, `${NAME}-${v}.zip`, `${NAME}-${v}-source.zip`]) {
        const src = path.join(this.releaseDir, n);
        if (existsSync(src)) renameSync(src, path.join(dst, n));
      }
    }
    if (plan.retire.length) {
      const sumsFile = path.join(this.releaseDir, 'SHA256SUMS.txt');
      const keepLine = (l) => !plan.retire.some((v) => l.includes(`  ${NAME}-${v}/`) || l.endsWith(`  ${NAME}-${v}.zip`) || l.endsWith(`  ${NAME}-${v}-source.zip`));
      writeFileSync(sumsFile, readFileSync(sumsFile, 'utf8').split(/\r?\n/).filter((l) => l.trim() && keepLine(l)).join('\n') + '\n');
    }
    return plan;
  }

  #readInstalledVersion() {
    const p = path.join(this.installed, 'manifest.json');
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')).version : null;
  }

  #untrackedFiles() { return existsSync(this.installed) ? walk(this.installed) : []; }

  #place(src, rel, expect) {
    const dst = path.join(this.installed, rel);
    mkdirSync(path.dirname(dst), { recursive: true });
    const tmp = `${dst}.drvo-tmp`;
    copyFileSync(src, tmp);
    if (sha(readFileSync(tmp)) !== expect) throw new Error(`copy verification failed for ${rel} (temp file ${tmp} left for inspection)`);
    renameSync(tmp, dst); // replaces the old file
  }

  #writeAtomic(rel, buf) {
    const dst = path.join(this.installed, rel);
    writeFileSync(`${dst}.drvo-tmp`, buf);
    renameSync(`${dst}.drvo-tmp`, dst);
  }
}

// ---------------- CLI ----------------
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (n) => args.includes(n);
  const val = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
  const root = val('--root') || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const d = new Deployer(root);
  const out = (o) => console.log(JSON.stringify(o, null, 2));
  try {
    const [cmd, arg] = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--root');
    if (cmd === 'status') out(d.status());
    else if (cmd === 'verify') { const r = d.verifyInstalled(); out(r); process.exitCode = r.ok ? 0 : 1; }
    else if (cmd === 'deploy') {
      if (!arg) throw new Error('usage: deploy <version>');
      const r = d.deploy(arg, { acceptPermissionChange: opt('--accept-permission-change'), force: opt('--force'), previousVersion: val('--previous') });
      out(r);
      console.log(`\nInstalled ${r.version} into ${d.installed}${r.from ? ` (was ${r.from})` : ''}. How it takes effect: ${r.applies}.${r.from ? ' Rollback: node tools/deploy.mjs rollback' : '\nOne-time step: chrome://extensions → Load unpacked → select that folder (same extension id: existing DRVO data is kept). Later deployments require one Reload.'}`);
    } else if (cmd === 'rollback') { const r = d.rollback({ acceptPermissionChange: opt('--accept-permission-change') }); out(r); }
    else if (cmd === 'retention') out(opt('--apply') ? d.applyRetention() : d.retentionPlan());
    else { console.log('usage: deploy.mjs status|verify|deploy <version>|rollback|retention [--apply] [--root <repo>]'); process.exitCode = 2; }
  } catch (e) {
    console.error(`ERROR: ${e.message}`);
    process.exitCode = 1;
  }
}
