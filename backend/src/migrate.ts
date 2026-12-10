// Creates DRVO_AgentControl (if missing) and applies migrations/NNN_*.sql in order, once each.
// Every migration runs in one transaction and is recorded with its SHA-256 checksum; a changed
// checksum of an applied migration stops the run (applied migrations are never edited).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig, Config } from './config';
import { connect, inTx, q, sql, T } from './db';

const MIGRATIONS = path.join(__dirname, '..', 'migrations');

export async function migrate(cfg: Config, log: (s: string) => void = console.log): Promise<{ created: boolean; applied: number[]; version: number }> {
  const master = await connect(cfg, 'master');
  let created = false;
  try {
    const exists = await q(master, 'SELECT DB_ID(@n) AS id', { n: [T.str(128), cfg.database] });
    if (exists[0].id == null) {
      await new sql.Request(master).batch(`CREATE DATABASE [${cfg.database}]`);
      created = true;
      log(`Database ${cfg.database} created.`);
    } else log(`Database ${cfg.database} exists.`);
  } finally { await master.close(); }

  const pool = await connect(cfg, cfg.database);
  const applied: number[] = [];
  try {
    await new sql.Request(pool).batch(`
      IF SCHEMA_ID('audit') IS NULL EXEC('CREATE SCHEMA audit');
      IF OBJECT_ID('audit.SchemaMigrations') IS NULL
        CREATE TABLE audit.SchemaMigrations (
          Version   INT          NOT NULL CONSTRAINT PK_SchemaMigrations PRIMARY KEY,
          Name      NVARCHAR(200) NOT NULL,
          Checksum  BINARY(32)   NOT NULL,
          AppliedAt DATETIME2(3) NOT NULL CONSTRAINT DF_SchemaMigrations_At DEFAULT SYSUTCDATETIME());`);
    const done = new Map<number, Buffer>((await q(pool, 'SELECT Version, Checksum FROM audit.SchemaMigrations')).map((r) => [r.Version, r.Checksum]));
    const files = fs.readdirSync(MIGRATIONS).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
    for (const f of files) {
      const version = Number(f.slice(0, 3));
      const text = fs.readFileSync(path.join(MIGRATIONS, f), 'utf8').replace(/^﻿/, '');
      const sum = crypto.createHash('sha256').update(text, 'utf8').digest();
      const prev = done.get(version);
      if (prev) {
        if (!Buffer.from(prev).equals(sum)) throw new Error(`Migration ${f} changed after it was applied (checksum mismatch).`);
        continue;
      }
      await inTx(pool, async (tx) => {
        for (const batch of text.split(/^\s*GO\s*$/im).map((b) => b.trim()).filter(Boolean)) await new sql.Request(tx).batch(batch);
        await q(tx, 'INSERT audit.SchemaMigrations (Version, Name, Checksum) VALUES (@v, @n, @c)', { v: [T.int(), version], n: [T.str(200), f], c: [T.bin(), sum] });
      });
      applied.push(version);
      log(`Applied ${f}.`);
    }
    const v = await q(pool, 'SELECT ISNULL(MAX(Version), 0) AS v FROM audit.SchemaMigrations');
    return { created, applied, version: v[0].v };
  } finally { await pool.close(); }
}

if (require.main === module) {
  migrate(loadConfig()).then((r) => { console.log(`Schema version ${r.version}.`); process.exit(0); })
    .catch((e) => { console.error(`MIGRATION FAILED: ${e?.message || e}`); process.exit(1); });
}
