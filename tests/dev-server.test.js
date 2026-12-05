import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

function rawRequest(port, reqPath, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: reqPath, method },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

test('Issue #10: dev-server blocks sibling prefix bypass, symlink escape, dotfiles, bad URIs, and handles HEAD/405 properly', async () => {
  const mod = await import('../scripts/dev-server.mjs');
  assert.equal(typeof mod.createDevServer, 'function', 'dev-server must export createDevServer');

  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ep-devsrv-'));
  const rootDir = path.join(baseDir, 'app');
  const siblingDir = path.join(baseDir, 'app-secret');
  await fs.mkdir(rootDir);
  await fs.mkdir(siblingDir);
  await fs.mkdir(path.join(rootDir, '.git'));

  await fs.writeFile(path.join(rootDir, 'index.html'), '<h1>ok</h1>');
  await fs.writeFile(path.join(rootDir, '.git', 'config'), 'secret-git-config');
  await fs.writeFile(path.join(siblingDir, 'leak.txt'), 'sibling-secret');
  await fs.symlink(path.join(siblingDir, 'leak.txt'), path.join(rootDir, 'escape-link.txt'));

  const server = mod.createDevServer(rootDir);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // 1. Valid GET /
    const ok = await rawRequest(port, '/');
    assert.equal(ok.status, 200);
    assert.equal(ok.body, '<h1>ok</h1>');

    // 2. Sibling prefix bypass via encoded slash (/..%2fapp-secret/leak.txt)
    const siblingResp = await rawRequest(port, '/..%2fapp-secret/leak.txt');
    assert.equal(siblingResp.status, 403, 'Sibling prefix traversal must return 403');
    assert.equal(siblingResp.body.includes('sibling-secret'), false);

    // 3. Symlink escape outside root
    const symResp = await rawRequest(port, '/escape-link.txt');
    assert.equal(symResp.status, 403, 'Symlink escaping root must return 403');
    assert.equal(symResp.body.includes('sibling-secret'), false);

    // 4. Dotfile (.git/config) exposure blocked
    const gitResp = await rawRequest(port, '/.git/config');
    assert.equal(gitResp.status, 403, 'Dotfiles like /.git/config must return 403');

    // 5. Malformed percent-encoding returns 400
    const badUri = await rawRequest(port, '/%E0%A4%A');
    assert.equal(badUri.status, 400);

    // 6. HEAD sends headers with empty body; POST returns 405
    const headResp = await rawRequest(port, '/', 'HEAD');
    assert.equal(headResp.status, 200);
    assert.equal(headResp.body, '');
    assert.equal(Number(headResp.headers['content-length']), Buffer.byteLength('<h1>ok</h1>'));

    const postResp = await rawRequest(port, '/', 'POST');
    assert.equal(postResp.status, 405);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(baseDir, { recursive: true, force: true });
  }
});

test('Issue #37: dev-server blocks in-repo symlinks pointing to dotfiles like .git/config', async () => {
  const mod = await import('../scripts/dev-server.mjs');
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ep-devsrv-dot-'));
  const rootDir = path.join(baseDir, 'app');
  await fs.mkdir(rootDir);
  await fs.mkdir(path.join(rootDir, '.git'));
  await fs.writeFile(path.join(rootDir, '.git', 'config'), 'secret-git-config');
  await fs.symlink(path.join(rootDir, '.git', 'config'), path.join(rootDir, 'innocent.txt'));

  const server = mod.createDevServer(rootDir);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const resp = await rawRequest(port, '/innocent.txt');
    assert.equal(resp.status, 403, 'Symlink targeting .git/config must return 403');
    assert.equal(resp.body.includes('secret-git-config'), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(baseDir, { recursive: true, force: true });
  }
});
