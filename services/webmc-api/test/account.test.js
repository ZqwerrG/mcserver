import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import argon2 from 'argon2';
import { Auth, account, hashPassword } from '../src/auth.js';
import { openDatabase, migrate } from '../src/database.js';
import { Limits } from '../src/limits.js';
import { Store } from '../src/store.js';

const oldPassword = 'original_password';
const newPassword = 'replacement_password';
const headers = (session) => ({ authorization: `Bearer ${session.token}` });
const status = (expected) => (error) => error.status === expected;
const digest = (value) => createHash('sha256').update(value).digest();
const dummyHash = hashPassword('dummy-account-password');

async function fixture(t) {
  const database = await openDatabase('sqlite::memory:');
  t.after(() => database.close());
  await migrate(database);
  const store = new Store(database);
  let now = 0;
  const limits = new Limits(() => now);
  const auth = new Auth(store, limits, await dummyHash);
  const owner = await auth.register({ username: 'Owner_123', password: oldPassword }, 'owner-ip');
  const login = (username = 'Owner_123', password = oldPassword) => auth.login({ username, password }, 'login-ip');
  return { database, store, auth, owner, login, advance: () => { now += 900_000; } };
}

async function pauseNext(target, key, t) {
  const original = target[key];
  let arrive;
  let release;
  const reached = new Promise((resolve) => { arrive = resolve; });
  const resumed = new Promise((resolve) => { release = resolve; });
  let first = true;
  target[key] = async function (...args) {
    if (first) {
      first = false;
      arrive();
      await resumed;
    }
    return original.apply(this, args);
  };
  t.after(() => { target[key] = original; release(); });
  return { reached, release };
}

test('session listing preserves Bearer and JSON auth, returns only scoped public metadata in seconds', async (t) => {
  const { auth, owner, database, login, store } = await fixture(t);
  const second = await login();
  const foreign = await auth.register({ username: 'Other_123', password: oldPassword }, 'other-ip');
  const secondId = (await auth.authenticate(headers(second))).session;
  const otherId = (await auth.authenticate(headers(foreign))).session;
  const ownerId = (await auth.authenticate(headers(owner))).session;
  await database.query('UPDATE account_sessions SET created_at=$1,expires_at=$2 WHERE id=$3',
    [store.date(Date.UTC(2026, 0, 1, 0, 0, 0, 987)), store.date(Date.UTC(2100, 0, 1, 0, 0, 0, 876)), ownerId]);
  const result = await auth.sessions({}, { _t: owner.token });
  assert.deepEqual(await auth.sessions(headers(owner)), result);
  assert.equal(result.sessions.length, 2);
  assert.equal(result.sessions.filter((session) => session.current).length, 1);
  assert(result.sessions.every((session) => session.id !== otherId));
  for (const session of result.sessions) {
    assert.deepEqual(Object.keys(session).sort(), ['createdAt', 'current', 'expiresAt', 'id']);
    assert(Number.isInteger(session.createdAt));
    assert(Number.isInteger(session.expiresAt));
    assert(session.expiresAt > session.createdAt);
    assert.equal(session.current, session.id === ownerId);
  }
  const current = result.sessions.find((session) => session.current);
  assert.equal(current.createdAt, Date.UTC(2026, 0, 1) / 1000);
  assert.equal(current.expiresAt, Date.UTC(2100, 0, 1) / 1000);
  assert(!JSON.stringify(result).includes(owner.token));
  assert(!JSON.stringify(result).includes('hash'));
  await database.query('UPDATE account_sessions SET expires_at=$1 WHERE id=$2', [store.date(0), secondId]);
  assert.equal((await auth.sessions(headers(owner))).sessions.length, 1);
  await database.query('UPDATE account_sessions SET expires_at=$1,revoked_at=$2 WHERE id=$3',
    [store.date(Date.now() + 86400_000), store.date(), secondId]);
  assert.equal((await auth.sessions(headers(owner))).sessions.length, 1);
  await assert.rejects(auth.sessions({}, { token: owner.token }), status(401));
  await assert.rejects(auth.authenticateToken({ toString: () => owner.token }), status(401));
});

test('session revocation is account scoped, supports self revocation and keeps legacy logout', async (t) => {
  const { auth, owner, login, store } = await fixture(t);
  const second = await login();
  const third = await login();
  const foreign = await auth.register({ username: 'Other_123', password: oldPassword }, 'other-ip');
  const secondId = (await auth.authenticate(headers(second))).session;
  const foreignId = (await auth.authenticate(headers(foreign))).session;
  await assert.rejects(auth.revokeSession(headers(owner), {}, 'not-a-session'), status(400));
  await assert.rejects(auth.revokeSession(headers(owner), {}, foreignId), status(404));
  await assert.rejects(auth.revokeSession(headers(owner), {}, randomUUID()), status(404));
  assert.equal((await auth.authenticate(headers(foreign))).id, foreign.account.id);
  assert.deepEqual(await auth.revokeSession(headers(owner), {}, secondId), { ok: true, current: false });
  await assert.rejects(auth.authenticate(headers(second)), status(401));
  const ownerId = (await auth.authenticate(headers(owner))).session;
  assert.deepEqual(await auth.revokeOthers({}, { _t: owner.token }), { ok: true });
  assert.deepEqual((await auth.sessions(headers(owner))).sessions.map((session) => session.id), [ownerId]);
  await assert.rejects(auth.authenticate(headers(third)), status(401));
  assert.equal((await auth.authenticate(headers(foreign))).id, foreign.account.id);
  assert.deepEqual(await auth.revokeSession({}, { _t: owner.token }, ownerId), { ok: true, current: true });
  await assert.rejects(auth.sessions(headers(owner)), status(401));
  const fresh = await login();
  assert.deepEqual(await auth.logout({}, { _t: fresh.token }), { ok: true });
  await assert.rejects(auth.authenticate(headers(fresh)), status(401));
  await store.logout(foreignId);
  await assert.rejects(auth.authenticate(headers(foreign)), status(401));
});

test('password change validates byte lengths and current password, revokes all own sessions only', async (t) => {
  const { auth, owner, login, store } = await fixture(t);
  const second = await login();
  const foreign = await auth.register({ username: 'Other_123', password: oldPassword }, 'other-ip');
  const before = (await store.accountByName('owner_123')).password_hash;
  for (const value of ['', 'short', '密'.repeat(43), 12345678, null, {}, ['password']]) {
    await assert.rejects(auth.changePassword(headers(owner), { currentPassword: oldPassword, newPassword: value }, 'change-ip'), status(400));
  }
  await assert.rejects(auth.changePassword(headers(owner), { currentPassword: null, newPassword }, 'change-ip'), status(400));
  await assert.rejects(auth.changePassword(headers(owner), { currentPassword: 'wrong_password', newPassword }, 'change-ip'), status(401));
  assert.equal((await store.accountByName('owner_123')).password_hash, before);
  assert.equal((await auth.sessions(headers(owner))).sessions.length, 2);
  const replacement = '密'.repeat(42) + 'xy';
  assert.equal(Buffer.byteLength(replacement), 128);
  assert.deepEqual(await auth.changePassword({}, { _t: owner.token, currentPassword: oldPassword, newPassword: replacement }, 'change-ip'), { ok: true });
  const after = (await store.accountByName('owner_123')).password_hash;
  assert.notEqual(after, before);
  assert(await argon2.verify(after, replacement));
  assert(!await argon2.verify(after, oldPassword));
  assert.equal((await store.listSessions(owner.account.id)).length, 0);
  for (const session of [owner, second]) await assert.rejects(auth.authenticate(headers(session)), status(401));
  assert.equal((await auth.authenticate(headers(foreign))).id, foreign.account.id);
  await assert.rejects(login(), status(401));
  const next = await login('OWNER_123', replacement);
  assert.equal(next.account.id, owner.account.id);
  assert.equal(next.expiresIn, 2592000);
  assert.equal(next.account.super, false);
  assert.deepEqual(await auth.changePassword(headers(next), { currentPassword: replacement, newPassword: '12345678' }, 'change-ip'), { ok: true });
});

test('password changes enforce shared hash capacity and rate limits across accounts and IPs', async (t) => {
  const { auth, owner, store, advance } = await fixture(t);
  const before = (await store.accountByName('owner_123')).password_hash;
  const release1 = auth.hashSlots.acquire(new Error('unexpected capacity'));
  const release2 = auth.hashSlots.acquire(new Error('unexpected capacity'));
  await assert.rejects(auth.changePassword(headers(owner), { currentPassword: oldPassword, newPassword }, 'busy-ip'), status(429));
  release1();
  release2();
  assert.equal(auth.hashSlots.active, 0);
  assert.equal((await store.accountByName('owner_123')).password_hash, before);
  advance();
  for (let index = 0; index < 5; index++) {
    await assert.rejects(auth.changePassword(headers(owner), { currentPassword: 'wrong_password', newPassword }, `rotating-${index}`), status(401));
    assert.equal(auth.hashSlots.active, 0);
  }
  await assert.rejects(auth.changePassword(headers(owner), { currentPassword: oldPassword, newPassword }, 'new-ip'), status(429));
  advance();
  const second = await auth.register({ username: 'Second_123', password: oldPassword }, 'register-2');
  const third = await auth.register({ username: 'Third_123', password: oldPassword }, 'register-3');
  for (const session of [owner, second]) {
    for (let index = 0; index < 5; index++) {
      await assert.rejects(auth.changePassword(headers(session), { currentPassword: 'wrong_password', newPassword }, 'same-ip'), status(401));
    }
  }
  await assert.rejects(auth.changePassword(headers(third), { currentPassword: oldPassword, newPassword }, 'same-ip'), status(429));
  advance();
  assert.deepEqual(await auth.changePassword(headers(third), { currentPassword: oldPassword, newPassword }, 'same-ip'), { ok: true });
  assert.equal(auth.hashSlots.active, 0);
});
