import { readFileSync } from 'node:fs';

// One stylesheet for the hosted pages. It is inlined into every response because the
// central service serves no static assets and its CSP allows inline styles only.
export const css = readFileSync(new URL('./workspace.css', import.meta.url), 'utf8');
