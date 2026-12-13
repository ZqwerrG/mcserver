import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { account } from './auth.js';
import { HttpError } from './errors.js';
import { requestOrigin, sameOrigin } from './security.js';

const valid = (value) => typeof value === 'string' && /^[\da-f]{64}$/.test(value);
const writes = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export class BrowserSessions {
  constructor(auth, config) {
    this.auth = auth;
    this.config = config;
    this.secret = randomBytes(32);
  }

  names(req) {
    const origin = requestOrigin(req, this.config);
    const secure = origin.startsWith('https:');
    const hostname = new URL(origin).hostname;
    if (!secure && !['localhost', '127.0.0.1', '[::1]'].includes(hostname)) {
      throw new HttpError(400, '网页登录需要 HTTPS，请配置 PUBLIC_ORIGIN；本地调试请使用 localhost');
    }
    const prefix = secure ? '__Host-' : '';
    return { session: `${prefix}webmc_session`, csrf: `${prefix}webmc_csrf`, secure };
  }

  cookie(req, name) {
    const matches = (req.headers.cookie ?? '').split(';').map((part) => part.trim()).filter((part) => part.startsWith(name + '='));
    if (matches.length > 1) throw new HttpError(400, '登录 Cookie 无效，请清理后重试');
    const value = matches[0]?.slice(name.length + 1);
    return valid(value) ? value : null;
  }

  setCookie(req, res, name, value, maxAge) {
    const { secure } = this.names(req);
    const cookie = `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
    const existing = res.getHeader('Set-Cookie') ?? [];
    res.setHeader('Set-Cookie', [...(Array.isArray(existing) ? existing : [existing]), cookie]);
  }

  clear(req, res) {
    const names = this.names(req);
    this.setCookie(req, res, names.session, '', 0);
    this.setCookie(req, res, names.csrf, '', 0);
  }

  digest(kind, value) {
    return createHmac('sha256', this.secret).update(`${kind}:${value}`).digest('hex');
  }

  protect(req) {
    sameOrigin(req, this.config);
    const names = this.names(req);
    const session = this.cookie(req, names.session);
    const nonce = session ? null : this.cookie(req, names.csrf);
    const supplied = req.headers['x-csrf-token'];
    const expected = session ? this.digest('session', session) : nonce ? this.digest('anonymous', nonce) : null;
    if (!expected || !valid(supplied) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) {
      throw new HttpError(403, '页面验证已失效，请刷新后重试');
    }
  }

  async session(req, res) {
    sameOrigin(req, this.config);
    const names = this.names(req);
    const value = this.cookie(req, names.session);
    if (value) {
      try {
        const user = await this.auth.authenticateToken(value);
        return { account: account(user), csrfToken: this.digest('session', value) };
      } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 401) throw error;
        this.setCookie(req, res, names.session, '', 0);
      }
    }
    let nonce = this.cookie(req, names.csrf);
    if (!nonce) {
      nonce = randomBytes(32).toString('hex');
      this.setCookie(req, res, names.csrf, nonce, 86400);
    }
    return { account: null, csrfToken: this.digest('anonymous', nonce) };
  }

  issue(req, res, session) {
    const names = this.names(req);
    this.setCookie(req, res, names.session, session.token, session.expiresIn);
    this.setCookie(req, res, names.csrf, '', 0);
    return { account: session.account, csrfToken: this.digest('session', session.token) };
  }

  // Explicit client credentials take precedence over browser cookies.
  apply(req, body = {}) {
    if (req.headers.authorization !== undefined || Object.hasOwn(body, '_t')) return false;
    // Avoid imposing portal HTTPS configuration on anonymous or legacy API requests.
    const hasCookie = /(?:^|;\s*)(?:__Host-)?webmc_session=/.test(req.headers.cookie ?? '');
    if (!hasCookie) return false;
    sameOrigin(req, this.config);
    const value = this.cookie(req, this.names(req).session);
    if (!value) return false;
    if (writes.has(req.method)) this.protect(req);
    req.headers.authorization = `Bearer ${value}`;
    return true;
  }
}
