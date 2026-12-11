import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('./workspace.css', import.meta.url), 'utf8');

export function renderWorkspace({ online, lastSeen, health }) {
  const last = lastSeen === null ? 'لم يتصل الجهاز بعد' : new Date(lastSeen).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const metrics = [
    ['الـBackend المحلي', health?.backend ?? '—'],
    ['مخطط SQL Server', health?.schema ?? '—'],
    ['قاعدة البيانات', health?.database === 'ready' ? 'متصلة' : 'غير متاحة'],
  ];
  if (health?.overview) {
    metrics.push(['المشاريع', health.overview.projects], ['الوكلاء', health.overview.agents], ['المهام', health.overview.tasks]);
  }
  const cards = metrics.map(([label, value]) => `<div class="metric"><dt>${label}</dt><dd>${value}</dd></div>`).join('');
  return `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>DRVO Workspace</title><style>${css}</style></head>
<body><header class="top"><a href="/" class="brand">DRVO Workspace</a><a class="button" href="/">تحديث الحالة</a></header>
<main><div class="intro"><div><h1>لوحة التشغيل</h1><p>Windows · آخر اتصال <bdi>${last}</bdi></p></div>
<span class="state ${online ? 'online' : 'offline'}">${online ? 'الجهاز متصل' : 'الجهاز غير متصل'}</span></div>
<dl class="metrics">${cards}</dl>
<section class="panel"><h2>الإدارة والتنفيذ على الجهاز</h2><p>افتح Workspace المحلية من نفس جهاز Windows للوصول إلى المشاريع والوكلاء والمحادثات والموافقات.</p>
<a class="button primary" href="http://127.0.0.1:47321/" rel="noreferrer">فتح Workspace المحلية</a></section>
</main></body></html>`;
}
