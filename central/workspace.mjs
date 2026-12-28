import { CATALOG_VIEWS } from './catalog.mjs';
import { TASK_OPERATIONS, canApplyOperation } from './task-actions.mjs';
import { escape, externalLink } from './html.mjs';
import { renderPortfolio } from './portfolio.mjs';
import { renderInstinctLink, renderInstinctPage } from './instinct.mjs';
import { renderIdeasLink } from './ideas.mjs';
import { css } from './styles.mjs';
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

function renderCatalog({ selection, available, rows, taskOutcome, actionId, canManage }) {
  if (!selection) return '';
  const { view, page } = selection;
  const heading = CATALOG_VIEWS[view].label;
  // Visitors get counts by state, never the records themselves: no names, no titles.
  const counts = new Map();
  for (const item of rows?.rows ?? []) counts.set(item.status, (counts.get(item.status) ?? 0) + 1);
  const summary = '<dl class="metrics"><div class="metric"><dt>السجلات في هذه الصفحة</dt><dd>' + (rows?.rows.length ?? 0) + '</dd></div>' +
    [...counts.entries()].map(([status, count]) =>
      '<div class="metric"><dt>' + escape(status) + '</dt><dd>' + count + '</dd></div>').join('') + '</dl>' +
    '<p class="note">أعداد وحالات بس. التفاصيل متاحة في القسم المحلي على Windows.</p>';
  // The operator who presents the manager credential keeps the working list and its forms; anyone
  // else gets the counts. Nothing on the page names a record for a visitor.
  const list = !rows ? '' : '<ul class="directory">' + rows.rows.map((item) =>
    '<li><bdi>' + escape(item.label) + '</bdi><span class="state">' + escape(item.status) + '</span>' + renderTaskForm(item, rows.rows) + '</li>').join('') + '</ul>';
  const contents = !available ? '<p>عرض البيانات عن بُعد غير متاح. تحقق من اتصال الجهاز وإعداد المشاركة.</p>'
    : !rows ? '<p role="status">تم طلب الصفحة من الجهاز. حدّث الحالة بعد نبضة الاتصال التالية.</p>'
      : rows.rows.length === 0 ? '<p>لا توجد سجلات في هذه الصفحة.</p>' : (canManage ? list : summary);
  const back = page > 0 ? '<a class="button" href="' + catalogUrl(view, page - 1) + '">السابق</a>' : '';
  const next = rows?.more ? '<a class="button" href="' + catalogUrl(view, page + 1) + '">التالي</a>' : '';
  const outcome = TASK_OUTCOMES[taskOutcome];
  return '<section class="panel directory-panel"><h2>' + heading + '</h2>' +
    (outcome ? '<p role="status">' + outcome + '</p>' : '') + contents +
    '<div class="directory-actions">' + back + '<a class="button" href="' +
    catalogUrl(view, page) + (taskOutcome ? '&amp;action=' + encodeURIComponent(actionId) : '') + '">تحديث الصفحة</a>' + next + '</div></section>';
}

const REPOSITORY = 'https://github.com/tarek-saad-dev/DRVO-Agent-Control';
const LOCAL = 'http://127.0.0.1:47321/';
const LOCAL_ROUTES = Object.freeze({
  projects: 'projects', agents: 'team', tasks: 'tasks', conversations: 'conversations',
  memory: 'knowledge', approvals: 'execution', plans: 'execution',
});
const WORKFLOWS = [
  ['المكتب الافتراضي', 'Virtual Office', 'office', 'متابعة الفريق وتوزيع العمل.'],
  ['مركز التنفيذ', 'Execution Center', 'execution', 'التخطيط والمراجعات والموافقات المحلية.'],
  ['المدير والمشرف', 'Management', 'management', 'تخطيط المشروع والمراجعة المستقلة.'],
  ['صندوق الرسائل', 'Inbox', 'inbox', 'المراسلات والتنسيق الداخلي.'],
  ['الاجتماعات', 'Meetings', 'meetings', 'جلسات التنسيق والمتابعة.'],
  ['الذاكرة', 'Memory Center', 'memory', 'البحث في الذاكرة المحلية.'],
  ['المعرفة', 'Knowledge', 'knowledge', 'إدارة السجلات والسياق.'],
  ['الانتباه', 'Attention', 'notifications', 'الإجراءات التي تحتاج مراجعتك.'],
  ['إعدادات النظام', 'System', 'system', 'الربط وحالة التشغيل.'],
];
function renderLocalWorkflows(online, selection) {
  const route = selection && LOCAL_ROUTES[selection.view];
  if (route) return '<section class="panel"><h2>العمل الكامل على Windows</h2><p>هذه الصفحة تعرض البيانات المصرح بها فقط. التعديل والتفاصيل والموافقات متاحة في القسم المحلي الأصلي.</p>' +
    (online ? externalLink(LOCAL + '#/' + route, 'فتح القسم المحلي', 'button primary') : '<p class="note">الجهاز غير متصل؛ القسم المحلي غير متاح الآن.</p>') +
    '</section>';
  return '<section class="panel"><div class="panel-heading"><div><h2>مساحة العمل المحلية</h2><p>استخدم الأقسام الأصلية على Windows لإدارة البيانات والتنفيذ. هذه الروابط ليست تنفيذًا عن بُعد.</p></div><span class="tag">Windows</span></div>' +
    '<div class="resource-grid">' + WORKFLOWS.map(([label, en, target, description]) =>
      '<div class="resource"><span class="eyebrow" lang="en">' + en + '</span><strong>' + label + '</strong><span>' + description + '</span>' +
      (online ? externalLink(LOCAL + '#/' + target, 'فتح على Windows') : '<span class="note">يتطلب اتصال الجهاز</span>') + '</div>').join('') +
    '</div>' + (online ? '<p class="note">الروابط تعمل على جهاز Windows الذي يشغّل DRVO نفسه.</p>' : '<p class="note">يمكنك متابعة التطوير والإصدارات حتى عندما يكون Windows غير متصل.</p>') + '</section>';
}
const developmentLinks = [
  ['المستودع', 'GitHub Repository', '', 'الكود الرئيسي للمشروع والفروع والملفات.'],
  ['التغييرات', 'Commits', '/commits/main/', 'سجل التطوير على الفرع الرئيسي.'],
  ['طلبات الدمج', 'Pull Requests', '/pulls', 'مراجعة التعديلات قبل الدمج.'],
  ['البناء والاختبارات', 'GitHub Actions', '/actions', 'نتائج البناء والاختبارات السحابية.'],
  ['الإصدارات المعتمدة', 'Releases', '/releases', 'الحزم المنشورة وملف التوقيع.'],
  ['خطة المشروع', 'Master Plan', '/blob/main/MASTER_IMPLEMENTATION_PLAN.md', 'المراحل والمتطلبات المعتمدة.'],
  ['حالة التنفيذ', 'Implementation Status', '/blob/main/MASTER_IMPLEMENTATION_STATUS.md', 'آخر تسليم موثق في المستودع.'],
];

function renderDevelopment(status) {
  return renderDevelopmentStatus(status) + '<section class="panel"><div class="panel-heading"><div><h2>التطوير من أي مكان</h2>' +
    '<p>المستودع الخاص هو مصدر الكود. يمكن متابعة التطوير والبناء حتى عندما يكون Windows غير متصل.</p></div>' +
    '<span class="tag">GitHub</span></div><div class="resource-grid">' +
    developmentLinks.map(([label, en, path, description]) =>
      '<a class="resource" href="' + REPOSITORY + path + '" rel="noreferrer"><span class="eyebrow" lang="en">' + en +
      '</span><strong>' + label + '</strong><span>' + description + '</span></a>').join('') +
    '</div><p class="note">تفتح هذه الروابط البيانات الفعلية على GitHub بعد تسجيل الدخول. الروابط لا تمنح الموقع صلاحية تعديل الكود أو نشره.</p></section>' +
    '<section class="panel"><h2>مسار الإصدار</h2><ol class="release-flow"><li>تطوير ومراجعة الكود</li><li>البناء على GitHub</li><li>التوقيع والاعتماد</li><li>استقبال الإصدار على الأجهزة</li></ol>' +
    '<p>التوقيع يتم باستخدام المفتاح الموثوق خارج GitHub. لا يحتاج تطوير الكود إلى تشغيل الجهاز المحلي.</p>' +
    '<a class="button primary" href="/?section=updates">مركز التحديثات</a></section>';
}

const stateLabels = { running: 'يعمل', staged: 'مجهز للتشغيل', selected: 'نسخة مختارة', 'restart-required': 'التشغيل غير مؤكد / يحتاج تحقق' };
function renderDevelopmentStatus(status) {
  if (!status || !['fresh', 'stale'].includes(status.status)) {
    return '<section class="panel"><h2>حالة GitHub</h2><p class="note">' +
      (status?.status === 'unconfigured' ? 'لم يتم إعداد صلاحية قراءة المستودع على الخادم بعد.' : 'بيانات GitHub غير متاحة مؤقتًا.') + '</p></section>';
  }
  const build = status.build;
  const buildText = build ? escape(build.conclusion ?? build.status) : '—';
  return '<section class="panel"><div class="panel-heading"><h2>حالة GitHub</h2><span class="tag">' +
    (status.status === 'stale' ? 'آخر قراءة محفوظة — غير حديثة' : 'بيانات فعلية') +
    '</span></div><dl class="metrics development-metrics"><div class="metric"><dt>آخر Commit على main</dt><dd><a href="' +
    REPOSITORY + '/commit/' + escape(status.main) + '" rel="noreferrer"><bdi>' + escape(status.main.slice(0, 7)) +
    '</bdi></a></dd></div><div class="metric"><dt>آخر Clean build</dt><dd>' + (build ?
      '<a href="' + REPOSITORY + '/actions/runs/' + build.id + '" rel="noreferrer"><bdi>' + buildText + '</bdi></a>' : '—') +
    '</dd></div><div class="metric"><dt>آخر إصدار منشور</dt><dd><a href="' + REPOSITORY + '/releases/tag/' +
    escape(status.release.tag) + '" rel="noreferrer"><bdi>' + escape(status.release.tag) + '</bdi></a></dd></div></dl>' +
    '<p class="note">آخر قراءة: <bdi>' + new Date(status.checkedAt).toISOString() + '</bdi>. ' +
    (build && build.commit !== status.main ? 'آخر بناء لا يطابق آخر Commit. ' : '') +
    (status.release.hasCatalog ? 'يوجد ملف توقيع للإصدار؛ التحقق من التوقيع مسؤولية أداة التحديث.' : 'لا يوجد ملف تحديث موحد في هذا الإصدار.') +
    '</p></section>';
}

function renderInventory(inventory, vpsCommit, online, health, developmentStatus) {
  const labels = { extension: 'Chrome Extension', 'windows-backend': 'Windows Backend', 'windows-bridge': 'Windows Bridge', workspace: 'Local Workspace' };
  const latest = developmentStatus?.release?.tag;
  const rows = Object.entries(labels).map(([id, label]) => {
    const item = inventory?.components?.[id];
    const value = item ? escape(item.version) : id === 'windows-backend' && online && health?.backend ? escape(health.backend) : '—';
    const detail = item ? stateLabels[item.state] + (item.release ? ' · ' + escape(item.release) : '') :
      id === 'windows-backend' && online && health?.backend ? 'إصدار مبلغ عنه' : 'غير متحقق';
    return '<div><dt lang="en">' + label + '</dt><dd><bdi>' + value + '</bdi> <span class="note">' + detail + '</span></dd></div>';
  }).join('');
  return '<section class="panel"><h2>الإصدارات على الأجهزة</h2><dl class="component-list">' + rows +
    '<div><dt lang="en">VPS Backend</dt><dd>' + (vpsCommit ? '<a href="' + REPOSITORY + '/commit/' + vpsCommit +
      '" rel="noreferrer"><bdi>' + vpsCommit.slice(0, 7) + '</bdi></a> · Commit وقت بدء الخدمة' : 'غير متحقق') +
    '</dd></div></dl><p class="note">' + (inventory ? 'آخر تقرير Windows: <bdi>' + new Date(inventory.at).toISOString() + '</bdi>. ' :
      'لم يصل تقرير مكونات حديث من Windows. ') + (latest ? 'آخر إصدار منشور على GitHub: <bdi>' + escape(latest) + '</bdi>. ' : '') +
    'الإصدار المجهز للإضافة لا يثبت تشغيله في Chrome؛ والنسخة المختارة للواجهة ليست تحققًا من فتحها. هذه المعلومات لا تحل محل فحص التوافق والتوقيع المحلي.</p></section>';
}

function renderUpdates(online, health, catalog) {
  const components = [
    ['Chrome Extension', 'التحقق من الحزمة والتثبيت من Update Center المحلي، ثم Reload عند الحاجة.'],
    ['Windows Backend', 'تحديث موقع وتوافق SQL ثم إعادة تشغيل مضبوطة.'],
    ['Windows Bridge', 'تحديث محلي معتمد، يدوي أو تلقائي حسب الإعدادات.'],
    ['Workspace', 'استقبال نسخة الواجهة المحلية المعتمدة.'],
    ['VPS Backend', 'تفعيل الإصدار الموقع باستخدام آلية نشر الخادم الحالية.'],
  ];
  return renderDevelopmentStatus(catalog.developmentStatus) + renderInventory(catalog.inventory, catalog.vpsCommit, online, health, catalog.developmentStatus) +
    '<section class="panel"><div class="panel-heading"><div><h2>الإصدارات والتحديثات</h2>' +
    '<p>المصدر المعتمد هو GitHub Releases. التثبيت يتم بعد التحقق من التوقيع والتوافق على الجهاز المستهدف.</p></div>' +
    externalLink(REPOSITORY + '/releases', 'الإصدارات المنشورة') + '</div><dl class="component-list">' +
    components.map(([name, description]) => '<div><dt lang="en">' + name + '</dt><dd>' + description + '</dd></div>').join('') +
    '</dl><p class="note">إصدار Backend المبلغ عنه: <bdi>' + (online ? health?.backend ?? '—' : '—') +
    '</bdi>. التثبيت والتراجع الآمن يتمان على الجهاز المستهدف.</p></section>' +
    '<section class="panel"><h2>تحديث Windows</h2><p>افتح مركز التحديثات على جهاز Windows نفسه للتحقق من الإصدارات المعتمدة وتثبيتها أو الرجوع عنها.</p>' +
    (online ? externalLink(LOCAL + '#/updates', 'فتح Update Center المحلي', 'button primary') :
      '<p class="note">الجهاز غير متصل؛ التثبيت المحلي غير متاح الآن. يمكنك متابعة الإصدارات المنشورة من GitHub.</p>') +
    '<p class="note">الرابط المحلي يعمل فقط على الجهاز الذي يشغّل DRVO. لا يُنفذ الموقع أوامر نشر عن بُعد.</p></section>';
}

export function renderWorkspace({ online, lastSeen, health }, catalog = {}) {
  // The monitor is its own page: no workspace chrome, no nav, phone first.
  if (catalog.section === 'instinct') return renderInstinctPage(catalog.instinct?.state, catalog.instinct?.now ?? Date.now());
  const section = catalog.section === 'development' || catalog.section === 'updates' || catalog.section === 'instinct'
    ? catalog.section : 'overview';
  const last = lastSeen === null ? 'الجهاز ما اتصلش لسه'
    : new Date(lastSeen).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const metrics = [
    ['المشاريع', health?.overview?.projects ?? '—'],
    ['الوكلاء', health?.overview?.agents ?? '—'],
    ['المهام', health?.overview?.tasks ?? '—'],
    ['الـBackend المحلي', health?.backend ?? '—'],
    ['مخطط SQL Server', health?.schema ?? '—'],
    ['قاعدة البيانات', health?.database === 'ready' ? 'متصلة' : 'غير متاحة'],
  ];
  const navLink = (href, label, active) => '<a' + (active ? ' aria-current="page"' : '') + ' href="' + href + '">' + label + '</a>';
  const nav = Object.entries(CATALOG_VIEWS).map(([view, spec]) =>
    navLink(catalogUrl(view), spec.label, section === 'overview' && catalog.selection?.view === view)).join('');
  const cards = metrics.map(([label, value], index) => {
    const view = ['projects', 'agents', 'tasks'][index];
    return '<div class="metric"><dt>' + label + '</dt><dd>' + value + '</dd>' +
      (view ? '<a class="metric-link" href="' + catalogUrl(view) + '">عرض القائمة</a>' : '') + '</div>';
  }).join('');
  const heading = section === 'development' ? 'مركز التطوير' : section === 'updates' ? 'مركز التحديثات' :
      catalog.selection ? CATALOG_VIEWS[catalog.selection.view].label : 'نظرة عامة';
  const intro = 'Windows · آخر اتصال <bdi>' + last + '</bdi>';
  const overview = '<dl class="metrics">' + cards + '</dl>' + renderInstinctLink() + renderIdeasLink() +
    (catalog.selection ? '' : renderPortfolio()) + renderCatalog({ ...catalog, canManage: catalog.canManage === true }) +
    (!catalog.selection ? '<section class="panel quick-start"><h2>التطوير والتحديثات</h2><p>تابع الكود والإصدارات من أي جهاز، دون تشغيل Windows.</p><div class="directory-actions"><a class="button primary" href="/?section=development">مركز التطوير</a><a class="button" href="/?section=updates">مركز التحديثات</a></div></section>' : '') +
    renderLocalWorkflows(online, catalog.selection);
  return `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>DRVO Workspace</title><style>${css}</style></head>
<body><a class="skip" href="#main">انتقل للمحتوى</a><header class="top"><a href="/" class="brand"><span class="brand-mark" aria-hidden="true">D</span><span>DRVO <small>COMPANY OS</small></span></a><div class="directory-actions"><span class="tag">Hosted Workspace</span><a class="button" href="${section === 'overview' ? (catalog.selection ? catalogUrl(catalog.selection.view, catalog.selection.page) + (catalog.taskOutcome ? '&amp;action=' + encodeURIComponent(catalog.actionId) : '') : '/') : '/?section=' + section}">تحديث الحالة</a>${catalog.managerAvailable ? '<a class="button" href="/?view=tasks&amp;operator=1">إدارة المهام</a>' : ''}</div></header>
<div class="shell"><aside class="sidebar"><nav class="sections" aria-label="أقسام Workspace"><span class="nav-caption">مساحة العمل</span>${navLink('/', 'نظرة عامة', section === 'overview' && !catalog.selection)}${navLink('/?section=instinct', 'شغل انستكنت', section === 'instinct')}${nav}<span class="nav-caption">التطوير والنظام</span>${navLink('/?section=development', 'مركز التطوير', section === 'development')}${navLink('/?section=updates', 'مركز التحديثات', section === 'updates')}</nav><div class="sidebar-foot">DRVO TECH · Windows + VPS</div></aside>
<main id="main"><div class="intro"><div><div class="eyebrow">DRVO WORKSPACE</div><h1>${heading}</h1><p>${intro}</p></div><span class="state ${online ? 'online' : 'offline'}">${online ? 'الجهاز متصل' : 'الجهاز غير متصل'}</span></div>
${section === 'development' ? renderDevelopment(catalog.developmentStatus) : section === 'updates' ? renderUpdates(online, health, catalog) : overview}
<footer>DRVO Tech · GitHub هو مصدر التطوير · البيانات الخاصة على Windows</footer></main></div></body></html>`;
}
