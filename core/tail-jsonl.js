import fs from 'node:fs';
import path from 'node:path';

const ensuredDirs = new Set();
const writeCounts = new Map();

function ensureDirOnce(filePath) {
  const dir = path.dirname(filePath);
  if (ensuredDirs.has(dir)) return;
  fs.mkdirSync(dir, { recursive: true });
  ensuredDirs.add(dir);
}

/**
 * 尾部分块倒读 JSONL：无论历史日志多大（数十 MB），只读末尾所需字节，保持 O(1) 内存与耗时。
 */
export function readTailJsonl(filePath, limit = 100, chunkBytes = 65536) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const max = Math.max(1, Math.min(500, Number(limit) || 100));
  let fd;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return [];
    fd = fs.openSync(filePath, 'r');
    let pos = stat.size;
    let newlines = 0;
    const chunks = [];
    while (pos > 0 && newlines <= max + 1) {
      const len = Math.min(chunkBytes, pos);
      pos -= len;
      const buf = Buffer.allocUnsafe(len);
      const read = fs.readSync(fd, buf, 0, len, pos);
      const slice = read === len ? buf : buf.subarray(0, read);
      for (let i = 0; i < slice.length; i += 1) {
        if (slice[i] === 0x0a) newlines += 1;
      }
      chunks.push(slice);
    }
    let text = Buffer.concat(chunks.reverse()).toString('utf8');
    if (pos > 0) {
      const firstNl = text.indexOf('\n');
      if (firstNl >= 0) text = text.slice(firstNl + 1);
    }
    const lines = text.trim().split(/\r?\n/).filter(Boolean);
    return lines.slice(-max).reverse().map((l) => {
      try { return JSON.parse(l); } catch { return { raw: l }; }
    });
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * 按体积上限自动滚动归档写入 JSONL（默认单文件 10MB，保留 2 份轮转副本），防止长跑吃满云盘。
 */
export function appendRotatedJsonl(filePath, line, { maxBytes = 10 * 1024 * 1024, keep = 2, checkEvery = 64 } = {}) {
  ensureDirOnce(filePath);
  const count = (writeCounts.get(filePath) || 0) + 1;
  writeCounts.set(filePath, count);
  if (count === 1 || count % checkEvery === 0) {
    try {
      const st = fs.statSync(filePath);
      if (st.size >= maxBytes) {
        const ext = path.extname(filePath) || '.jsonl';
        const base = filePath.slice(0, -ext.length);
        for (let i = keep; i >= 1; i -= 1) {
          const src = i === 1 ? filePath : `${base}.${i - 1}${ext}`;
          const dst = `${base}.${i}${ext}`;
          if (fs.existsSync(src)) {
            try { fs.renameSync(src, dst); } catch {}
          }
        }
      }
    } catch {}
  }
  fs.appendFileSync(filePath, line + '\n', 'utf8');
}
