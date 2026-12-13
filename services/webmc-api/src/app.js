import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { Auth, account } from './auth.js';
import { BrowserSessions } from './browser.js';
import { HttpError, bad, object } from './errors.js';
import { Limits } from './limits.js';
import { Signaling } from './signal.js';
import { Saves } from './saves.js';
import { createClientIp, requestOrigin, sameOrigin, securityHeaders } from './security.js';
import { loadStatic } from './static.js';

export async function readJson(req) {
  if (Number(req.headers['content-length'] ?? 0) > 16384) throw new HttpError(413, '请求过大');
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 16384) throw new HttpError(413, '请求过大');
    chunks.push(chunk);
  }
  if (!length) return {};
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw bad('请求不是有效的 JSON'); }
  if (!object(value)) throw bad('请求必须是 JSON 对象');
  return value;
}

function json(res, status, value) {
  if (res.destroyed) return;
  const body = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

export async function createApp({ store, config, logger = console }) {
  const limits = new Limits();
  const auth = await Auth.create(store, limits);
  const browser = new BrowserSessions(auth, config);
  const serveStatic = await loadStatic();
  const clientIp = createClientIp(config);
  const setupToken = randomBytes(32).toString('hex');
  let setupPending = await store.prepareSetupToken(createHash('sha256').update(setupToken).digest('hex'));
  let serverConfig = await store.serverConfig();
  if (setupPending) logger.warn('First-run setup required. One-time setup token: ' + setupToken);
  const services = { store, auth, limits, config, clientIp };
  const signaling = new Signaling(services);
  const saves = new Saves(services);
  const server = createServer({ requestTimeout: 300_000, headersTimeout: 15_000,
    keepAliveTimeout: 5000, maxHeaderSize: 16384 }, (req, res) => {
    securityHeaders(req, res, config);
    const handle = async () => {
      if (!req.url?.startsWith('/') || req.url.startsWith('//') || /\\/.test(req.url)) throw bad('请求路径无效');
      const url = new URL(req.url, 'http://localhost');
      const origin = req.headers.origin;
      const permittedOrigin = origin && (origin === requestOrigin(req, config) || config.origins.includes(origin));
      if (permittedOrigin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Disposition');
      }
      if (req.method === 'OPTIONS') {
        if (origin && !permittedOrigin) throw new HttpError(403, '此网页来源未获授权');
        res.writeHead(204, {
          'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type, Content-Length, X-Save-Name, X-CSRF-Token',
          'Access-Control-Max-Age': '3600',
        });
        return res.end();
      }
      if (origin && !permittedOrigin && !['GET', 'HEAD'].includes(req.method)) {
        throw new HttpError(403, '此网页来源未获授权');
      }
      const requestRoute = req.method + ' ' + url.pathname;
      if (setupPending && !['GET /healthz', 'GET /readyz', 'GET /api/setup/status', 'POST /api/setup/complete'].includes(requestRoute)) {
        if (['GET', 'HEAD'].includes(req.method) && (url.pathname === '/' || url.pathname === '/setup')) {
          return serveStatic(req, res, url.pathname, true);
        }
        if (['GET', 'HEAD'].includes(req.method)
          && ['/assets/site.css', '/assets/brand-mark.svg', '/assets/setup.css', '/assets/setup.js'].includes(url.pathname)) {
          return serveStatic(req, res, url.pathname);
        }
        if (url.pathname.startsWith('/api/')) {
          return json(res, 503, { error: '服务器尚未完成初始化', setupRequired: true });
        }
        res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' });
        return res.end();
      }
      if (serveStatic(req, res, url.pathname)) return;
      const route = `${req.method} ${url.pathname}`;
      let value, status = 200;
      const authenticatedJson = async () => {
        const body = await readJson(req);
        browser.apply(req, body);
        return body;
      };
      const requireAdmin = async (body = {}) => {
        const user = await auth.authenticate(req.headers, body);
        if (!(user.is_admin === true || Number(user.is_admin) === 1)) throw new HttpError(403, '需要管理员权限');
        return user;
      };
      switch (route) {
        case 'GET /healthz': value = { status: 'ok', service: 'webmc' }; break;
        case 'GET /api/setup/status': value = { required: setupPending }; break;
        case 'POST /api/setup/complete': {
          browser.names(req);
          sameOrigin(req, config);
          if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
            throw new HttpError(415, '请使用 JSON 提交初始化配置');
          }
          const session = await auth.setup(await readJson(req), clientIp(req));
          serverConfig = await store.serverConfig();
          setupPending = false;
          value = browser.issue(req, res, session);
          status = 201;
          break;
        }
        case 'GET /readyz': await store.ready(); value = { status: 'ready' }; break;
        case 'GET /api/capabilities':
          value = { auth: 'password', webrtc: true, cloudSaves: !!config.webdav,
            maxUploadBytes: 128 * 1024 * 1024, dedicatedGameServer: false, portal: true,
            siteName: serverConfig.siteName, registrationEnabled: serverConfig.registrationEnabled }; break;
        case 'GET /api/admin/overview':
          browser.apply(req);
          await requireAdmin();
          value = await store.adminOverview();
          break;
        case 'POST /api/admin/settings': {
          const body = await authenticatedJson();
          await requireAdmin(body);
          value = { settings: await store.updateServerConfig(body) };
          serverConfig = await store.serverConfig();
          break;
        }
        case 'GET /api/gate': value = { follow: false, triple: false, videos: [], aiVideos: [], requireAccount: true }; break;
        case 'GET /api/browser/session': value = await browser.session(req, res); break;
        case 'POST /api/browser/register':
        case 'POST /api/browser/login': {
          browser.protect(req);
          if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
            throw new HttpError(415, '请使用 JSON 提交表单');
          }
          const body = await readJson(req);
          const registering = url.pathname.endsWith('/register');
          if (registering && !serverConfig.registrationEnabled) throw new HttpError(403, '此服务器暂未开放注册');
          const session = registering ? await auth.register(body, clientIp(req)) : await auth.login(body, clientIp(req));
          value = browser.issue(req, res, session);
          status = registering ? 201 : 200;
          break;
        }
        case 'POST /api/browser/logout': {
          browser.protect(req);
          const session = browser.cookie(req, browser.names(req).session);
          if (session) {
            try { await auth.logout({ authorization: `Bearer ${session}` }, {}); }
            catch (error) { if (!(error instanceof HttpError) || error.status !== 401) throw error; }
          }
          browser.clear(req, res);
          value = { ok: true };
          break;
        }
        case 'POST /api/account/register':
          if (!serverConfig.registrationEnabled) throw new HttpError(403, '此服务器暂未开放注册');
          value = await auth.register(await readJson(req), clientIp(req)); status = 201; break;
        case 'POST /api/account/login': value = await auth.login(await readJson(req), clientIp(req)); break;
        case 'GET /api/account/me':
        case 'POST /api/account/me': value = { account: account(await auth.authenticate(req.headers, await authenticatedJson())) }; break;
        case 'POST /api/account/update': value = await auth.update(req.headers, await authenticatedJson()); break;
        case 'POST /api/account/logout': {
          const body = await readJson(req);
          const cookieAuth = browser.apply(req, body);
          value = await auth.logout(req.headers, body);
          if (cookieAuth) browser.clear(req, res);
          break;
        }
        case 'GET /api/account/sessions':
          value = await auth.sessions(req.headers, await authenticatedJson()); break;
        case 'POST /api/account/sessions/revoke-others':
          value = await auth.revokeOthers(req.headers, await authenticatedJson()); break;
        case 'POST /api/account/password': {
          const body = await readJson(req);
          const cookieAuth = browser.apply(req, body);
          value = await auth.changePassword(req.headers, body, clientIp(req));
          if (cookieAuth) browser.clear(req, res);
          break;
        }
        case 'GET /api/p2p/has': value = { has: signaling.rooms.has((url.searchParams.get('code') ?? '').toUpperCase()) }; break;
        case 'GET /api/saves': browser.apply(req); value = await saves.list(req.headers); break;
        case 'POST /api/saves': value = await saves.list(req.headers, await authenticatedJson()); break;
        case 'PUT /api/saves': browser.apply(req); value = await saves.upload(req, url); status = 201; break;
        case 'GET /api/cloud':
        case 'POST /api/cloud':
        case 'POST /api/cloud/push': throw new HttpError(501, '此服务使用 /api/saves 存档接口，请更新客户端；WebDAV 未配置时云存档不可用');
        default: {
          const accountStatus = /^\/api\/admin\/accounts\/([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\/status$/i.exec(url.pathname);
          if (accountStatus) {
            if (req.method !== 'POST') throw new HttpError(405, '请求方法不支持');
            const body = await authenticatedJson();
            const admin = await requireAdmin(body);
            if (typeof body.active !== 'boolean') throw bad('账户状态无效');
            value = await store.setAccountActive(admin.id, accountStatus[1], body.active);
            break;
          }
          const session = /^\/api\/account\/sessions\/([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/i.exec(url.pathname);
          if (session) {
            if (req.method !== 'DELETE') throw new HttpError(405, '请求方法不支持');
            const body = await readJson(req);
            const cookieAuth = browser.apply(req, body);
            value = await auth.revokeSession(req.headers, body, session[1]);
            if (cookieAuth && value.current) browser.clear(req, res);
            break;
          }
          const match = /^\/api\/saves\/([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/i.exec(url.pathname);
          if (!match) throw new HttpError(404, '页面或接口不存在');
          browser.apply(req);
          if (req.method === 'GET') return saves.download(req, res, match[1]);
          if (req.method === 'DELETE') value = await saves.remove(req.headers, match[1]);
          else throw new HttpError(405, '请求方法不支持');
        }
      }
      json(res, status, value);
    };
    handle().catch((error) => {
      if (res.headersSent) { res.destroy(); return; }
      if (!(error instanceof HttpError)) logger.error('Request failed:', error.code ?? error.name);
      if (!req.readableEnded) { res.setHeader('Connection', 'close'); req.resume(); }
      json(res, error instanceof HttpError ? error.status : 503,
        { error: error instanceof HttpError ? error.message : '服务暂时不可用，请稍后重试' });
    });
  });
  server.on('upgrade', (req, socket, head) => {
    if (!setupPending) return signaling.upgrade(req, socket, head);
    socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
  });
  let cleaning = false;
  const janitor = setInterval(async () => {
    if (cleaning) return;
    cleaning = true;
    try { await auth.cleanup(); await saves.cleanup(); } catch (error) { logger.warn('Cleanup failed:', error.code ?? error.name); }
    finally { cleaning = false; }
  }, 600_000);
  janitor.unref();
  return {
    server, auth, signaling, saves,
    async close() {
      clearInterval(janitor);
      const socketsClosed = signaling.shutdown();
      const force = setTimeout(() => {
        for (const socket of signaling.wss.clients) socket.terminate();
        server.closeAllConnections();
      }, 5000);
      force.unref();
      try {
        await Promise.all([socketsClosed,
          new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))]);
      } finally { clearTimeout(force); }
    },
  };
}
