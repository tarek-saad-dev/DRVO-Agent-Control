// SQL Server access through the native ODBC driver (msnodesqlv8) with Windows authentication.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const sql = require('mssql/msnodesqlv8');
import { Config } from './config';

export { sql };
export type Pool = any;
export type Tx = any;

export function connectionString(cfg: Config, database?: string): string {
  let s = `Driver={${cfg.driver}};Server=${cfg.server};Trusted_Connection=Yes;`;
  if (database) s += `Database=${database};`;
  if (/ 18 /.test(` ${cfg.driver} `) || /Driver 18/.test(cfg.driver)) s += 'Encrypt=yes;TrustServerCertificate=yes;';
  return s;
}

export async function connect(cfg: Config, database?: string): Promise<Pool> {
  const pool = new sql.ConnectionPool({
    connectionString: connectionString(cfg, database),
    options: { trustedConnection: true, useUTC: true },
    pool: { max: 5, min: 0, idleTimeoutMillis: 30000 },
  });
  await pool.connect();
  return pool;
}

/** Run fn inside one transaction; rolls back on any error. */
export async function inTx<T>(pool: Pool, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const r = await fn(tx);
    await tx.commit();
    return r;
  } catch (e) {
    try { await tx.rollback(); } catch { /* already rolled back */ }
    throw e;
  }
}

/** Parameterised query helper: q(tx, 'SELECT ... @a', { a: [sql.NVarChar(64), value] }). */
export async function q(target: Pool | Tx, text: string, params: Record<string, [any, any]> = {}): Promise<any[]> {
  const req = new sql.Request(target);
  for (const [k, [type, v]] of Object.entries(params)) req.input(k, type, v === undefined ? null : v);
  const r = await req.query(text);
  return r.recordset || [];
}

export const T = {
  id: () => sql.NVarChar(64),
  key: () => sql.NVarChar(200),
  str: (n: number) => sql.NVarChar(n),
  text: () => sql.NVarChar(sql.MAX),
  int: () => sql.Int,
  big: () => sql.BigInt,
  bit: () => sql.Bit,
  tiny: () => sql.TinyInt,
  time: () => sql.DateTime2(3),
  bin: () => sql.Binary(32),
};

export const toDate = (ms: any): Date | null => (ms == null || ms === '' || !Number.isFinite(Number(ms)) ? null : new Date(Number(ms)));
export const cut = (s: any, n: number): string | null => (s == null ? null : String(s).slice(0, n));
