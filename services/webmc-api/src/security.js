import { BlockList, isIP } from 'node:net';
import { HttpError } from './errors.js';

const normalizeIp = (ip) => typeof ip === 'string' && ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;

export function proxyList(entries = []) {
  const list = new BlockList();
  for (const entry of entries) {
    const parts = entry.split('/');
    const address = normalizeIp(parts[0]);
    const family = isIP(address);
    if (!family || parts.length > 2) throw new Error('TRUSTED_PROXY_IPS must contain IP addresses or CIDR networks');
    const type = family === 4 ? 'ipv4' : 'ipv6';
    if (parts.length === 1) list.addAddress(address, type);
    else {
      const prefix = Number(parts[1]);
      if (!/^\d+$/.test(parts[1]) || !Number.isInteger(prefix) || prefix < 0 || prefix > (family === 4 ? 32 : 128)) {
        throw new Error('Invalid TRUSTED_PROXY_IPS network prefix');
      }
      list.addSubnet(address, prefix, type);
    }
  }
  return list;
}

export function createClientIp(config) {
  const list = proxyList(config.trustedProxyIps);
  return (req) => {
    const peer = normalizeIp(req.socket.remoteAddress);
    const family = isIP(peer);
    const header = req.headers['x-real-ip'];
    if (config.trustProxy && family && list.check(peer, family === 4 ? 'ipv4' : 'ipv6')
      && typeof header === 'string' && isIP(header)) return normalizeIp(header);
    return peer;
  };
}

export function requestOrigin(req, config) {
  if (config.publicOrigin) return config.publicOrigin;
  const host = req.headers.host;
  if (typeof host !== 'string' || !host || /[\s\\/@?#]/.test(host)) throw new HttpError(400, '无效的服务器地址');
  let url;
  try { url = new URL(`${req.socket.encrypted ? 'https' : 'http'}://${host}`); }
  catch { throw new HttpError(400, '无效的服务器地址'); }
  if (url.host !== host.toLowerCase()) throw new HttpError(400, '无效的服务器地址');
  return url.origin;
}

export function sameOrigin(req, config) {
  const origin = requestOrigin(req, config);
  if ((req.headers.origin && req.headers.origin !== origin)
    || ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) {
    throw new HttpError(403, '请从本站页面执行此操作');
  }
  return origin;
}

export function securityHeaders(req, res, config) {
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (req.socket.encrypted || config.publicOrigin?.startsWith('https:')) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  }
}
