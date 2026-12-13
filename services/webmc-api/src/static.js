import { randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { extname } from 'node:path';

const types = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon' };
const pages = { '/': 'index.html', '/login': 'login.html', '/register': 'register.html',
  '/account': 'account.html', '/admin': 'admin.html', '/api-docs': 'api-docs.html' };

export async function loadStatic() {
  const root = new URL('../public/', import.meta.url);
  const files = new Map();
  const setup = { data: await readFile(new URL('setup.html', root)), type: 'text/html; charset=utf-8' };
  for (const [path, file] of Object.entries(pages)) {
    files.set(path, { data: await readFile(new URL(file, root)), type: 'text/html; charset=utf-8' });
  }
  const dist = new URL('../web/dist/', import.meta.url);
  for (const dir of [new URL('assets/', root), dist]) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const type = types[extname(entry.name)];
      if (!entry.isFile() || !type || !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(entry.name)) continue;
      files.set('/assets/' + entry.name, { data: await readFile(new URL(entry.name, dir)), type });
    }
  }
  for (const name of ['admin.js', 'admin.css', 'portal.js', 'setup.js']) {
    if (!files.has('/assets/' + name)) throw new Error('缺少前端资源，请运行 npm run build');
  }
  return (req, res, pathname, setupMode = false) => {
    if (!['GET', 'HEAD'].includes(req.method)) return false;
    const file = setupMode ? setup : files.get(pathname);
    if (!file) return false;
    let data = file.data;
    if (!setupMode && pathname === '/admin') {
      const nonce = randomBytes(18).toString('base64');
      const policy = res.getHeader('Content-Security-Policy');
      res.setHeader('Content-Security-Policy', policy.replace("style-src 'self'", "style-src 'self' 'nonce-" + nonce + "'"));
      data = Buffer.from(data.toString().replace('__STYLE_NONCE__', nonce));
    }
    res.writeHead(200, { 'Content-Type': file.type, 'Content-Length': data.length,
      'Cache-Control': file.type.startsWith('text/html') ? 'no-store' : 'no-cache' });
    res.end(req.method === 'HEAD' ? undefined : data);
    return true;
  };
}
