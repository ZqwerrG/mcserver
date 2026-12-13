import { checkStream } from './save-stream.ts';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { bad, HttpError, unavailable, validName } from './errors.js';
import { Capacity } from './limits.js';

export const MAX_UPLOAD = 128 * 1024 * 1024;
export const ACCOUNT_QUOTA = 512 * 1024 * 1024;

export class Saves {
  constructor({ store, auth, limits, config }) {
    Object.assign(this, { store, auth, limits, config });
    this.slots = new Capacity(2);
    this.active = new Set();
  }

  configured() {
    if (!this.config.webdav) throw unavailable('尚未配置 WebDAV，云存档暂不可用');
    return this.config.webdav;
  }

  async request(method, path, options = {}) {
    const dav = this.configured();
    if (!/^[\da-f]{32}_[\da-f]{32}\.omcw$/i.test(path)) throw unavailable('存档路径无效');
    let base, target;
    try {
      base = new URL(dav.base);
      if (!['https:', 'http:'].includes(base.protocol) || !base.hostname || base.username || base.password
        || base.search || base.hash || !base.pathname.endsWith('/')) throw new Error('Invalid WebDAV base');
      target = new URL(path, base);
      if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname)
        || target.pathname !== base.pathname + path || target.search || target.hash) {
        throw new Error('WebDAV target escaped its base');
      }
    } catch {
      throw unavailable('存档路径无效');
    }
    const response = await fetch(target, {
      ...options,
      method,
      redirect: 'manual',
      signal: AbortSignal.timeout(300_000),
      headers: { ...options.headers,
        Authorization: 'Basic ' + Buffer.from(dav.username + ':' + dav.password).toString('base64') },
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      throw unavailable('WebDAV 重定向已拒绝');
    }
    return response;
  }

  async erase(path) {
    let response;
    try { response = await this.request('DELETE', path); } catch { throw unavailable('WebDAV 暂时不可用'); }
    await response.body?.cancel();
    if (!response.ok && response.status !== 404) throw unavailable('WebDAV 删除失败，请稍后重试');
  }

  async list(headers, body = {}) {
    const user = await this.auth.authenticate(headers, body);
    this.configured();
    return { saves: await this.store.listSaves(user.id), quotaBytes: ACCOUNT_QUOTA, maxUploadBytes: MAX_UPLOAD };
  }

  async upload(req, url) {
    const user = await this.auth.authenticate(req.headers);
    this.configured();
    const rawLength = req.headers['content-length'];
    if (!/^\d+$/.test(rawLength ?? '')) throw new HttpError(411, '上传须提供 Content-Length');
    const length = Number(rawLength);
    if (!length) throw bad('存档为空');
    if (length > MAX_UPLOAD) throw new HttpError(413, '单个存档不得超过 128 MiB');
    const name = (url.searchParams.get('name') ?? 'World').trim();
    if (!validName(name, 64)) throw bad('存档名须为 1～64 个可显示字符');
    this.limits.check(`upload:${user.id}`, 30, 3600_000);
    const release = this.slots.acquire(new HttpError(429, '存档服务繁忙，请稍后重试'));
    if (this.active.has(user.id)) { release(); throw new HttpError(409, '此账号已有存档正在上传'); }
    this.active.add(user.id);
    const id = randomUUID();
    const path = `${user.id.replaceAll('-', '')}_${id.replaceAll('-', '')}.omcw`;
    let reserved = false, transfer;
    try {
      await this.store.reserveSave(user.id, { id, path, name, length }, ACCOUNT_QUOTA, 64);
      reserved = true;
      transfer = checkStream(req, length);
      const response = await this.request('PUT', path, {
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(length) },
        body: transfer.body, duplex: 'half',
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error('WebDAV upload failed');
      const checksum = await transfer.done;
      await this.store.readySave(id, checksum);
      return { id, name, bytes: length, sha256: checksum };
    } catch (error) {
      transfer?.abort();
      req.resume();
      await transfer?.done.catch(() => {});
      if (reserved) {
        try { await this.erase(path); await this.store.deleteSave(id); } catch { /* Janitor retries incomplete cleanup. */ }
      }
      if (error instanceof HttpError) throw error;
      throw unavailable('存档未完整写入 WebDAV，请重试');
    } finally {
      this.active.delete(user.id);
      release();
    }
  }

  async download(req, res, id) {
    const user = await this.auth.authenticate(req.headers);
    this.configured();
    const { path, length, sha256 } = await this.store.ownedSave(user.id, id);
    if (!Number.isSafeInteger(length) || length < 1 || length > MAX_UPLOAD
      || typeof sha256 !== 'string' || !/^[\da-f]{64}$/i.test(sha256)) {
      throw unavailable('WebDAV 存档元数据无效');
    }
    const release = this.slots.acquire(new HttpError(429, '存档服务繁忙，请稍后重试'));
    try {
      const response = await this.request('GET', path);
      const remoteLength = response.headers.get('content-length');
      if (!response.ok || !response.body || (remoteLength !== null
        && (!/^\d+$/.test(remoteLength) || Number(remoteLength) !== length))) {
        await response.body?.cancel();
        throw unavailable('WebDAV 存档大小与元数据不符或无法读取');
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream', 'Content-Length': String(length),
        'Cache-Control': 'private, no-store', 'Content-Disposition': `attachment; filename="${id}.omcw"`,
      });
      const source = Readable.fromWeb(response.body);
      const transfer = checkStream(source, length, sha256);
      try {
        await pipeline(transfer.body, res);
      } finally {
        source.destroy();
        transfer.abort();
        await transfer.done.catch(() => {});
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw unavailable('无法从 WebDAV 读取存档');
    } finally { release(); }
  }

  async remove(headers, id) {
    const user = await this.auth.authenticate(headers);
    this.configured();
    const { path } = await this.store.ownedSave(user.id, id);
    await this.store.markDeleting(id);
    await this.erase(path);
    await this.store.deleteSave(id);
    return { ok: true };
  }

  async cleanup() {
    if (!this.config.webdav) return;
    for (const row of await this.store.staleSaves()) {
      await this.erase(row.webdav_path);
      await this.store.deleteSave(row.id);
    }
  }
}
