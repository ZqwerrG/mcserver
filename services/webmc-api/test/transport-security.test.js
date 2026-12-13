import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { openDatabase, migrate } from '../src/database.js';
import { Store } from '../src/store.js';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

test('WebDAV downloads require ownership, exact length, and the stored SHA-256', async (t) => {
  const files = new Map();
  let mode = 'normal';
  let webdavGets = 0;
  let redirectTargetHits = 0;
  const dav = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Basic ' + Buffer.from('user:pass').toString('base64')) {
      req.resume(); res.writeHead(401).end(); return;
    }
    if (req.method === 'GET' && req.url === '/redirect-target') {
      redirectTargetHits++; res.writeHead(200).end('followed'); return;
    }
    if (req.method === 'GET') {
      webdavGets++;
      const stored = files.get(req.url);
      if (!stored) { res.writeHead(404).end(); return; }
      if (mode === 'redirect') { res.writeHead(302, { Location: '/redirect-target' }).end(); return; }
      let body = stored;
      if (mode === 'corrupt') {
        body = Buffer.from(stored);
        body[body.length - 2] ^= 0xff;
      } else if (mode === 'short') body = stored.subarray(0, -1);
      else if (mode === 'long') body = Buffer.concat([stored, Buffer.from([0])]);
      const headers = {};
      if (mode === 'normal' || mode === 'corrupt') headers['Content-Length'] = String(body.length);
      res.writeHead(200, headers).end(body);
      return;
    }
    req.resume(); res.writeHead(405).end();
  });
  const davBase = await listen(dav);
  const database = await openDatabase('sqlite::memory:');
  let app;
  t.after(async () => {
    await app?.close();
    await database.close();
    await new Promise((resolve) => dav.close(resolve));
  });
  await migrate(database);
  await database.query('UPDATE server_config SET setup_complete=TRUE WHERE id=1');
  const store = new Store(database);
  const config = { ...loadConfig({ DATABASE_URL: 'sqlite::memory:' }),
    webdav: { base: davBase + '/', username: 'user', password: 'pass' } };
  app = await createApp({ store, config, logger: { error() {}, warn() {} } });
  const base = await listen(app.server);

  const owner = await app.auth.register({ username: 'SaveOwner', password: 'test_password' }, '127.0.0.1');
  const other = await app.auth.register({ username: 'SaveOther', password: 'test_password' }, '127.0.0.1');
  const archive = Buffer.alloc(96 * 1024);
  for (let i = 0; i < archive.length; i++) archive[i] = (i * 31 + (i >>> 8)) & 0xff;
  const checksum = createHash('sha256').update(archive).digest('hex');
  const id = randomUUID();
  const path = owner.account.id.replaceAll('-', '') + '_' + id.replaceAll('-', '') + '.omcw';
  files.set('/' + path, archive);
  await store.reserveSave(owner.account.id, { id, path, name: 'World', length: archive.length }, 512 * 1024 * 1024, 64);
  await store.readySave(id, checksum);

  assert.deepEqual(await store.ownedSave(owner.account.id, id), { path, length: archive.length, sha256: checksum });
  const download = (token, cookie = false) => fetch(base + '/api/saves/' + id, { headers: cookie
    ? { Cookie: 'webmc_session=' + token }
    : { Authorization: 'Bearer ' + token } });

  const bearerDownload = await download(owner.token);
  assert.equal(bearerDownload.status, 200);
  assert.equal(bearerDownload.headers.get('content-length'), String(archive.length));
  assert.deepEqual(Buffer.from(await bearerDownload.arrayBuffer()), archive);

  const cookieDownload = await download(owner.token, true);
  assert.equal(cookieDownload.status, 200);
  assert.deepEqual(Buffer.from(await cookieDownload.arrayBuffer()), archive);

  const getsBeforeOtherAccount = webdavGets;
  const notOwned = await download(other.token);
  assert.equal(notOwned.status, 404);
  await notOwned.body.cancel();
  assert.equal(webdavGets, getsBeforeOtherAccount, 'an unowned save must not trigger a WebDAV request');

  const expectTruncated = async () => {
    const response = await download(owner.token);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-length'), String(archive.length));
    let received = 0;
    const reader = response.body.getReader();
    await assert.rejects(async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        received += value.byteLength;
      }
    });
    assert(received < archive.length, 'received ' + received + ' of ' + archive.length + ' bytes');
  };

  mode = 'corrupt';
  await expectTruncated();
  mode = 'short';
  await expectTruncated();
  mode = 'long';
  await expectTruncated();

  mode = 'redirect';
  const redirected = await download(owner.token);
  assert.equal(redirected.status, 503);
  await redirected.body.cancel();
  assert.equal(redirectTargetHits, 0, 'WebDAV redirects must not be followed');
});
