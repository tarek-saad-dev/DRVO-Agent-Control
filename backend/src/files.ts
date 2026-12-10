// Attachments and large files: stored on disk under %LOCALAPPDATA%\DRVO\files\<aa>\<sha256>,
// one copy per content hash; the database keeps only the metadata row (chat.Attachments).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Pool, q, T, cut } from './db';

export const MAX_FILE_BYTES = 200 * 1024 * 1024;

export async function storeFile(pool: Pool, filesDir: string, body: Buffer, meta: { name: string; mime?: string | null; agentId?: string | null; messageId?: number | null; projectId?: string | null; taskId?: string | null; note?: string | null }) {
  const hash = crypto.createHash('sha256').update(body).digest();
  const hex = hash.toString('hex');
  const rel = path.join(hex.slice(0, 2), hex);
  const abs = path.join(filesDir, rel);
  if (!fs.existsSync(abs)) {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = `${abs}.part`;
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, abs);
  }
  const rows = await q(pool, `
    INSERT chat.Attachments (MessageId, AgentId, FileName, MimeType, SizeBytes, StorageKey, ContentHash, ProjectId, TaskId, Note)
    OUTPUT INSERTED.AttachmentId VALUES (@m, @a, @n, @mime, @size, @key, @hash, @p, @t, @note)`,
  {
    m: [T.big(), meta.messageId ?? null], a: [T.id(), meta.agentId || null], n: [T.str(260), cut(path.basename(meta.name || 'file'), 260)],
    mime: [T.str(100), cut(meta.mime, 100)], size: [T.big(), body.length], key: [T.str(300), rel.replace(/\\/g, '/')], hash: [T.bin(), hash], p: [T.str(100), meta.projectId || null], t: [T.str(150), meta.taskId || null], note: [T.str(500), cut(meta.note, 500)],
  });
  return { attachmentId: Number(rows[0].AttachmentId), sha256: hex, size: body.length };
}

export async function fileInfo(pool: Pool, filesDir: string, id: number) {
  const r = await q(pool, 'SELECT FileName, MimeType, SizeBytes, StorageKey FROM chat.Attachments WHERE AttachmentId = @id', { id: [T.big(), id] });
  if (!r.length) return null;
  const abs = path.join(filesDir, ...String(r[0].StorageKey).split('/'));
  if (!abs.startsWith(path.resolve(filesDir))) return null;
  return { name: r[0].FileName as string, mime: (r[0].MimeType as string) || 'application/octet-stream', size: Number(r[0].SizeBytes), path: abs };
}

export async function filesList(pool: Pool, f: { projectId?: string | null; taskId?: string | null; agentId?: string | null }) {
  return q(pool, `SELECT TOP 200 a.AttachmentId AS fileId, a.FileName AS name, a.MimeType AS mime, a.SizeBytes AS size, a.ProjectId AS projectId, a.TaskId AS taskId, a.AgentId AS agentId, a.Note AS note, a.CreatedAt AS createdAt
    FROM chat.Attachments a WHERE (@p IS NULL OR a.ProjectId = @p) AND (@t IS NULL OR a.TaskId = @t) AND (@a IS NULL OR a.AgentId = @a) ORDER BY a.AttachmentId DESC`,
    { p: [T.str(100), f.projectId || null], t: [T.str(150), f.taskId || null], a: [T.id(), f.agentId || null] });
}
