import { readFileSync } from 'node:fs';
import { escape, href } from './html.mjs';

// Curated from the verified VPS mappings in the infrastructure registry. The file holds no
// credentials and no internal paths; only what a signed-in operator may already see.
const STATUS = {
  live: { label: 'على السيرفر', className: 'live' },
  staging: { label: 'تجريبي', className: 'staging' },
};

function load() {
  try {
    const data = JSON.parse(readFileSync(new URL('./portfolio.json', import.meta.url), 'utf8'));
    if (!Array.isArray(data?.projects)) return [];
    return data.projects.filter((item) => item && typeof item.id === 'string' &&
      typeof item.name === 'string' && typeof item.summary === 'string' &&
      Object.hasOwn(STATUS, item.status) && Array.isArray(item.domains) &&
      item.domains.every((domain) => typeof domain === 'string' && /^[a-z0-9.-]{1,120}$/.test(domain)));
  } catch {
    return [];
  }
}

const PROJECTS = Object.freeze(load());

export const portfolioCount = PROJECTS.length;

export function renderPortfolio() {
  if (!PROJECTS.length) return '';
  const cards = PROJECTS.map((project) => {
    const state = STATUS[project.status];
    const domains = project.domains.length
      ? '<span class="portfolio-domain" dir="ltr">' + project.domains.map((domain) =>
        '<a href="' + href('https://' + domain + '/') + '" rel="noreferrer">' + escape(domain) + '</a>').join('<span aria-hidden="true"> · </span>') + '</span>'
      : '<span class="portfolio-domain muted">من غير دومين عام</span>';
    return '<article class="portfolio-card"><div class="portfolio-head"><h3>' + escape(project.name) +
      '</h3><span class="badge ' + state.className + '">' + state.label + '</span></div>' +
      '<p class="portfolio-kind">' + escape(project.kind) + '</p>' +
      '<p class="portfolio-summary">' + escape(project.summary) + '</p>' + domains + '</article>';
  }).join('');
  return '<section class="panel portfolio-panel"><div class="panel-heading"><div><h2>محفظة DRVO</h2>' +
    '<p>' + PROJECTS.length + ' مشاريع مسجّلة على سيرفر DRVO. الحالة مأخوذة من سجل البنية التحتية، ' +
    'واللي تحته دومين بيفتح في تاب جديد.</p></div><span class="tag">VPS</span></div>' +
    '<div class="portfolio-grid">' + cards + '</div>' +
    '<p class="note">الحالة هنا وصف للسجل مش فحص لايف للحظة دي. فحص التشغيل بيتم من مركز التطوير.</p></section>';
}
