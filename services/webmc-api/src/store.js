import { timingSafeEqual } from 'node:crypto';
import { bad, HttpError, validName } from './errors.js';

const profileKeys = ['name', 'skin', 'cape', 'cosmetics', 'settings'];
const forbiddenKeys = new Set(['__proto__', 'prototype', 'constructor', 'super', 'unlocks', 'owned',
  'role', 'roles', 'permissions', 'admin', 'isadmin', 'isactive', 'token', 'tokenhash', 'password',
  'passwordhash', 'session', 'sessions', '_t']);
const expired = () => new HttpError(401, '登录已失效，请重新登录');
const invalidSettings = () => bad('资料字段类型、长度或内容无效');
const plain = (value) => value !== null && typeof value === 'object'
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

function settingValue(value, state, depth = 0) {
  if (++state.nodes > 512 || depth > 6) throw invalidSettings();
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && Buffer.byteLength(value) <= 8192) return value;
  if (Array.isArray(value)) {
    if (value.length > 128) throw invalidSettings();
    return Array.from(value, (entry) => settingValue(entry, state, depth + 1));
  }
  if (plain(value)) {
    const keys = Object.keys(value);
    if (keys.length > 64) throw invalidSettings();
    const result = {};
    for (const key of keys) {
      if (!key || Buffer.byteLength(key) > 64 || /[\p{Cc}]/u.test(key)
        || forbiddenKeys.has(key.toLowerCase().replaceAll('_', '')) || forbiddenKeys.has(key.toLowerCase())) {
        throw invalidSettings();
      }
      result[key] = settingValue(value[key], state, depth + 1);
    }
    return result;
  }
  throw invalidSettings();
}

// Keep game fields extensible within bounded JSON, but never persist authority or secrets.
export function profileSettings(value, strict = true) {
  if (!plain(value)) {
    if (strict) throw invalidSettings();
    return {};
  }
  const result = {};
  for (const key of profileKeys) {
    if (!Object.hasOwn(value, key)) continue;
    try {
      const entry = value[key];
      let normalized;
      if (key === 'name') {
        if (typeof entry !== 'string' || !validName(entry.trim(), 32)) throw bad('名称须为 1～32 个可显示字符');
        normalized = entry.trim();
      } else {
        if (key === 'settings' && !plain(entry)) throw invalidSettings();
        if (key === 'cosmetics' && entry !== null && !plain(entry) && !Array.isArray(entry)) throw invalidSettings();
        if ((key === 'skin' || key === 'cape') && entry !== null && typeof entry !== 'string'
          && !(typeof entry === 'number' && Number.isSafeInteger(entry) && entry >= 0) && !plain(entry)) {
          throw invalidSettings();
        }
        normalized = settingValue(entry, { nodes: 0 });
        if (Buffer.byteLength(JSON.stringify(normalized)) > (key === 'cosmetics' ? 4096 : 8192)) throw invalidSettings();
      }
      if (Buffer.byteLength(JSON.stringify({ ...result, [key]: normalized })) > 16384) throw invalidSettings();
      result[key] = normalized;
    } catch (error) {
      if (strict || !(error instanceof HttpError)) throw error;
    }
  }
  return result;
}

function user(row) {
  if (!row) return null;
  return { ...row, settings: typeof row.settings === 'string' ? JSON.parse(row.settings) : row.settings };
}

function seconds(value) {
  const date = value instanceof Date ? value : new Date(/[zZ]$|[+-]\d\d:\d\d$/.test(value)
    ? value : value.replace(' ', 'T') + 'Z');
  return Math.floor(date.getTime() / 1000);
}

export class Store {
  constructor(database) { this.db = database; }
  date(ms) { return this.db.date(ms); }
  lock() { return this.db.dialect === 'sqlite' ? '' : ' FOR UPDATE'; }
  async ready() { await this.db.query('SELECT 1'); }

  async serverConfig(client = this.db, lock = false) {
    const row = (await client.query('SELECT setup_complete,setup_token_hash,site_name,registration_enabled FROM server_config WHERE id=1' + (lock ? this.lock() : ''))).rows[0];
    if (!row) throw new Error('Server configuration row is missing');
    return {
      setupComplete: row.setup_complete === true || Number(row.setup_complete) === 1,
      setupTokenHash: row.setup_token_hash,
      siteName: row.site_name,
      registrationEnabled: row.registration_enabled === true || Number(row.registration_enabled) === 1,
    };
  }

  #matchesSetupToken(stored, suppliedHash) {
    if (typeof stored !== 'string' || !/^[\da-f]{64}$/i.test(stored)) return false;
    return timingSafeEqual(Buffer.from(stored, 'hex'), Buffer.from(suppliedHash, 'hex'));
  }

  async prepareSetupToken(tokenHash) {
    return this.db.transaction(async (client) => {
      const row = (await client.query('SELECT setup_complete FROM server_config WHERE id=1' + this.lock())).rows[0];
      if (!row) throw new Error('Server configuration row is missing');
      if (row.setup_complete === true || Number(row.setup_complete) === 1) return false;
      await client.query('UPDATE server_config SET setup_token_hash=$1,updated_at=$2 WHERE id=1', [tokenHash, this.date()]);
      return true;
    });
  }

  async setupTokenValid(tokenHash) {
    const config = await this.serverConfig();
    return !config.setupComplete && this.#matchesSetupToken(config.setupTokenHash, tokenHash);
  }

  async completeInitialSetup({ tokenHash, account: record, passwordHash, siteName, registrationEnabled }) {
    return this.db.transaction(async (client) => {
      const config = await this.serverConfig(client, true);
      if (config.setupComplete) throw new HttpError(409, '服务器已完成初始化');
      if (!this.#matchesSetupToken(config.setupTokenHash, tokenHash)) throw new HttpError(403, '一次性初始化凭证无效或已过期');
      await client.query('INSERT INTO accounts(id,username,username_normalized,password_hash,room_key,settings,is_admin) ' +
        "VALUES($1,$2,$3,$4,$5,'{}',TRUE)",
      [record.id, record.username, record.username.toLowerCase(), passwordHash, record.room_key]);
      await client.query('UPDATE server_config SET setup_complete=TRUE,setup_token_hash=NULL,site_name=$1,' +
        'registration_enabled=$2,updated_at=$3 WHERE id=1', [siteName, registrationEnabled, this.date()]);
      return { ...record, password_hash: passwordHash, is_admin: true, settings: {} };
    });
  }

  async registrationEnabled() {
    return (await this.serverConfig()).registrationEnabled;
  }

  async adminOverview() {
    const config = await this.serverConfig();
    const [{ rows: accounts }, { rows: totals }] = await Promise.all([
      this.db.query('SELECT id,username,is_active,is_admin,created_at FROM accounts ORDER BY created_at DESC,id DESC LIMIT 500'),
      this.db.query('SELECT COUNT(*) AS total FROM accounts'),
    ]);
    return {
      settings: { siteName: config.siteName, registrationEnabled: config.registrationEnabled },
      totalAccounts: Number(totals[0].total),
      accounts: accounts.map((row) => ({
        id: row.id, username: row.username,
        active: row.is_active === true || Number(row.is_active) === 1,
        administrator: row.is_admin === true || Number(row.is_admin) === 1,
        createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at.replace(' ', 'T') + 'Z',
      })),
      truncated: Number(totals[0].total) > accounts.length,
    };
  }

  async updateServerConfig({ siteName, registrationEnabled }) {
    if (!validName(siteName, 80) || typeof registrationEnabled !== 'boolean') throw bad('站点配置无效');
    await this.db.query('UPDATE server_config SET site_name=$1,registration_enabled=$2,updated_at=$3 WHERE id=1',
      [siteName.trim(), registrationEnabled, this.date()]);
    return { siteName: siteName.trim(), registrationEnabled };
  }

  async setAccountActive(actorId, targetId, active) {
    return this.db.transaction(async (client) => {
      await client.query('SELECT id FROM server_config WHERE id=1' + this.lock());
      const actor = (await client.query('SELECT is_admin,is_active FROM accounts WHERE id=$1' + this.lock(), [actorId])).rows[0];
      if (!actor || !(actor.is_admin === true || Number(actor.is_admin) === 1)
        || !(actor.is_active === true || Number(actor.is_active) === 1)) throw new HttpError(403, '需要有效的管理员账户');
      const target = (await client.query('SELECT id,is_admin,is_active FROM accounts WHERE id=$1' + this.lock(), [targetId])).rows[0];
      if (!target) throw new HttpError(404, '账户不存在');
      if (!active && targetId === actorId) throw new HttpError(409, '不能停用当前管理员账户');
      if (!active && (target.is_admin === true || Number(target.is_admin) === 1)
        && (target.is_active === true || Number(target.is_active) === 1)) {
        const { rows } = await client.query('SELECT COUNT(*) AS total FROM accounts WHERE is_admin=TRUE AND is_active=TRUE');
        if (Number(rows[0].total) <= 1) throw new HttpError(409, '至少需要保留一名有效管理员');
      }
      await client.query('UPDATE accounts SET is_active=$1,updated_at=$2 WHERE id=$3', [active, this.date(), targetId]);
      if (!active) await client.query('DELETE FROM account_sessions WHERE account_id=$1', [targetId]);
      return { id: targetId, active };
    });
  }

  async #lockAccount(client, accountId, sessionId) {
    const current = user((await client.query('SELECT id,password_hash,is_active,settings FROM accounts WHERE id=$1' + this.lock(),
      [accountId])).rows[0]);
    if (!current?.is_active) throw expired();
    if (sessionId !== undefined) {
      const { rows } = await client.query(`SELECT id FROM account_sessions WHERE account_id=$1 AND id=$2
        AND revoked_at IS NULL AND expires_at>$3`, [accountId, sessionId, this.date()]);
      if (!rows.length) throw expired();
    }
    return current;
  }

  async accountByName(name) {
    return user((await this.db.query('SELECT * FROM accounts WHERE username_normalized=$1', [name])).rows[0]);
  }

  async insertAccount(record, hash) {
    await this.db.query(`INSERT INTO accounts(id,username,username_normalized,password_hash,room_key,settings)
      VALUES($1,$2,$3,$4,$5,$6)`,
    [record.id, record.username, record.username.toLowerCase(), hash, record.room_key, '{}']);
  }

  async authenticate(hash) {
    return user((await this.db.query(`SELECT a.id,a.username,a.settings,a.room_key,a.is_admin,s.id AS session
      FROM account_sessions s JOIN accounts a ON a.id=s.account_id
      WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>$2 AND a.is_active=TRUE`,
    [hash, this.date()])).rows[0]);
  }

  async issueSession(accountId, id, hash, verifiedPasswordHash) {
    await this.db.transaction(async (client) => {
      // A login verified before a password change must not mint a session afterwards.
      const current = await this.#lockAccount(client, accountId);
      if (verifiedPasswordHash !== undefined && current.password_hash !== verifiedPasswordHash) throw expired();
      await client.query(`DELETE FROM account_sessions WHERE account_id=$1
        AND (expires_at<=$2 OR revoked_at IS NOT NULL)`, [accountId, this.date()]);
      const { rows } = await client.query(`SELECT id FROM account_sessions
        WHERE account_id=$1 ORDER BY created_at DESC,id DESC`, [accountId]);
      for (const row of rows.slice(7)) {
        await client.query('DELETE FROM account_sessions WHERE account_id=$1 AND id=$2', [accountId, row.id]);
      }
      await client.query(`INSERT INTO account_sessions(id,account_id,token_hash,expires_at)
        VALUES($1,$2,$3,$4)`, [id, accountId, hash, this.date(Date.now() + 30 * 86400_000)]);
    });
  }

  async updateSettings(accountId, changes, sessionId) {
    const validated = profileSettings(changes);
    return this.db.transaction(async (client) => {
      const current = await this.#lockAccount(client, accountId, sessionId);
      const settings = profileSettings({ ...profileSettings(current.settings, false), ...validated });
      await client.query('UPDATE accounts SET settings=$1,updated_at=$2 WHERE id=$3',
        [JSON.stringify(settings), this.date(), accountId]);
      return settings;
    });
  }

  async listSessions(accountId) {
    const { rows } = await this.db.query(`SELECT id,created_at,expires_at FROM account_sessions
      WHERE account_id=$1 AND revoked_at IS NULL AND expires_at>$2 ORDER BY created_at DESC,id DESC`,
    [accountId, this.date()]);
    return rows.map((row) => ({ id: row.id, createdAt: seconds(row.created_at), expiresAt: seconds(row.expires_at) }));
  }

  async revokeSession(accountId, id, currentSessionId) {
    await this.db.transaction(async (client) => {
      await this.#lockAccount(client, accountId, currentSessionId);
      const { rowCount } = await client.query('DELETE FROM account_sessions WHERE account_id=$1 AND id=$2', [accountId, id]);
      if (!rowCount) throw new HttpError(404, '会话不存在');
    });
  }

  async revokeOthers(accountId, sessionId) {
    await this.db.transaction(async (client) => {
      await this.#lockAccount(client, accountId, sessionId);
      await client.query('DELETE FROM account_sessions WHERE account_id=$1 AND id<>$2', [accountId, sessionId]);
    });
  }

  async passwordHash(accountId, sessionId) {
    const { rows } = await this.db.query(`SELECT a.password_hash FROM accounts a JOIN account_sessions s ON a.id=s.account_id
      WHERE a.id=$1 AND s.id=$2 AND a.is_active=TRUE AND s.revoked_at IS NULL AND s.expires_at>$3`,
    [accountId, sessionId, this.date()]);
    if (!rows.length) throw expired();
    return rows[0].password_hash;
  }

  async changePassword(accountId, sessionId, previousHash, nextHash) {
    await this.db.transaction(async (client) => {
      const current = await this.#lockAccount(client, accountId, sessionId);
      if (current.password_hash !== previousHash) throw expired();
      await client.query('UPDATE accounts SET password_hash=$1,updated_at=$2 WHERE id=$3', [nextHash, this.date(), accountId]);
      await client.query('DELETE FROM account_sessions WHERE account_id=$1', [accountId]);
    });
  }

  async logout(id, accountId) {
    if (accountId === undefined) await this.db.query('DELETE FROM account_sessions WHERE id=$1', [id]);
    else await this.db.query('DELETE FROM account_sessions WHERE account_id=$1 AND id=$2', [accountId, id]);
  }

  async saveRoom(room, code) {
    await this.db.transaction(async (client) => {
      await client.query('DELETE FROM game_rooms WHERE room_code=$1', [code]);
      await client.query(`INSERT INTO game_rooms(id,room_code,owner_account_id,expires_at) VALUES($1,$2,$3,$4)`,
        [room.id, code, room.owner, this.date(Date.now() + 86400_000)]);
    });
  }

  async closeRoom(id) { await this.db.query('UPDATE game_rooms SET closed_at=$1 WHERE id=$2', [this.date(), id]); }

  async listSaves(accountId) {
    const { rows } = await this.db.query(`SELECT id,display_name,size_bytes,sha256,created_at FROM world_saves
      WHERE account_id=$1 AND state='ready' AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 64`, [accountId]);
    return rows.map((row) => ({
      id: row.id, name: row.display_name, bytes: Number(row.size_bytes), sha256: row.sha256,
      createdAt: Math.floor((row.created_at instanceof Date ? row.created_at :
        new Date(row.created_at.replace(' ', 'T') + 'Z')).getTime() / 1000),
    }));
  }

  async reserveSave(accountId, save, quota, maxCount) {
    await this.db.transaction(async (client) => {
      await client.query('SELECT id FROM accounts WHERE id=$1' + this.lock(), [accountId]);
      const { rows } = await client.query(`SELECT COUNT(*) AS total,COALESCE(SUM(size_bytes),0) AS used
        FROM world_saves WHERE account_id=$1`, [accountId]);
      if (Number(rows[0].total) >= maxCount || Number(rows[0].used) + save.length > quota) {
        throw new HttpError(409, '云存档数量或容量已达上限');
      }
      await client.query(`INSERT INTO world_saves(id,account_id,display_name,webdav_path,size_bytes,sha256,state)
        VALUES($1,$2,$3,$4,$5,$6,'pending')`, [save.id, accountId, save.name, save.path, save.length, '0'.repeat(64)]);
    });
  }

  async readySave(id, checksum) {
    await this.db.query("UPDATE world_saves SET state='ready',sha256=$1 WHERE id=$2", [checksum, id]);
  }

  async ownedSave(accountId, id) {
    const { rows } = await this.db.query(`SELECT webdav_path,size_bytes,sha256 FROM world_saves
      WHERE id=$1 AND account_id=$2 AND state='ready' AND deleted_at IS NULL`, [id, accountId]);
    if (!rows[0]) throw new HttpError(404, '存档不存在');
    return { path: rows[0].webdav_path, length: Number(rows[0].size_bytes), sha256: rows[0].sha256 };
  }

  async markDeleting(id) {
    await this.db.query("UPDATE world_saves SET state='deleting',deleted_at=$1 WHERE id=$2", [this.date(), id]);
  }
  async deleteSave(id) { await this.db.query('DELETE FROM world_saves WHERE id=$1', [id]); }

  async staleSaves() {
    return (await this.db.query(`SELECT id,webdav_path FROM world_saves
      WHERE state='deleting' OR (state='pending' AND created_at<$1) ORDER BY created_at LIMIT 8`,
    [this.date(Date.now() - 900_000)])).rows;
  }

  async cleanup() {
    await this.db.query('DELETE FROM account_sessions WHERE expires_at<$1 OR revoked_at IS NOT NULL', [this.date()]);
    await this.db.query('DELETE FROM game_rooms WHERE expires_at<$1 OR closed_at IS NOT NULL', [this.date()]);
  }
}
