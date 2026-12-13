import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { bad, HttpError, object, text, unavailable } from './errors.js';
import { Capacity } from './limits.js';
import { userName } from './auth.js';
import { requestOrigin } from './security.js';

export const validCode = (code) => /^[A-Z0-9]{6,16}$/i.test(code);
const maxBuffered = 32 * 65536;

function send(socket, value) {
  if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > maxBuffered) {
    throw unavailable('玩家连接过慢');
  }
  socket.send(JSON.stringify(value));
}

function close(socket) {
  try { send(socket, { t: 'closed' }); } catch { /* Connection already closed. */ }
  socket.close();
}

function rejectUpgrade(socket, status, body) {
  if (socket.destroyed || !socket.writable) {
    socket.destroy();
    return;
  }
  try {
    socket.end('HTTP/1.1 ' + status + ' Error\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: '
      + Buffer.byteLength(body) + '\r\n\r\n' + body);
  } catch {
    socket.destroy();
  }
}

export class Signaling {
  constructor({ store, auth, limits, config, clientIp }) {
    Object.assign(this, { store, auth, limits, config, clientIp });
    this.rooms = new Map();
    this.cleanups = new Set();
    this.slots = new Capacity(128);
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 65536, perMessageDeflate: false });
  }

  upgrade(req, socket, head) {
    let release, released = false;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      release?.();
    };
    try {
      if (new URL(req.url, 'http://localhost').pathname !== '/p2p') throw new HttpError(404, '接口不存在');
      const origin = req.headers.origin;
      if (origin) {
        const same = origin === requestOrigin(req, this.config);
        if (!same && !this.config.origins.includes(origin)) throw new HttpError(403, '此网页来源未获授权');
      }
      this.limits.check(`ws:${this.clientIp(req)}`, 60, 60_000);
      release = this.slots.acquire(unavailable('联机连接已满'));
      socket.once('close', releaseOnce);
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        ws.once('close', releaseOnce);
        this.serve(ws);
      });
    } catch (error) {
      releaseOnce();
      const status = error instanceof HttpError ? error.status : 400;
      const body = JSON.stringify({ error: error instanceof HttpError ? error.message : 'WebSocket 握手失败' });
      rejectUpgrade(socket, status, body);
    }
  }

  async bind(socket, first, user) {
    const code = text(first, 'code').trim().toUpperCase();
    if (!validCode(code)) throw bad('邀请码须为 6～16 位字母或数字');
    if (first.t === 'host') {
      if (this.rooms.size >= 64) throw unavailable('房间数已满');
      if (this.rooms.has(code)) throw new HttpError(409, '邀请码已被占用');
      if ([...this.rooms.values()].some((room) => room.owner === user.id)) throw new HttpError(409, '此账号已有本地房间');
      const room = { id: randomUUID(), owner: user.id, socket, name: userName(user), peers: new Map(), ready: false };
      this.rooms.set(code, room);
      try { await this.store.saveRoom(room, code); } catch (error) { this.rooms.delete(code); throw error; }
      room.ready = true;
      return { role: { host: true, code, room }, welcome: { t: 'hosted', ice: this.config.ice } };
    }
    if (first.t === 'join') {
      const room = this.rooms.get(code);
      if (!room?.ready) throw new HttpError(404, '本地房间不存在或已关闭');
      if (room.peers.size >= 3) throw new HttpError(409, '本地房间已满（最多 4 人）');
      const id = randomUUID().replaceAll('-', '');
      send(room.socket, { t: 'peer', id, name: userName(user) });
      room.peers.set(id, socket);
      return { role: { host: false, code, id, room }, welcome: { t: 'joined', host: room.name, ice: this.config.ice } };
    }
    throw bad('第一条消息须为 host 或 join');
  }

  relay(role, message) {
    const room = this.rooms.get(role.code);
    if (room !== role.room) throw bad('房间已关闭');
    if (role.host) {
      if (message.t === 'leave') {
        const peer = room.peers.get(text(message, 'id'));
        if (peer) { room.peers.delete(message.id); close(peer); }
      } else if (message.t === 'signal') {
        const peer = room.peers.get(text(message, 'to'));
        if (!peer) throw bad('玩家已离开');
        send(peer, { t: 'signal', data: message.data ?? null });
      } else throw bad('不支持的信令消息');
    } else {
      if (!room.peers.has(role.id)) throw bad('房间已关闭');
      if (message.t !== 'signal') throw bad('不支持的信令消息');
      send(room.socket, { t: 'signal', from: role.id, data: message.data ?? null });
    }
  }

  async cleanup(role) {
    if (!role) return;
    const room = this.rooms.get(role.code);
    if (role.host) {
      if (room === role.room) {
        this.rooms.delete(role.code);
        for (const peer of room.peers.values()) close(peer);
      }
      await this.store.closeRoom(role.room.id);
    } else if (room === role.room && room.peers.delete(role.id)) {
      try { send(room.socket, { t: 'gone', id: role.id }); } catch { room.socket.close(); }
    }
  }

  serve(socket) {
    let role, value, first = true, queued = 0;
    let last = Date.now(), checked = last, window = last, count = 0, checking = false;
    let pending = Promise.resolve();
    const firstTimeout = setTimeout(() => socket.close(), 10_000);
    const heartbeat = setInterval(async () => {
      if (Date.now() - last > 65_000) return socket.terminate();
      if (value && Date.now() - checked >= 20_000 && !checking) {
        checking = true;
        try {
          await this.auth.authenticateToken(value);
          checked = Date.now();
        } catch {
          return socket.close();
        } finally {
          checking = false;
        }
      }
      if (socket.readyState === WebSocket.OPEN) socket.ping();
    }, 20_000);
    firstTimeout.unref();
    heartbeat.unref();
    socket.on('error', () => socket.terminate());
    socket.on('pong', () => { last = Date.now(); });
    socket.on('ping', () => { last = Date.now(); });
    socket.once('close', () => {
      clearTimeout(firstTimeout);
      clearInterval(heartbeat);
      const cleanup = pending.then(() => this.cleanup(role)).catch(() => {});
      this.cleanups.add(cleanup);
      cleanup.finally(() => this.cleanups.delete(cleanup));
    });
    socket.on('message', (data, binary) => {
      last = Date.now();
      if (binary || ++queued > 32) return socket.close();
      if (last - window > 10_000) { window = last; count = 0; }
      if (++count > 120) return socket.close();
      pending = pending.then(async () => {
        if (socket.readyState !== WebSocket.OPEN) return;
        const message = JSON.parse(data.toString());
        if (!object(message)) throw bad('消息须为 JSON 对象');
        if (first) {
          first = false;
          clearTimeout(firstTimeout);
          value = text(message, 'token');
          const user = await this.auth.authenticateToken(value);
          if (socket.readyState !== WebSocket.OPEN) return;
          const binding = await this.bind(socket, message, user);
          role = binding.role;
          if (socket.readyState === WebSocket.OPEN) send(socket, binding.welcome);
        } else this.relay(role, message);
      }).catch((error) => {
        try { send(socket, { t: 'error', reason: error instanceof HttpError ? error.message : '联机服务暂时不可用' }); } catch { socket.close(); }
        if (!role) socket.close();
      }).finally(() => { queued--; });
    });
  }

  async shutdown() {
    for (const socket of this.wss.clients) close(socket);
    await new Promise((resolve) => this.wss.close(resolve));
    await Promise.all(this.cleanups);
  }
}
