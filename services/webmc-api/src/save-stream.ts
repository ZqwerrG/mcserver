import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const binary = fileURLToPath(new URL('../bin/save-stream' + (process.platform === 'win32' ? '.exe' : ''), import.meta.url));

// 继承管道和极少量运行参数，存档数据不写入磁盘。上传请求出错时保留 HTTP 响应通道。
export function checkStream(source: Readable, length: number, expected = '') {
  const child = spawn(binary, [String(length), expected], {
    windowsHide: true, timeout: 300_000,
    env: { GOMAXPROCS: '1', GOMEMLIMIT: '24MiB', ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) },
  });
  let digest = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { digest += chunk; });
  const abort = () => { child.stdin.destroy(); child.kill(); };
  const onClose = () => { if (!source.readableEnded) abort(); };
  child.stdin.on('error', abort);
  source.once('error', abort).once('close', onClose);
  const done = once(child, 'close').then(([code]) => {
    if (code !== 0 || !/^[a-f0-9]{64}$/.test(digest.trim())) throw new Error('存档流校验失败');
    return digest.trim();
  }).finally(() => {
    source.off('error', abort).off('close', onClose);
    source.unpipe(child.stdin);
  });
  // 在消费者读取完 stdout 前，进程可能已经退出。
  done.catch(() => {});
  source.pipe(child.stdin);
  const body = Readable.from((async function* () {
    try {
      for await (const chunk of child.stdout) yield chunk;
      await done;
    } finally { if (child.exitCode === null) abort(); }
  })(), { objectMode: false });
  return { body, done, abort };
}