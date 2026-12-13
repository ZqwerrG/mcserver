import { createHash, randomBytes, randomUUID } from 'node:crypto';
import argon2 from 'argon2';
import { isUnique } from './database.js';
import { bad, HttpError, text, unauthorized, validName } from './errors.js';
import { Capacity } from './limits.js';
import { profileSettings } from './store.js';

const passwordOptions = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1, hashLength: 32 };
const hashToken = (token) => createHash('sha256').update(token).digest();
const busy = () => new HttpError(429, '登录服务繁忙，请稍后重试');
export const validUsername = (name) => /^[A-Za-z0-9_]{3,32}$/.test(name);
export const hashPassword = (password) => argon2.hash(password, passwordOptions);

export function token(headers, body = {}) {
  const authorization = headers.authorization;
  const value = typeof authorization === 'string' && authorization.startsWith('Bearer ')
    ? authorization.slice(7) : text(body, '_t');
  if (!/^[\da-f]{64}$/i.test(value)) throw unauthorized();
  return value;
}

export function account(user) {
  return {
    ...profileSettings(user.settings, false),
    id: user.id,
    username: user.username,
    name: userName(user),
    roomKey: user.room_key,
    super: false,
    isAdmin: user.is_admin === true || Number(user.is_admin) === 1,
    unlocks: { follow: true, triple: true },
    owned: [],
  };
}

export function userName(user) {
  return validName(user.settings?.name, 32) ? user.settings.name : user.username;
}

function password(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value) < 8 || Buffer.byteLength(value) > 128) {
    throw bad('密码须为 8～128 字节');
  }
  return value;
}

function credentials(body) {
  const username = text(body, 'username').trim();
  if (!validUsername(username)) throw bad('用户名须为 3～32 位字母、数字或下划线');
  return { username, password: password(body?.password) };
}

async function verify(hash, value) {
  try { return await argon2.verify(hash, value); } catch { return false; }
}

export class Auth {
  constructor(store, limits, dummyHash) {
    this.store = store;
    this.limits = limits;
    this.dummyHash = dummyHash;
    this.hashSlots = new Capacity(2);
  }

  static async create(store, limits) {
    return new Auth(store, limits, await hashPassword('unused-dummy-password'));
  }

  async authenticate(headers, body = {}) {
    return this.authenticateToken(token(headers, body));
  }

  async authenticateToken(value) {
    if (typeof value !== 'string' || !/^[\da-f]{64}$/i.test(value)) throw new HttpError(401, '登录已失效，请重新登录');
    const user = await this.store.authenticate(hashToken(value));
    if (!user) throw new HttpError(401, '登录已失效，请重新登录');
    return user;
  }

  async issueSession(user, verifiedPasswordHash = user.password_hash) {
    const value = randomBytes(32).toString('hex');
    await this.store.issueSession(user.id, randomUUID(), hashToken(value), verifiedPasswordHash);
    return { token: value, account: account(user), expiresIn: 2592000 };
  }

  async register(body, ip) {
    const { username, password } = credentials(body);
    this.limits.check(`register:${ip}`, 3, 900_000);
    const hash = await this.hashSlots.run(() => hashPassword(password), busy());
    const user = { id: randomUUID(), username, room_key: randomUUID().replaceAll('-', ''), settings: {} };
    try {
      await this.store.insertAccount(user, hash);
    } catch (error) {
      if (isUnique(error)) throw new HttpError(409, '此用户名已被注册');
      throw error;
    }
    return this.issueSession(user, hash);
  }

  async setup(body, ip) {
    const setupToken = text(body, 'setupToken');
    if (!/^[\da-f]{64}$/i.test(setupToken)) throw new HttpError(403, '一次性初始化凭证无效或已过期');
    this.limits.check('setup:' + ip, 5, 900_000);
    const tokenHash = createHash('sha256').update(setupToken).digest('hex');
    if (!await this.store.setupTokenValid(tokenHash)) throw new HttpError(403, '一次性初始化凭证无效或已过期');
    const { username, password } = credentials(body);
    const siteName = text(body, 'siteName').trim();
    if (!validName(siteName, 80)) throw bad('站点名称须为 1～80 个可显示字符');
    if (typeof body.registrationEnabled !== 'boolean') throw bad('请设置是否开放用户注册');
    const hash = await this.hashSlots.run(() => hashPassword(password), busy());
    const record = { id: randomUUID(), username, room_key: randomUUID().replaceAll('-', '') };
    try {
      const user = await this.store.completeInitialSetup({ tokenHash, account: record, passwordHash: hash,
        siteName, registrationEnabled: body.registrationEnabled });
      return this.issueSession(user, hash);
    } catch (error) {
      if (isUnique(error)) throw new HttpError(409, '此用户名已被注册');
      throw error;
    }
  }

  async login(body, ip) {
    const { username, password } = credentials(body);
    const normalized = username.toLowerCase();
    this.limits.check(`login:${ip}`, 30, 300_000);
    this.limits.check(`user:${normalized}`, 10, 300_000);
    const user = await this.store.accountByName(normalized);
    const valid = await this.hashSlots.run(() => verify(user?.password_hash ?? this.dummyHash, password), busy());
    if (!valid || !user?.is_active) throw new HttpError(401, '用户名或密码错误');
    return this.issueSession(user, user.password_hash);
  }

  async update(headers, body) {
    const user = await this.authenticate(headers, body);
    const changes = profileSettings(body);
    user.settings = await this.store.updateSettings(user.id, changes, user.session);
    return { account: account(user) };
  }

  async sessions(headers, body = {}) {
    const user = await this.authenticate(headers, body);
    const sessions = await this.store.listSessions(user.id);
    return { sessions: sessions.map((session) => ({ ...session, current: session.id === user.session })) };
  }

  async revokeSession(headers, body, id) {
    const user = await this.authenticate(headers, body);
    if (typeof id !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) {
      throw bad('会话 ID 无效');
    }
    await this.store.revokeSession(user.id, id, user.session);
    return { ok: true, current: id === user.session };
  }

  async revokeOthers(headers, body) {
    const user = await this.authenticate(headers, body);
    await this.store.revokeOthers(user.id, user.session);
    return { ok: true };
  }

  async changePassword(headers, body, ip) {
    const user = await this.authenticate(headers, body);
    const currentPassword = password(body?.currentPassword);
    const newPassword = password(body?.newPassword);
    this.limits.check(`password:${ip}`, 10, 900_000);
    this.limits.check(`password-account:${user.id}`, 5, 900_000);
    const previousHash = await this.store.passwordHash(user.id, user.session);
    const nextHash = await this.hashSlots.run(async () => {
      if (!await verify(previousHash, currentPassword)) throw new HttpError(401, '当前密码错误');
      return hashPassword(newPassword);
    }, busy());
    await this.store.changePassword(user.id, user.session, previousHash, nextHash);
    return { ok: true };
  }

  async logout(headers, body) {
    const user = await this.authenticate(headers, body);
    await this.store.logout(user.session, user.id);
    return { ok: true };
  }

  async cleanup() { await this.store.cleanup(); }
}
