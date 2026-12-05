import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 4173);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
};

export function createDevServer(rootDir = ROOT) {
  const resolvedRoot = path.resolve(rootDir);
  const rootRealPromise = fs.realpath(resolvedRoot);

  return http.createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' });
      res.end('Method Not Allowed');
      return;
    }

    let reqPath;
    try {
      const url = new URL(req.url || '/', `http://localhost:${PORT}`);
      reqPath = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }

    if (reqPath.includes('\0')) {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }

    if (reqPath.endsWith('/')) reqPath += 'index.html';

    try {
      const rootReal = await rootRealPromise;
      const rootPrefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
      const resolved = path.resolve(rootReal, `.${reqPath}`);

      if (!resolved.startsWith(rootPrefix)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }

      const relSegments = path.relative(rootReal, resolved).split(path.sep);
      if (relSegments.some((seg) => seg.startsWith('.'))) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }

      let realFile;
      try {
        realFile = await fs.realpath(resolved);
      } catch {
        res.writeHead(404);
        res.end('Not found');
        return;
      }

      if (!realFile.startsWith(rootPrefix)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }

      const realRelSegments = path.relative(rootReal, realFile).split(path.sep);
      if (realRelSegments.some((seg) => seg.startsWith('.'))) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }

      const stat = await fs.stat(realFile);
      if (!stat.isFile()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }

      const ext = path.extname(realFile).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const data = await fs.readFile(realFile);

      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': data.length,
        'Cache-Control': 'no-cache',
      });
      res.end(method === 'HEAD' ? undefined : data);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createDevServer(ROOT);
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`EchoPocket dev server running at http://127.0.0.1:${PORT}/`);
  });
}
