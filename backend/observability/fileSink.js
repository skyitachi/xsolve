// 带大小轮转的 JSONL 文件 sink —— logger（app.jsonl）与 exporter（traces.jsonl）共用。
//
// 抽出来的原因：轮转逻辑（.1/.2/.3 + maxBytes）此前只在 logger 里，exporter 的
// traces.jsonl 是裸 createWriteStream(flags:'a')，跑久了无限增长；而 span 体积通常
// 是日志的数倍，更需要轮转。两边共用一份实现，也避免以后只改一边。
//
// 与旧实现的一处行为差别（有意为之）：旧 logger 在 write() 里同步 end() 后立刻
// renameSync()，而 stream.end() 是异步的 —— 缓冲里还没刷完的行会跟着文件一起被
// 改名，表现为「轮转瞬间丢最后几行」。这里改成「旧流 end 回调里再 rename」，
// 轮转期间到达的行先攒在 pending 里，rename 完再补写，不丢行。

import fs from 'node:fs';

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_KEEP = 3;
/** 轮转期间最多暂存多少行（防内存爆；超出即丢弃并计数） */
const MAX_PENDING = 5000;

/**
 * @param {object} opts
 * @param {string} opts.filePath        目标文件（追加写）
 * @param {number} [opts.maxBytes]      触发轮转的字节数
 * @param {number} [opts.keep]          保留几个历史文件（.1 … .keep）
 * @param {(err: Error) => void} [opts.onError]
 * @param {() => void} [opts.onRotate]
 */
export function createFileSink({ filePath, maxBytes = DEFAULT_MAX_BYTES, keep = DEFAULT_KEEP, onError, onRotate }) {
  const stats = { written: 0, bytes: 0, rotations: 0, errors: 0, droppedWhileRotating: 0 };
  let stream = null;
  let rotating = false;
  let closed = false;
  let pending = [];
  /** 轮转中的等待者（end() 需要等它结束） */
  let rotateWaiters = [];

  const reportError = (e) => {
    stats.errors++;
    try { onError && onError(e); } catch { /* ignore */ }
  };

  function open() {
    const s = fs.createWriteStream(filePath, { flags: 'a' });
    s.on('error', reportError);
    stream = s;
    try { stats.bytes = fs.statSync(filePath).size; } catch { stats.bytes = 0; }
  }

  try {
    open();
  } catch (e) {
    stream = null;
    reportError(e);
  }

  function writeNow(line) {
    if (!stream) return;
    try {
      stream.write(line);
      stats.bytes += Buffer.byteLength(line);
      stats.written++;
    } catch (e) {
      reportError(e);
    }
  }

  function rotate() {
    if (rotating || closed || !stream) return;
    rotating = true;
    const old = stream;
    stream = null;

    old.end(() => {
      try {
        // 最老的先删，其余依次后移，最后把当前文件变成 .1
        const oldest = `${filePath}.${keep}`;
        if (fs.existsSync(oldest)) fs.unlinkSync(oldest);
        for (let i = keep - 1; i >= 1; i--) {
          const src = `${filePath}.${i}`;
          if (fs.existsSync(src)) fs.renameSync(src, `${filePath}.${i + 1}`);
        }
        fs.renameSync(filePath, `${filePath}.1`);
        stats.rotations++;
      } catch (e) {
        reportError(e);
      }

      try {
        open();
      } catch (e) {
        stream = null;
        reportError(e);
      }

      rotating = false;
      const queued = pending;
      pending = [];
      for (const line of queued) writeNow(line);

      try { onRotate && onRotate(); } catch { /* ignore */ }

      const waiters = rotateWaiters;
      rotateWaiters = [];
      for (const resolve of waiters) resolve();
    });
  }

  return {
    path: filePath,
    stats,

    /** 追加一行（调用方自带换行）。轮转期间会暂存，不会丢。 */
    write(line) {
      if (closed) return;
      if (rotating) {
        if (pending.length >= MAX_PENDING) {
          stats.droppedWhileRotating++;
          return;
        }
        pending.push(line);
        return;
      }
      writeNow(line);
      if (stats.bytes >= maxBytes) rotate();
    },

    /** 关闭（等轮转结束 + 刷完缓冲）。优雅退出时调用。 */
    async end() {
      if (closed) return;
      closed = true;
      if (rotating) await new Promise((resolve) => rotateWaiters.push(resolve));
      if (pending.length) {
        const queued = pending;
        pending = [];
        if (stream) {
          for (const line of queued) writeNow(line);
        }
      }
      if (!stream) return;
      const s = stream;
      stream = null;
      await new Promise((resolve) => s.end(resolve));
    },

    get rotating() {
      return rotating;
    },
  };
}
