import { proxyList } from './security.js';

export function loadConfig(env = process.env) {
  const databaseUrl = env.DATABASE_URL || 'sqlite:./data/webmc.sqlite';
  if (!/^(sqlite:|postgres(?:ql)?:\/\/|mysql:\/\/|mariadb:\/\/)/.test(databaseUrl)) {
    throw new Error('DATABASE_URL must use sqlite:, mysql://, mariadb:// or postgres://');
  }
  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid PORT');
  const origins = (env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const exactOrigin = (origin, setting) => {
    const url = new URL(origin);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin) {
      throw new Error(`${setting} must contain exact HTTP(S) origins`);
    }
    return url;
  };
  for (const origin of origins) exactOrigin(origin, 'ALLOWED_ORIGINS');
  const publicOrigin = env.PUBLIC_ORIGIN || null;
  if (publicOrigin) {
    const url = exactOrigin(publicOrigin, 'PUBLIC_ORIGIN');
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('PUBLIC_ORIGIN requires HTTPS outside local development');
    }
  }
  const trustProxy = env.TRUST_PROXY_HEADERS === 'true';
  const trustedProxyIps = (env.TRUSTED_PROXY_IPS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  proxyList(trustedProxyIps);
  if (trustProxy && !trustedProxyIps.length) throw new Error('TRUST_PROXY_HEADERS requires TRUSTED_PROXY_IPS');
  const ice = JSON.parse(env.ICE_SERVERS_JSON ?? '[{"urls":["stun:stun.cloudflare.com:3478"]}]');
  if (!Array.isArray(ice)) throw new Error('ICE_SERVERS_JSON must be an array');
  const dav = [env.WEBDAV_URL ?? '', env.WEBDAV_USERNAME ?? '', env.WEBDAV_PASSWORD ?? ''];
  let webdav = null;
  if (dav.some(Boolean)) {
    if (!dav.every(Boolean)) throw new Error('All WebDAV settings must be provided together');
    const url = new URL(dav[0]);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && env.WEBDAV_ALLOW_HTTP === 'true')) {
      throw new Error('WebDAV requires HTTPS');
    }
    if (url.username || url.password || url.search || url.hash) {
      throw new Error('WebDAV URL must not contain credentials, query or fragment');
    }
    if (!url.pathname.endsWith('/')) url.pathname += '/';
    webdav = { base: url.href, username: dav[1], password: dav[2] };
  }
  return {
    databaseUrl, port, origins, publicOrigin, trustedProxyIps,
    ice: { iceServers: ice, relayOnly: false }, webdav, trustProxy,
  };
}
