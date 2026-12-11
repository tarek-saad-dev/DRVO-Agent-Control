import { readFileSync } from 'node:fs';
import { CATALOG_VIEWS } from './catalog.mjs';
import { TASK_OPERATIONS, canApplyOperation } from './task-actions.mjs';

const css = readFileSync(new URL('./workspace.css', import.meta.url), 'utf8');

const escape = (text) => text.replace(/[&<>"']/g, (character) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const catalogUrl = (view, page = 0) => '/?view=' + view + '&amp;page=' + page;

const TASK_OUTCOMES = {
  pending: 'التغيير في انتظار اتصال الجهاز.',
  dispatched: 'التغيير قيد التحقق على Windows.',
  applied: 'تم تطبيق الإجراء على Windows. أي إرسال يحتاج تأكيدًا محليًا.',
  rejected: 'رفض الـBackend المحلي التغيير. حدّث المهمة وراجع حالتها.',
  expired: 'انتهت مهلة الطلب قبل استلامه على Windows.',
  unknown: 'نتيجة التغيير غير مؤكدة. تحقّق من الحالة الحالية قبل أي إجراء آخر.',
};

function renderTaskForm({ choice, status, kind }, rows) {
  if (!choice) return '';
  const prerequisites = kind === 'task' ? rows.filter((item) => item.choice && item.choice !== choice) : [];
  const options = Object.entries(TASK_OPERATIONS)
    .filter(([operation]) => canApplyOperation(operation, status, kind) &&
      (operation !== 'add-dependency' || prerequisites.length))
    .map(([value, label]) => '<option value="' + value + '">' + label + '</option>').join('');
  if (!options) return '';
  return '<form method="post" action="/" class="task-action">' +
    '<input type="hidden" name="choice" value="' + choice + '">' +
    '<select aria-label="إجراء المهمة" name="operation" required><option value="">اختر إجراءً</option>' +
    options + '</select>' + (prerequisites.length
      ? '<select aria-label="المهمة السابقة" name="prerequisite"><option value="">المهمة السابقة (للربط فقط)</option>' +
        prerequisites.map((item) => '<option value="' + item.choice + '">' + escape(item.label) + '</option>').join('') + '</select>'
      : '') + '<button type="submit" class="button">تطبيق</button></form>';
}

function renderCatalog({ selection, available, rows, taskOutcome, actionId }) {
  if (!selection) return '';
  const { view, page } = selection;
  const heading = CATALOG_VIEWS[view].label;
  const contents = !available ? '<p>عرض البيانات عن بُعد غير متاح. تحقق من اتصال الجهاز وإعداد المشاركة.</p>'
    : !rows ? '<p role="status">تم طلب الصفحة من الجهاز. حدّث الحالة بعد نبضة الاتصال التالية.</p>'
      : rows.rows.length === 0 ? '<p>لا توجد سجلات في هذه الصفحة.</p>'
        : '<ul class="directory">' + rows.rows.map((item) =>
          '<li><bdi>' + escape(item.label) + '</bdi><span class="state">' + escape(item.status) + '</span>' + renderTaskForm(item, rows.rows) + '</li>').join('') + '</ul>';
  const back = page > 0 ? '<a class="button" href="' + catalogUrl(view, page - 1) + '">السابق</a>' : '';
  const next = rows?.more ? '<a class="button" href="' + catalogUrl(view, page + 1) + '">التالي</a>' : '';
  const outcome = TASK_OUTCOMES[taskOutcome];
  return '<section class="panel directory-panel"><h2>' + heading + '</h2>' +
    (outcome ? '<p role="status">' + outcome + '</p>' : '') + contents +
    '<div class="directory-actions">' + back + '<a class="button" href="' +
    catalogUrl(view, page) + (taskOutcome ? '&amp;action=' + encodeURIComponent(actionId) : '') + '">تحديث الصفحة</a>' + next + '</div></section>';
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
<body><header class="top"><a href="/" class="brand">DRVO Workspace</a><div class="directory-actions"><a class="button" href="/">تحديث الحالة</a>${catalog.managerAvailable ? '<a class="button" href="/?view=tasks&amp;operator=1">إدارة المهام</a>' : ''}</div></header>
<main><nav class="sections" aria-label="أقسام Workspace"><a href="/">التشغيل</a>${nav}</nav><div class="intro"><div><h1>لوحة التشغيل</h1><p>Windows · آخر اتصال <bdi>${last}</bdi></p></div>
<span class="state ${online ? 'online' : 'offline'}">${online ? 'الجهاز متصل' : 'الجهاز غير متصل'}</span></div>
<dl class="metrics">${cards}</dl>
${renderCatalog(catalog)}
<section class="panel"><h2>الإدارة والتنفيذ على الجهاز</h2><p>افتح Workspace المحلية من نفس جهاز Windows للوصول إلى المشاريع والوكلاء والمحادثات والموافقات.</p>
<a class="button primary" href="http://127.0.0.1:47321/" rel="noreferrer">فتح Workspace المحلية</a></section>
</main></body></html>`;
}
