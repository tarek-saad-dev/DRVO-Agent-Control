// Zero-dependency server for the mock conversation page.
// Usage: node tests/mock/server.mjs [port]   → http://127.0.0.1:<port>/mock/c/<id>
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const dir = path.dirname(fileURLToPath(import.meta.url));

export function startMockServer(port = 4173, host = '127.0.0.1') {
  const server = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    try {
      if (pathname === '/mock/mock.js') {
        res.writeHead(200, { 'content-type': 'text/javascript' });
        return res.end(await readFile(path.join(dir, 'mock.js')));
      }
      if (/^\/mock\/c\/[A-Za-z0-9_-]+\/?$/.test(pathname)) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(await readFile(path.join(dir, 'conversation.html')));
      }
      res.writeHead(404).end('not found');
    } catch (e) {
      res.writeHead(500).end(String(e));
    }
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2]) || 4173;
  await startMockServer(port);
  console.log(`Mock conversation: http://127.0.0.1:${port}/mock/c/demo-1`);
}
