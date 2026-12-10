// Execution history with retention — per project, task and agent. Pure module (no chrome.*):
// the storage backend is injected, so it runs in the extension and in Node tests.
//
// Two record classes:
//   audit  essential records: approvals, verifications + evidence, live sends, operator results,
//          reviews, decisions, contracts, conversation replacements. NEVER removed automatically
//          while the related task is active; after the task is closed they may be removed only
//          when older than `auditRetentionDays` AND already exported.
//   diag   diagnostic records: bounded by count and age, consecutive duplicates are folded
//          (count++), so a flapping tab cannot flood storage.
// Cleanup is event-driven (on append past a threshold, or explicitly) — never a polling timer.

export const DEFAULT_RETENTION = Object.freeze({
  diagMaxEntries: 1000,
  diagMaxAgeDays: 14,
  dedupWindowMs: 60_000,
  auditRetentionDays: 365,
  auditSoftLimit: 5000,      // above this, closed + exported + expired audit records are compacted
  cleanupEvery: 50,          // appends between automatic cleanups
});

const DAY = 86_400_000;
const KEY = 'history.v2';

/** Essential event types (kept as AUDIT records). Anything flagged `audit` by its producer is audit too. */
export const AUDIT_EVENTS = /^(submission\.|review\.|update\.|settings\.changed|agent\.(added|removed|seeded|assigned|conversation-replaced)|project\.created|binding\.url-updated|task\.(created|send\.|sent-manually)|orch\.(approved|supervisor\.|criteria\.|contract\.|conflict\.|context\.restored|comm\.(decision|contract|request|answer)|task\.(awaiting-approval|needs-review|cancelled|accepted|operator-result|blocker-|cancel-requested|send-not-completed|sending|continuation-limit)))/;
export const classifyRecord = (type, auditFlag = false) => (auditFlag || AUDIT_EVENTS.test(type) ? 'audit' : 'diag');

export class History {
  /**
   * @param backend {{ load():Promise<object|null>, save(obj):Promise<void> }}
   * @param isActive (scope) => boolean  — true while the record's task/project is still active
   */
  constructor({ backend, retention = {}, now = Date.now, isActive = () => true } = {}) {
    this.backend = backend;
    this.retention = { ...DEFAULT_RETENTION, ...retention };
    this.now = now;
    this.isActive = isActive;
    this.data = null;
    this.queue = Promise.resolve();
    this.sinceCleanup = 0;
  }

  #serial(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  async #load() {
    if (!this.data) {
      const d = (await this.backend.load()) || {};
      this.data = { seq: d.seq || 0, audit: d.audit || [], diag: d.diag || [], exportedThroughId: d.exportedThroughId ?? null, removed: d.removed || { audit: 0, diag: 0, dedup: 0 } };
    }
    return this.data;
  }

  setRetention(patch) {
    const r = { ...this.retention };
    for (const [k, v] of Object.entries(patch || {})) {
      if (!(k in DEFAULT_RETENTION)) continue;
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) r[k] = Math.round(n);
    }
    // Floors that keep essentials safe even under aggressive settings.
    r.auditRetentionDays = Math.max(30, r.auditRetentionDays);
    r.diagMaxEntries = Math.max(100, r.diagMaxEntries);
    this.retention = r;
    return r;
  }

  /** Append a record. cls: 'audit' | 'diag'. scope: { projectId, taskId, agentId }. */
  append({ type, msg = '', cls = 'diag', level = 'info', scope = {}, data } = {}) {
    if (!type) throw new Error('history: type required');
    return this.#serial(async () => {
      const d = await this.#load();
      const t = this.now();
      const s = { projectId: scope.projectId || null, taskId: scope.taskId || null, agentId: scope.agentId || null };
      const list = cls === 'audit' ? d.audit : d.diag;
      if (cls === 'diag') {
        const last = list[list.length - 1];
        if (last && last.type === type && last.msg === msg && sameScope(last.scope, s) && t - last.t <= this.retention.dedupWindowMs) {
          last.count = (last.count || 1) + 1;
          last.t = t;
          d.removed.dedup += 1;
          await this.backend.save(d);
          return last;
        }
      }
      const rec = { id: ++d.seq, t, cls, level, type, msg: String(msg).slice(0, 500), scope: s };
      if (data !== undefined) rec.data = clip(data);
      list.push(rec);
      if (++this.sinceCleanup >= this.retention.cleanupEvery || d.diag.length > this.retention.diagMaxEntries * 1.1) this.#cleanup(d);
      await this.backend.save(d);
      return rec;
    });
  }

  /**
   * Paged, filtered query, newest first.
   * filter: { projectId, taskId, agentId, cls, level, text, eventType, before (record id cursor), limit }
   */
  query(filter = {}) {
    return this.#serial(async () => {
      const d = await this.#load();
      const limit = Math.min(Math.max(1, Number(filter.limit) || 50), 500);
      const text = filter.text ? String(filter.text).toLowerCase() : null;
      const all = [...d.audit, ...d.diag].sort((a, b) => b.id - a.id);
      const items = [];
      let nextCursor = null;
      for (const r of all) {
        if (filter.before != null && r.id >= filter.before) continue;
        if (filter.projectId && r.scope.projectId !== filter.projectId) continue;
        if (filter.taskId && r.scope.taskId !== filter.taskId) continue;
        if (filter.agentId && r.scope.agentId !== filter.agentId) continue;
        if (filter.cls && r.cls !== filter.cls) continue;
        if (filter.level && r.level !== filter.level) continue;
        if (filter.eventType && !r.type.startsWith(filter.eventType)) continue;
        if (text && !(`${r.type} ${r.msg} ${JSON.stringify(r.data ?? '')}`.toLowerCase().includes(text))) continue;
        if (items.length === limit) { nextCursor = items[items.length - 1].id; break; }
        items.push(r);
      }
      return { items, nextCursor, total: d.audit.length + d.diag.length };
    });
  }

  /** Essential audit records as a portable document. Marks them exported (enables safe compaction later). */
  exportAudit({ projectId = null, markExported = true } = {}) {
    return this.#serial(async () => {
      const d = await this.#load();
      const records = d.audit.filter((r) => !projectId || r.scope.projectId === projectId);
      const doc = { format: 'drvo-audit/1', exportedAt: this.now(), projectId, count: records.length, records };
      // exported up to a record id (ids are monotonic; timestamps are not reliable markers)
      if (markExported && !projectId && records.length) { d.exportedThroughId = Math.max(d.exportedThroughId ?? 0, ...records.map((r) => r.id)); await this.backend.save(d); }
      return doc;
    });
  }

  /** Explicit cleanup (also runs automatically every `cleanupEvery` appends). */
  cleanup() {
    return this.#serial(async () => {
      const d = await this.#load();
      const r = this.#cleanup(d);
      await this.backend.save(d);
      return r;
    });
  }

  stats() {
    return this.#serial(async () => {
      const d = await this.#load();
      return { audit: d.audit.length, diag: d.diag.length, bytes: JSON.stringify(d).length, removed: { ...d.removed }, exportedThroughId: d.exportedThroughId, retention: { ...this.retention } };
    });
  }

  #cleanup(d) {
    this.sinceCleanup = 0;
    const now = this.now();
    const before = { audit: d.audit.length, diag: d.diag.length };
    const diagCut = now - this.retention.diagMaxAgeDays * DAY;
    d.diag = d.diag.filter((r) => r.t >= diagCut);
    if (d.diag.length > this.retention.diagMaxEntries) d.diag.splice(0, d.diag.length - this.retention.diagMaxEntries);
    if (d.audit.length > this.retention.auditSoftLimit) {
      const auditCut = now - this.retention.auditRetentionDays * DAY;
      d.audit = d.audit.filter((r) => r.t >= auditCut || d.exportedThroughId == null || r.id > d.exportedThroughId || this.isActive(r.scope));
    }
    const removed = { audit: before.audit - d.audit.length, diag: before.diag - d.diag.length };
    d.removed.audit += removed.audit;
    d.removed.diag += removed.diag;
    return removed;
  }
}

function sameScope(a, b) { return a.projectId === b.projectId && a.taskId === b.taskId && a.agentId === b.agentId; }

function clip(data) {
  const s = JSON.stringify(data);
  if (s === undefined) return undefined;
  return s.length <= 1500 ? JSON.parse(s) : { truncated: true, preview: s.slice(0, 1500) };
}

export class MemoryHistoryBackend {
  constructor() { this.obj = null; this.saves = 0; }
  async load() { return this.obj ? JSON.parse(JSON.stringify(this.obj)) : null; }
  async save(o) { this.obj = JSON.parse(JSON.stringify(o)); this.saves += 1; }
}

export class ChromeHistoryBackend {
  async load() { return (await chrome.storage.local.get(KEY))[KEY] || null; }
  async save(o) { await chrome.storage.local.set({ [KEY]: o }); }
}
