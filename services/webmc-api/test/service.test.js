import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { WebSocket } from 'ws';
import argon2 from 'argon2';
import { openDatabase, migrate } from '../src/database.js';
import { Store } from '../src/store.js';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { Limits, Capacity } from '../src/limits.js';
import { token, validUsername } from '../src/auth.js';

const quiet = { error() {}, warn() {} };
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(t, { webdav = null, url = process.env.TEST_DATABASE_URL || 'sqlite::memory:' } = {}) {
  const database = await openDatabase(url);
  let app;
  t.after(async () => { await app?.close(); await database.close(); });
  await migrate(database);
  await migrate(database);
  await database.query('UPDATE server_config SET setup_complete=TRUE,registration_enabled=TRUE WHERE id=1');
  for (const table of ['world_saves', 'game_rooms', 'account_sessions', 'accounts']) await database.query(`DELETE FROM ${table}`);
  const store = new Store(database);
  const config = { ...loadConfig({ DATABASE_URL: url }), webdav, trustProxy: true, trustedProxyIps: ['127.0.0.1'] };
  app = await createApp({ store, config, logger: quiet });
  const base = await listen(app.server);
  let client = 0;
  const request = async (path, { method = 'GET', body, session, headers = {} } = {}) => {
    const response = await fetch(base + path, { method,
      headers: { ...(session ? { Authorization: `Bearer ${session}` } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json(), headers: response.headers };
  };
  const register = async (username) => {
    const result = await request('/api/account/register', { method: 'POST',
      body: { username, password: 'test_password' }, headers: { 'X-Real-IP': `10.0.0.${++client}` } });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return result.body;
  };
  return { database, store, config, app, base, request, register };
}

test('default configuration and validation need no database server', () => {
  assert.equal(loadConfig({}).databaseUrl, 'sqlite:./data/webmc.sqlite');
  assert.throws(() => loadConfig({ DATABASE_URL: 'redis://localhost' }));
  assert.throws(() => loadConfig({ ALLOWED_ORIGINS: '*' }));
  assert.throws(() => loadConfig({ WEBDAV_URL: 'https://dav.example/' }));
  assert.throws(() => loadConfig({ WEBDAV_URL: 'http://dav.example/', WEBDAV_USERNAME: 'u', WEBDAV_PASSWORD: 'p' }));
  assert(validUsername('Test_123'));
  assert(!validUsername('玩家'));
  assert.throws(() => token({}, { token: 'a'.repeat(64) }));
  assert.equal(token({}, { _t: 'a'.repeat(64) }), 'a'.repeat(64));
});

test('rate limits expire and capacity is released exactly once', async () => {
  let now = 0;
  const limits = new Limits(() => now);
  limits.check('a', 1, 100);
  assert.throws(() => limits.check('a', 1, 100));
  now = 100;
  limits.check('a', 1, 100);
  const slots = new Capacity(1);
  const release = slots.acquire(new Error('busy'));
  assert.throws(() => slots.acquire(new Error('busy')));
  release(); release();
  await assert.rejects(slots.run(async () => { throw new Error('failed'); }, new Error('busy')));
  assert.equal(slots.active, 0);
});

test('SQLite migration is repeatable, persistent and transactional', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'webmc-sqlite-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const url = `sqlite:${join(dir, 'db.sqlite')}`;
  let database = await openDatabase(url);
  await migrate(database);
  await migrate(database);
  await assert.rejects(database.transaction(async (client) => {
    await client.query('INSERT INTO accounts(id,username,username_normalized,password_hash,room_key) VALUES($1,$2,$3,$4,$5)',
      ['id', 'User', 'user', 'hash', 'room']);
    throw new Error('rollback');
  }));
  assert.equal((await database.query('SELECT COUNT(*) AS total FROM accounts')).rows[0].total, 0);
  await database.close();
  database = await openDatabase(url);
  await migrate(database);
  assert.equal((await database.query('SELECT COUNT(*) AS total FROM _webmc_migrations')).rows[0].total, 2);
  await database.query('UPDATE _webmc_migrations SET checksum=$1', ['0'.repeat(96)]);
  await assert.rejects(migrate(database), /checksum mismatch/);
  await database.close();
});

test('account HTTP lifecycle, legacy Argon2, sessions and JSON limits', async (t) => {
  const { database, request, register, base, config } = await fixture(t);
  assert.equal((await request('/healthz')).status, 200);
  assert.equal((await request('/readyz')).status, 200);
  assert.equal((await request('/api/capabilities')).body.cloudSaves, false);
  const registered = await register('Test_123');
  const { token: session, account } = registered;
  assert.match(session, /^[a-f0-9]{64}$/);
  const stored = (await database.query('SELECT password_hash FROM accounts WHERE id=$1', [account.id])).rows[0].password_hash;
  assert.match(stored, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  assert(await argon2.verify(stored, 'test_password'));
  const tokens = (await database.query('SELECT token_hash FROM account_sessions')).rows;
  assert.equal(Buffer.from(tokens[0].token_hash).toString('hex'), createHash('sha256').update(session).digest('hex'));
  assert.equal((await request('/api/account/me', { session })).body.account.id, account.id);
  assert.equal((await request(`/api/account/me?token=${session}`)).status, 401);
  assert.equal((await request('/api/account/me', { method: 'POST', body: { _t: session } })).status, 200);
  const update = await request('/api/account/update', { method: 'POST', session,
    body: { name: ' 玩家 ', settings: { music: false }, super: true } });
  assert.equal(update.body.account.name, '玩家');
  assert.equal(update.body.account.super, false);
  assert.equal((await request('/api/account/update', { method: 'POST', session, body: { name: '\u0000' } })).status, 400);
  assert.equal((await request('/api/account/register', { method: 'POST',
    headers: { 'X-Real-IP': '10.1.1.1' }, body: { username: 'test_123', password: 'test_password' } })).status, 409);
  assert.equal((await request('/api/account/login', { method: 'POST',
    body: { username: 'TEST_123', password: 'wrong_password' } })).status, 401);
  const login = await request('/api/account/login', { method: 'POST', body: { username: 'TEST_123', password: 'test_password' } });
  assert.equal(login.status, 200);
  assert.equal(login.body.account.name, '玩家');
  assert.equal((await request('/api/saves', { session })).status, 503);
  assert.equal((await request('/api/account/logout', { method: 'POST', session, body: {} })).status, 200);
  assert.equal((await request('/api/account/me', { session })).status, 401);
  assert.equal((await request('/api/account/me', { session: login.body.token })).status, 200);
  for (let i = 0; i < 8; i++) {
    const renewed = await request('/api/account/login', { method: 'POST', body: { username: 'TEST_123', password: 'test_password' } });
    assert.equal(renewed.status, 200);
  }
  assert.equal(Number((await database.query('SELECT COUNT(*) AS total FROM account_sessions')).rows[0].total), 8);
  assert.equal((await request('/api/account/me', { session: login.body.token })).status, 401);
  assert.equal((await request('/api/account/login', { method: 'POST', body: [] })).status, 400);
  const oversized = await fetch(base + '/api/account/login', { method: 'POST', body: 'x'.repeat(16385) });
  assert.equal(oversized.status, 413);
  await oversized.body.cancel();
  config.origins.push('https://mc.example.com');
  const cors = await request('/healthz', { headers: { Origin: 'https://mc.example.com' } });
  assert.equal(cors.headers.get('access-control-allow-origin'), 'https://mc.example.com');
});

function inbox(socket) {
  const queue = [], waiters = [];
  socket.on('message', (data) => {
    const value = JSON.parse(data.toString());
    const waiter = waiters.shift();
    if (waiter) { clearTimeout(waiter.timer); waiter.resolve(value); } else queue.push(value);
  });
  return () => queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WebSocket message timeout')), 3000);
    waiters.push({ resolve, timer });
  });
}

async function connect(t, base) {
  const socket = new WebSocket(base.replace('http:', 'ws:') + '/p2p');
  const next = inbox(socket);
  t.after(() => socket.terminate());
  await once(socket, 'open');
  return { socket, next };
}

test('WebSocket hosts and guests exchange signals and clean up rooms', async (t) => {
  const { base, register, request } = await fixture(t);
  const hostUser = await register('Host_123');
  const guestUser = await register('Guest_123');
  const host = await connect(t, base);
  host.socket.send(JSON.stringify({ t: 'host', code: 'ABCD2345', token: hostUser.token }));
  assert.equal((await host.next()).t, 'hosted');
  assert.equal((await request('/api/p2p/has?code=abcd2345')).body.has, true);
  const guest = await connect(t, base);
  guest.socket.send(JSON.stringify({ t: 'join', code: 'ABCD2345', token: guestUser.token }));
  const peer = await host.next();
  assert.equal(peer.t, 'peer');
  assert.equal((await guest.next()).t, 'joined');
  guest.socket.send(JSON.stringify({ t: 'signal', data: { sdp: 'offer' } }));
  assert.deepEqual(await host.next(), { t: 'signal', from: peer.id, data: { sdp: 'offer' } });
  host.socket.send(JSON.stringify({ t: 'signal', to: peer.id, data: { sdp: 'answer' } }));
  assert.deepEqual(await guest.next(), { t: 'signal', data: { sdp: 'answer' } });
  host.socket.close();
  assert.equal((await guest.next()).t, 'closed');
  assert.equal((await request('/api/p2p/has?code=ABCD2345')).body.has, false);
});

test('WebSocket handshake rejects unlisted origins and releases its connection slot', async (t) => {
  const { app, base, config } = await fixture(t);
  const url = base.replace('http:', 'ws:') + '/p2p';
  const blocked = new WebSocket(url, { headers: { Origin: 'https://attacker.example' } });
  blocked.on('error', () => {});
  t.after(() => blocked.terminate());
  const deniedStatus = await new Promise((resolve, reject) => {
    blocked.once('unexpected-response', (request, response) => {
      response.resume();
      resolve(response.statusCode);
    });
    blocked.once('open', () => reject(new Error('unlisted origin unexpectedly connected')));
    blocked.once('error', reject);
  });
  assert.equal(deniedStatus, 403);
  assert.equal(app.signaling.slots.active, 0);

  config.origins.push('https://game.example');
  const allowed = new WebSocket(url, { headers: { Origin: 'https://game.example' } });
  allowed.on('error', () => {});
  t.after(() => allowed.terminate());
  await once(allowed, 'open');
  assert.equal(app.signaling.slots.active, 1);
  const closed = once(allowed, 'close');
  allowed.close();
  await closed;
  const deadline = Date.now() + 1000;
  while (app.signaling.slots.active && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(app.signaling.slots.active, 0);
});

test('WebDAV saves stream, enforce ownership, clean failed uploads and delete', async (t) => {
  const files = new Map();
  let rejectUpload = false;
  const dav = createServer(async (req, res) => {
    if (req.headers.authorization !== `Basic ${Buffer.from('user:pass').toString('base64')}`) { res.writeHead(401).end(); return; }
    if (req.method === 'PUT') {
      if (rejectUpload) { req.resume(); res.writeHead(500).end(); return; }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      files.set(req.url, Buffer.concat(chunks));
      res.writeHead(201).end();
    } else if (req.method === 'GET') {
      const body = files.get(req.url);
      if (!body) res.writeHead(404).end();
      else res.writeHead(200, { 'Content-Length': body.length }).end(body);
    } else if (req.method === 'DELETE') { files.delete(req.url); res.writeHead(204).end(); }
    else res.writeHead(405).end();
  });
  const davBase = await listen(dav);
  t.after(() => new Promise((resolve) => dav.close(resolve)));
  const { database, base, register, request } = await fixture(t, { webdav: { base: davBase + '/', username: 'user', password: 'pass' } });
  const owner = await register('Save_123');
  const other = await register('Other_123');
  const archive = Buffer.alloc(256 * 1024, 42);
  const upload = await fetch(base + '/api/saves?name=World', {
    method: 'PUT', headers: { Authorization: `Bearer ${owner.token}` }, body: archive,
  });
  const saved = await upload.json();
  assert.equal(upload.status, 201, JSON.stringify(saved));
  assert.equal(saved.sha256, createHash('sha256').update(archive).digest('hex'));
  const listed = await request('/api/saves', { session: owner.token });
  assert.equal(listed.body.saves[0].id, saved.id);
  await database.query('UPDATE world_saves SET size_bytes=$1 WHERE id=$2', [512 * 1024 * 1024, saved.id]);
  const overQuota = await fetch(base + '/api/saves', { method: 'PUT', headers: { Authorization: `Bearer ${owner.token}` }, body: archive });
  assert.equal(overQuota.status, 409);
  await overQuota.body.cancel();
  await database.query('UPDATE world_saves SET size_bytes=$1 WHERE id=$2', [archive.length, saved.id]);
  assert(Number.isFinite(listed.body.saves[0].createdAt));
  assert.equal((await request(`/api/saves/${saved.id}`, { session: other.token })).status, 404);
  const downloaded = await fetch(base + `/api/saves/${saved.id}`, { headers: { Authorization: `Bearer ${owner.token}` } });
  assert.equal(downloaded.status, 200);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), archive);
  rejectUpload = true;
  const failed = await fetch(base + '/api/saves', { method: 'PUT', headers: { Authorization: `Bearer ${owner.token}` }, body: archive });
  assert.equal(failed.status, 503);
  await failed.body.cancel();
  assert.equal(files.size, 1);
  assert.equal((await request(`/api/saves/${saved.id}`, { method: 'DELETE', session: owner.token })).status, 200);
  assert.equal(files.size, 0);
  assert.equal((await request('/api/saves', { session: owner.token })).body.saves.length, 0);
});
