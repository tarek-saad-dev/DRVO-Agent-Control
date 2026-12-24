// Small, dependency-free HTML helpers shared by the hosted pages.
const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export const escape = (value) => String(value).replace(/[&<>"']/g, (character) => ENTITIES[character]);

const SAFE_HREF = /^(?:https:\/\/[a-z0-9.-]+|http:\/\/127\.0\.0\.1(?::\d{1,5})?)\/[^\s"'<>]*$/i;

// Only absolute https links (and the loopback workspace the operator opens locally) are rendered;
// anything else falls back to '#'.
export const href = (value) => (typeof value === 'string' && SAFE_HREF.test(value) ? escape(value) : '#');

export const externalLink = (url, label, className = 'button') =>
  '<a class="' + className + '" href="' + href(url) + '" rel="noreferrer">' + escape(label) + '</a>';

export const shortSha = (value) => (typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) ? value.slice(0, 7) : null);
