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
  // The site is open to anyone with the link, so the portfolio shows how many projects sit in
  // each state and nothing else: no names, no summaries, no domains.
  const byState = Object.keys(STATUS).map((key) => ({
    label: STATUS[key].label,
    className: STATUS[key].className,
    count: PROJECTS.filter((project) => project.status === key).length,
  }));
  const cards = byState.map((entry) =>
    '<div class="metric"><dt>' + entry.label + '</dt><dd>' + entry.count + '</dd></div>').join('');
  return '<section class="panel portfolio-panel"><div class="panel-heading"><div><h2>محفظة DRVO</h2>' +
    '<p>' + PROJECTS.length + ' مشاريع مسجّلة على سيرفر DRVO، بأعداد بس. أسماء المشاريع والدومينات مش بتتعرض هنا.</p></div><span class="tag">VPS</span></div>' +
    '<dl class="metrics">' + cards + '</dl>' +
    '<p class="note">الحالة هنا وصف للسجل مش فحص لايف للحظة دي. فحص التشغيل بيتم من مركز التطوير.</p></section>';
}
