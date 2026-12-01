#!/usr/bin/env node
// Serves site/dist/ under the base path, the way GitHub Pages does: /manifold/... maps to dist/...,
// a directory serves its index.html, and anything missing gets dist/404.html with status 404.
// Usage: npm run serve [-- --port 4173]   (PORT and SITE_BASE also work)

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(process.env.SITE_OUT || path.join(here, 'dist'));
let base = process.env.SITE_BASE ?? '/manifold/';
if (!base.endsWith('/')) base += '/';
const argPort = process.argv.indexOf('--port');
const port = Number(argPort > -1 ? process.argv[argPort + 1] : process.env.PORT || 4173);

const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

if (!fs.existsSync(path.join(dist, 'index.html'))) {
  console.error(`No built site in ${dist}. Run "npm run build" first.`);
  process.exit(1);
}

const send = (res, status, file) => {
  res.writeHead(status, { 'content-type': types[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/' || url.pathname === base.slice(0, -1)) {
    res.writeHead(302, { location: base });
    return res.end();
  }
  if (url.pathname.startsWith(base)) {
    let rel;
    try {
      rel = decodeURIComponent(url.pathname.slice(base.length));
    } catch {
      rel = '\0';
    }
    const file = path.join(dist, rel);
    if (file.startsWith(dist) && !rel.includes('\0')) {
      if (fs.existsSync(file) && fs.statSync(file).isFile()) return send(res, 200, file);
      if (fs.existsSync(path.join(file, 'index.html'))) {
        if (!url.pathname.endsWith('/')) {
          res.writeHead(301, { location: url.pathname + '/' + url.search });
          return res.end();
        }
        return send(res, 200, path.join(file, 'index.html'));
      }
    }
  }
  send(res, 404, path.join(dist, '404.html'));
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Serving ${dist} at http://127.0.0.1:${port}${base}`);
});
