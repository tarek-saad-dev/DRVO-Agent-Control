import { readFileSync } from 'node:fs';
import { CATALOG_VIEWS } from './catalog.mjs';

const css = readFileSync(new URL('./workspace.css', import.meta.url), 'utf8');

const escape = (text) => text.replace(/[&<>"']/g, (character) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const catalogUrl = (view, page = 0) => '/?view=' + view + '&amp;page=' + page;

function renderCatalog({ selection, available, rows }) {
  if (!selection) return '';
  const { view, page } = selection;
  const heading = CATALOG_VIEWS[view].label;
  const contents = !available ? '<p>عرض البيانات عن بُعد غير متاح. تحقق من اتصال الجهاز وإعداد المشاركة.</p>'
    : !rows ? '<p role="status">تم طلب الصفحة من الجهاز. حدّث الحالة بعد نبضة الاتصال التالية.</p>'
      : rows.rows.length === 0 ? '<p>لا توجد سجلات في هذه الصفحة.</p>'
        : '<ul class="directory">' + rows.rows.map((item) =>
          '<li><bdi>' + escape(item.label) + '</bdi><span class="state">' + escape(item.status) + '</span></li>').join('') + '</ul>';
  const back = page > 0 ? '<a class="button" href="' + catalogUrl(view, page - 1) + '">السابق</a>' : '';
  const next = rows?.more ? '<a class="button" href="' + catalogUrl(view, page + 1) + '">التالي</a>' : '';
  return '<section class="panel directory-panel"><h2>' + heading + '</h2>' + contents +
    '<div class="directory-actions">' + back + '<a class="button" href="' + catalogUrl(view, page) + '">تحديث الصفحة</a>' + next + '</div></section>';
}

export function renderWorkspace({ online, lastSeen, health }, catalog = {}) {
  const last = lastSeen === null ? 'لم يتصل الجهاز بعد' : new Date(lastSeen).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const metrics = [
    ['الـBackend المحلي', health?.backend ?? '—'],
    ['مخطط SQL Server', health?.schema ?? '—'],
    ['قاعدة البيانات', health?.database === 'ready' ? 'متصلة' : 'غير متاحة'],
  ];
  if (health?.overview) {
    metrics.push(['المشاريع', health.overview.projects], ['الوكلاء', health.overview.agents], ['المهام', health.overview.tasks]);
  }
  const nav = Object.entries(CATALOG_VIEWS).map(([view, section]) =>
    '<a' + (catalog.selection?.view === view ? ' aria-current="page"' : '') +
    ' href="' + catalogUrl(view) + '">' + section.label + '</a>').join('');
  const cards = metrics.map(([label, value]) => `<div class="metric"><dt>${label}</dt><dd>${value}</dd></div>`).join('');
  return `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>DRVO Workspace</title><style>${css}</style></head>
<body><header class="top"><a href="/" class="brand">DRVO Workspace</a><a class="button" href="/">تحديث الحالة</a></header>
<main><nav class="sections" aria-label="أقسام Workspace"><a href="/">التشغيل</a>${nav}</nav><div class="intro"><div><h1>لوحة التشغيل</h1><p>Windows · آخر اتصال <bdi>${last}</bdi></p></div>
<span class="state ${online ? 'online' : 'offline'}">${online ? 'الجهاز متصل' : 'الجهاز غير متصل'}</span></div>
<dl class="metrics">${cards}</dl>
${renderCatalog(catalog)}
<section class="panel"><h2>الإدارة والتنفيذ على الجهاز</h2><p>افتح Workspace المحلية من نفس جهاز Windows للوصول إلى المشاريع والوكلاء والمحادثات والموافقات.</p>
<a class="button primary" href="http://127.0.0.1:47321/" rel="noreferrer">فتح Workspace المحلية</a></section>
</main></body></html>`;
}
