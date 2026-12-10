// Conversation import (official ChatGPT data export, conversations.json) and manual entries.
// Source-specific parsing lives here; storage goes through the same idempotent sync events.
import crypto from 'node:crypto';
import { Pool } from './db';
import { applyEvents, SyncEvent } from './sync';

const textOf = (c: any): string => {
  if (!c) return '';
  if (typeof c.text === 'string') return c.text;
  const parts = Array.isArray(c.parts) ? c.parts : [];
  return parts.map((p: any) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('\n');
};

/** Linear message order of one exported conversation: walk from current_node up to the root. */
export function linearize(conv: any): { id: string; role: string; text: string; at: number | null }[] {
  const map = conv?.mapping || {};
  const chain: any[] = [];
  const seen = new Set<string>();
  for (let id = conv?.current_node || null; id && map[id] && !seen.has(id); id = map[id].parent) { seen.add(id); chain.push(map[id]); }
  chain.reverse();
  const out: { id: string; role: string; text: string; at: number | null }[] = [];
  for (const n of chain) {
    const m = n.message; if (!m) continue;
    const role = m.author?.role; if (role !== 'user' && role !== 'assistant') continue;
    const text = textOf(m.content).trim(); if (!text) continue;
    out.push({ id: String(m.id || n.id), role, text, at: typeof m.create_time === 'number' ? Math.round(m.create_time * 1000) : null });
  }
  return out;
}

export async function importChatgptConversation(pool: Pool, agentId: string, conv: any) {
  const id = String(conv?.id || conv?.conversation_id || '');
  if (!id) throw new Error('conversation-id-missing');
  const msgs = linearize(conv);
  const events: SyncEvent[] = [{
    key: `import:conv:${id}`, type: 'conversation.upsert',
    payload: { conversationId: id, agentId, url: `https://chatgpt.com/c/${id}`, status: 'imported', createdAt: typeof conv.create_time === 'number' ? Math.round(conv.create_time * 1000) : undefined },
  }];
  for (const m of msgs) {
    events.push({ key: `import:msg:${id}:${m.id}`, type: 'message.append', payload: { agentId, conversationId: id, conversationUrl: `https://chatgpt.com/c/${id}`, clientKey: `import:${m.id}`, externalId: m.id, role: m.role, content: m.text, source: 'import', at: m.at ?? undefined } });
  }
  const res = await applyEvents(pool, events);
  const failed = res.find((r) => r.status === 'failed');
  if (failed) throw new Error(`import-failed: ${failed.error}`);
  const added = res.filter((r) => r.status === 'applied' && r.data && r.data.duplicate === false).length;
  return { conversationId: id, title: conv.title || null, messages: msgs.length, added, skipped: msgs.length - added };
}

export async function addManualMessage(pool: Pool, b: any) {
  const role = b.role === 'assistant' ? 'assistant' : 'user';
  const key = `manual:${crypto.randomUUID()}`;
  const res = await applyEvents(pool, [{ key, type: 'message.append', payload: { agentId: b.agentId, conversationId: b.conversationId, clientKey: key, role, content: b.content, source: 'manual', at: Date.now() } }]);
  if (res[0].status === 'failed') throw new Error(res[0].error || 'failed');
  return res[0];
}

export async function addManualSummary(pool: Pool, b: any) {
  const key = `manual:sum:${crypto.randomUUID()}`;
  const res = await applyEvents(pool, [{ key, type: 'summary.add', payload: { key, agentId: b.agentId, conversationId: b.conversationId, summary: b.summary, source: 'manual', at: Date.now() } }]);
  if (res[0].status === 'failed') throw new Error(res[0].error || 'failed');
  return res[0];
}
