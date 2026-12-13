import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { openDatabase, migrate } from '../src/database.js';
import { Store } from '../src/store.js';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { BrowserSessions } from '../src/browser.js';
import { createClientIp } from '../src/security.js';

async function portal(t, firstRun = false) {
  const database = await openDatabase('sqlite::memory:');
  let app;
  t.after(async () => { await app?.close(); await database.close(); });
  await migrate(database);
  if (!firstRun) await database.query('UPDATE server_config SET setup_complete=TRUE,registration_enabled=TRUE WHERE id=1');
  const config = loadConfig({ DATABASE_URL: 'sqlite::memory:' });
  let setupToken;
  app = await createApp({ store: new Store(database), config, logger: {
    warn(message) { if (firstRun) setupToken = message.match(/[a-f0-9]{64}$/)?.[0]; }, error() {},
  } });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const jar = new Map();
  let csrf;
  const request = async (path, { method = 'GET', body, raw = false, headers = {}, cookie = true, protection = true, origin = base } = {}) => {
    const response = await fetch(base + path, { method, headers: {
      ...(cookie && jar.size ? { Cookie: [...jar].map(([key, value]) => `${key}=${value}`).join('; ') } : {}),
      ...(method !== 'GET' && method !== 'HEAD' ? { Origin: origin } : {}),
      ...(protection && csrf ? { 'X-CSRF-Token': csrf } : {}),
      ...(body !== undefined ? { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' } : {}), ...headers,
    }, body: body === undefined ? undefined : raw ? body : JSON.stringify(body) });
    for (const raw of response.headers.getSetCookie()) {
      const [name, value] = raw.split(';')[0].split('=');
      if (/Max-Age=0(?:;|$)/.test(raw)) jar.delete(name);
      else jar.set(name, value);
    }
    const data = response.headers.get('content-type')?.startsWith('application/json') ? await response.json() : await response.text();
    if (data.csrfToken) csrf = data.csrfToken;
    return { status: response.status, data, headers: response.headers };
  };
  return { request, jar, config, base, setupToken };
}

test('portal pages use fixed public routes and secure response headers', async (t) => {
  const { request } = await portal(t);
  for (const path of ['/', '/login', '/register', '/account', '/api-docs']) {
    const response = await request(path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-type'), /^text\/html/);
    assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.data, /lang="zh/);
  }
  const head = await request('/login', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.data, '');
  for (const path of ['/src/main.js', '/package.json', '/.env', '/data/webmc.sqlite', '/assets/..%2f..%2fsrc/main.js', '/assets/%00.js']) {
    assert.equal((await request(path)).status, 404, path);
  }
});

test('portal assets are packaged and browser cookie uploads require CSRF', async (t) => {
  const { request, jar } = await portal(t);
  const css = await request('/assets/site.css');
  const script = await request('/assets/portal.js');
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /^text\/css/);
  assert.match(css.data, /@media/);
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type'), /^text\/javascript/);
  assert.match(script.data, /X-CSRF-Token/);
  assert.match((await request('/login')).data, /method="post"[^>]*action="\/api\/browser\/login"/);

  await request('/api/browser/session');
  const registered = await request('/api/browser/register', { method: 'POST', body: { username: 'UploadUser', password: 'portal_password' } });
  assert.equal(registered.status, 201);
  assert(jar.has('webmc_session'));
  assert(!jar.has('webmc_csrf'));
  const denied = await request('/api/saves?name=World', { method: 'PUT', body: Buffer.from([1, 2, 3]), raw: true, protection: false });
  assert.equal(denied.status, 403, JSON.stringify(denied.data));
  const accepted = await request('/api/saves?name=World', { method: 'PUT', body: Buffer.from([1, 2, 3]), raw: true });
  assert.equal(accepted.status, 503, JSON.stringify(accepted.data));
  assert.match(accepted.data.error, /WebDAV/);
});

test('browser cookies, CSRF, account sessions and password rotation work end to end', async (t) => {
  const { request, jar, config } = await portal(t);
  assert.equal((await request('/api/account/me')).status, 401);
  const anonymous = await request('/api/browser/session');
  assert.equal(anonymous.status, 200);
  assert.equal(anonymous.data.account, null);
  assert.equal(anonymous.data.csrfToken.length, 64);
  const anonymousToken = anonymous.data.csrfToken;
  const cookie = anonymous.headers.getSetCookie()[0];
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert(!cookie.includes('Domain='));
  assert.equal((await request('/api/browser/register', { method: 'POST', protection: false,
    body: { username: 'PortalUser', password: 'portal_password' } })).status, 403);
  const register = await request('/api/browser/register', { method: 'POST', body: { username: 'PortalUser', password: 'portal_password' } });
  assert.equal(register.status, 201, JSON.stringify(register.data));
  assert.equal(register.data.account.username, 'PortalUser');
  assert(!Object.hasOwn(register.data, 'token'));
  assert.notEqual(register.data.csrfToken, anonymousToken);
  assert(jar.has('webmc_session'));
  assert.equal((await request('/api/account/me')).status, 200);
  assert.equal((await request('/api/account/update', { method: 'POST', body: { name: '玩家' }, protection: false })).status, 403);
  assert.equal((await request('/api/account/update', { method: 'POST', body: { name: '玩家' },
    headers: { 'X-CSRF-Token': anonymousToken } })).status, 403);
  config.origins.push('https://game.example');
  // CORS permission for a game frontend does not grant permission to use the portal cookie.
  assert.equal((await request('/api/account/update', { method: 'POST', origin: 'https://game.example', body: { name: 'changed' } })).status, 403);
  assert.equal((await request('/api/browser/session', { headers: { Origin: 'https://game.example' } })).status, 403);
  assert.equal((await request('/api/account/me', { headers: { 'Sec-Fetch-Site': 'same-site' } })).status, 403);
  const updated = await request('/api/account/update', { method: 'POST', body: { name: '玩家' } });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.account.name, '玩家');
  const clientLogin = await request('/api/account/login', { method: 'POST', cookie: false,
    body: { username: 'PortalUser', password: 'portal_password' } });
  assert.equal(clientLogin.status, 200);
  assert.equal(clientLogin.data.token.length, 64);
  const sessions = await request('/api/account/sessions');
  assert.equal(sessions.status, 200);
  assert.equal(sessions.data.sessions.length, 2);
  const current = sessions.data.sessions.find((session) => session.current);
  assert(current);
  assert.equal(sessions.data.sessions.filter((session) => session.current).length, 1);
  assert(!JSON.stringify(sessions.data).includes('token_hash'));
  const revoked = await request('/api/account/sessions/revoke-others', { method: 'POST', body: {} });
  assert.equal(revoked.status, 200);
  assert.equal((await request('/api/account/me', { cookie: false, headers: { Authorization: `Bearer ${clientLogin.data.token}` } })).status, 401);
  assert.equal((await request('/api/account/password', { method: 'POST', body: { currentPassword: 'wrong_password', newPassword: 'new_password' } })).status, 401);
  const changed = await request('/api/account/password', { method: 'POST', body: { currentPassword: 'portal_password', newPassword: 'new_password' } });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));
  assert(!jar.has('webmc_session'));
  assert.equal((await request('/api/account/me')).status, 401);
  await request('/api/browser/session');
  assert.equal((await request('/api/browser/login', { method: 'POST', body: { username: 'PortalUser', password: 'portal_password' } })).status, 401);
  assert.equal((await request('/api/browser/login', { method: 'POST', body: { username: 'PortalUser', password: 'new_password' } })).status, 200);
  const refreshed = await request('/api/browser/session');
  assert.equal(refreshed.data.account.name, '玩家');
  const logout = await request('/api/browser/logout', { method: 'POST', body: {} });
  assert.equal(logout.status, 200);
  assert(!jar.has('webmc_session'));
});

test('unlisted browser origins cannot submit login forms and stale cookies can recover', async (t) => {
  const { request } = await portal(t);
  await request('/api/browser/session');
  assert.equal((await request('/api/account/login', { method: 'POST', body: { username: 'PortalUser', password: 'portal_password' },
    origin: 'https://attacker.example' })).status, 403);
  assert.equal((await request('/api/browser/login', { method: 'POST', body: { username: 'PortalUser', password: 'portal_password' },
    headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  const stale = await request('/api/browser/session', { headers: { Cookie: `webmc_session=${'a'.repeat(64)}` } });
  assert.equal(stale.status, 200);
  assert.equal(stale.data.account, null);
  assert.equal(stale.data.csrfToken.length, 64);
});

test('public HTTPS uses host-only secure cookies and proxy headers require a trusted peer', async () => {
  assert.throws(() => loadConfig({ TRUST_PROXY_HEADERS: 'true' }), /TRUSTED_PROXY_IPS/);
  assert.throws(() => loadConfig({ TRUSTED_PROXY_IPS: '127.0.0.1/99' }));
  assert.throws(() => loadConfig({ PUBLIC_ORIGIN: 'http://mc.example' }), /HTTPS/);
  assert.throws(() => loadConfig({ PUBLIC_ORIGIN: 'https://mc.example/' }));
  const config = loadConfig({ PUBLIC_ORIGIN: 'https://mc.example', TRUST_PROXY_HEADERS: 'true', TRUSTED_PROXY_IPS: '10.0.0.0/24,::1' });
  const clientIp = createClientIp(config);
  assert.equal(clientIp({ socket: { remoteAddress: '192.0.2.1' }, headers: { 'x-real-ip': '198.51.100.2' } }), '192.0.2.1');
  assert.equal(clientIp({ socket: { remoteAddress: '::ffff:10.0.0.5' }, headers: { 'x-real-ip': '198.51.100.2' } }), '198.51.100.2');
  assert.equal(clientIp({ socket: { remoteAddress: '::1' }, headers: { 'x-real-ip': 'invalid' } }), '::1');
  const browser = new BrowserSessions({}, config);
  const req = { headers: { host: 'internal:8080' }, socket: {} };
  const values = new Map();
  const res = { setHeader(key, value) { values.set(key, value); }, getHeader(key) { return values.get(key); } };
  const token = 'b'.repeat(64);
  const issued = browser.issue(req, res, { token, account: { name: '玩家' }, expiresIn: 2592000 });
  assert(!Object.hasOwn(issued, 'token'));
  for (const cookie of values.get('Set-Cookie')) {
    assert.match(cookie, /^__Host-webmc_/);
    assert.match(cookie, /; Secure/);
    assert.match(cookie, /; HttpOnly/);
    assert(!cookie.includes('Domain='));
  }
  req.headers.cookie = `__Host-webmc_session=${token}`;
  req.headers.origin = config.publicOrigin;
  req.headers['x-csrf-token'] = issued.csrfToken;
  assert.doesNotThrow(() => browser.protect(req));
  req.headers['x-csrf-token'] = issued.csrfToken.toUpperCase();
  assert.throws(() => browser.protect(req), /页面验证/);
});

test('first run opens the Vue admin panel and persists settings', async (t) => {
  const { request, setupToken } = await portal(t, true);
  assert.match((await request('/')).data, /setup-form/);
  assert.equal((await request('/assets/setup.js')).status, 200);
  assert.equal((await request('/api/admin/overview')).status, 503);
  const body = { setupToken, username: 'FirstAdmin', password: 'setup_password', siteName: '我的站点', registrationEnabled: false };
  const initialized = await request('/api/setup/complete', { method: 'POST', body });
  assert.equal(initialized.status, 201);
  assert.equal(initialized.data.account.isAdmin, true);
  assert.equal((await request('/api/setup/status')).data.required, false);
  const page = await request('/admin');
  assert.match(page.data, /lang="zh-CN"/);
  assert.match(page.data, /src="\/assets\/admin.js"/);
  const nonce = page.data.match(/nonce="([^"]+)"/)[1];
  assert.notEqual(nonce, '__STYLE_NONCE__');
  assert.ok(page.headers.get('content-security-policy').includes("'nonce-" + nonce + "'"));
  assert.notEqual((await request('/admin')).data, page.data);
  for (const url of ['/assets/admin.css', '/assets/admin.js']) assert.equal((await request(url)).status, 200);
  const overview = (await request('/api/admin/overview')).data;
  assert.equal(overview.totalAccounts, 1);
  assert.equal(overview.accounts[0].administrator, true);
  assert.equal(overview.settings.siteName, body.siteName);
  const settings = { siteName: '测试站点', registrationEnabled: true };
  assert.equal((await request('/api/admin/settings', { method: 'POST', body: settings })).status, 200);
  assert.deepEqual((await request('/api/admin/overview')).data.settings, settings);
  assert.equal((await request('/api/capabilities')).data.registrationEnabled, true);
});
