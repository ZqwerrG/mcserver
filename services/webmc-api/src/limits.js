import { HttpError } from './errors.js';

export class Limits {
  constructor(now = () => performance.now()) {
    this.entries = new Map();
    this.now = now;
  }

  check(key, max, period) {
    const now = this.now();
    if (this.entries.size >= 4096) {
      for (const [key, entry] of this.entries) {
        if (now - entry.start >= 900_000) this.entries.delete(key);
      }
    }
    let entry = this.entries.get(key);
    if (!entry) {
      if (this.entries.size >= 4096) throw new HttpError(429, '请求过多，请稍后重试');
      entry = { start: now, count: 0 };
      this.entries.set(key, entry);
    }
    if (now - entry.start >= period) Object.assign(entry, { start: now, count: 0 });
    if (entry.count >= max) throw new HttpError(429, '请求过多，请稍后重试');
    entry.count++;
  }
}

export class Capacity {
  constructor(max) {
    this.max = max;
    this.active = 0;
  }

  acquire(error) {
    if (this.active >= this.max) throw error;
    this.active++;
    let released = false;
    return () => {
      if (!released) this.active--;
      released = true;
    };
  }

  async run(fn, error) {
    const release = this.acquire(error);
    try { return await fn(); } finally { release(); }
  }
}
