// Local backend configuration. Lives outside the repo and outside the extension:
// %LOCALAPPDATA%\DRVO\backend.json (written by setup). No credentials: SQL Server is reached with
// Windows integrated authentication of the signed-in user.
import fs from 'node:fs';
import path from 'node:path';

export interface Config {
  server: string;          // e.g. localhost or localhost\SQLEXPRESS
  driver: string;          // ODBC driver name, e.g. ODBC Driver 17 for SQL Server
  database: string;        // DRVO_AgentControl
  port: number;            // 127.0.0.1 only
  extensionId: string;     // only this extension may write
  dataDir: string;         // %LOCALAPPDATA%\DRVO
  filesDir: string;        // attachments and large files (outside the database)
  logsDir: string;
}

export const EXTENSION_ID = 'eonbilgoipcmbfneflamndjcbifckpmc';

export function dataDir(): string {
  if (process.env.DRVO_DATA_DIR) return process.env.DRVO_DATA_DIR;
  const base = process.env.LOCALAPPDATA || path.join(process.env.HOME || '.', '.local', 'share');
  return path.join(base, 'DRVO');
}

export function loadConfig(): Config {
  const dir = dataDir();
  const file = path.join(dir, 'backend.json');
  if (!fs.existsSync(file)) throw new Error(`Missing ${file}. Run backend\\Setup-DRVO-Backend.cmd first.`);
  // Windows PowerShell writes UTF-8 with a byte-order mark; JSON.parse rejects it, so strip it.
  const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  const cfg: Config = {
    server: String(raw.server || 'localhost'),
    driver: String(raw.driver || 'ODBC Driver 17 for SQL Server'),
    database: String(raw.database || 'DRVO_AgentControl'),
    port: Number(raw.port || 47321),
    extensionId: String(raw.extensionId || EXTENSION_ID),
    dataDir: dir,
    filesDir: String(raw.filesDir || path.join(dir, 'files')),
    logsDir: String(raw.logsDir || path.join(dir, 'logs')),
  };
  if (!/^[A-Za-z0-9_]+$/.test(cfg.database)) throw new Error('Invalid database name');
  fs.mkdirSync(cfg.filesDir, { recursive: true });
  fs.mkdirSync(cfg.logsDir, { recursive: true });
  return cfg;
}
