import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const cmdProbeCache = new Map();
let activeSubprocs = 0;
const subprocWaiters = [];

async function withSubprocLimit(fn, limit = 2) {
  while (activeSubprocs >= limit) {
    await new Promise((resolve) => subprocWaiters.push(resolve));
  }
  activeSubprocs += 1;
  try {
    return await fn();
  } finally {
    activeSubprocs -= 1;
    const next = subprocWaiters.shift();
    if (next) next();
  }
}

const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const FREESECT = 0xffffffff;
const ENDOFCHAIN = 0xfffffffe;
const FATSECT = 0xfffffffd;
const DIFSECT = 0xfffffffc;
const MAX_STREAM_READ = 16 * 1024 * 1024;

export function isOle2Buffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 512 && buf.subarray(0, 8).equals(OLE2_MAGIC);
}

async function commandExists(cmd) {
  if (cmdProbeCache.has(cmd)) return cmdProbeCache.get(cmd);
  const finder = process.platform === 'win32' ? 'where' : 'which';
  let found = false;
  try {
    const { stdout } = await execFileAsync(finder, [cmd], { encoding: 'utf8', timeout: 2500 });
    found = Boolean(String(stdout || '').trim().split(/\r?\n/)[0]);
  } catch {
    found = false;
  }
  cmdProbeCache.set(cmd, found);
  return found;
}

function targetConvertExt(kind) {
  if (kind === 'xls' || kind === 'et') return { fmt: 'xlsx', kind: 'xlsx' };
  if (kind === 'ppt' || kind === 'dps') return { fmt: 'pptx', kind: 'pptx' };
  return { fmt: 'docx', kind: 'docx' };
}

async function tryHostConverter({ buffer, filePath, fileName, kind }) {
  const sofficeCmd = (await commandExists('soffice')) ? 'soffice' : ((await commandExists('libreoffice')) ? 'libreoffice' : '');
  if (sofficeCmd) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-ole-'));
    try {
      const base = path.basename(fileName || `input.${kind}`).replace(/[^\w.-]/g, '_');
      const srcPath = path.join(tmpDir, base);
      if (buffer) fs.writeFileSync(srcPath, buffer);
      else fs.copyFileSync(filePath, srcPath);
      const target = targetConvertExt(kind);
      await withSubprocLimit(() => execFileAsync(sofficeCmd, ['--headless', '--norestore', '--convert-to', target.fmt, '--outdir', tmpDir, srcPath], {
        timeout: 30_000,
      }));
      const outName = base.replace(/\.[^.]+$/, '') + `.${target.fmt}`;
      const outPath = path.join(tmpDir, outName);
      if (fs.existsSync(outPath)) {
        return {
          convertedBuffer: fs.readFileSync(outPath),
          convertedKind: target.kind,
          via: sofficeCmd,
        };
      }
    } catch {
      // 回退纯 Node 解析
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }

  if (kind === 'doc' && await commandExists('antiword')) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-aw-'));
    try {
      const srcPath = path.join(tmpDir, 'input.doc');
      if (buffer) fs.writeFileSync(srcPath, buffer);
      else fs.copyFileSync(filePath, srcPath);
      const { stdout } = await withSubprocLimit(() => execFileAsync('antiword', [srcPath], { encoding: 'utf8', timeout: 20_000, maxBuffer: 8 * 1024 * 1024 }));
      if (stdout && stdout.trim()) {
        return { ok: true, text: stdout.trim(), meta: { parser: 'antiword' } };
      }
    } catch {
      // 回退纯 Node 解析
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }
  return null;
}

/**
 * 纯 Node OLE2 Compound File Binary 解析器：提取目录与流。
 */
export function parseCfbStreams(buf) {
  if (!isOle2Buffer(buf)) throw new Error('不是有效的 OLE2 复合文档');
  const sectorShift = buf.readUInt16LE(0x1e);
  const sectorSize = 1 << sectorShift;
  if (sectorSize !== 512 && sectorSize !== 4096) throw new Error(`不支持的 OLE2 扇区大小：${sectorSize}`);
  const miniSectorShift = buf.readUInt16LE(0x20);
  const miniSectorSize = 1 << miniSectorShift;
  const numFatSectors = buf.readUInt32LE(0x2c);
  const firstDirSector = buf.readUInt32LE(0x30);
  const miniCutoff = buf.readUInt32LE(0x38);
  const firstMiniFatSector = buf.readUInt32LE(0x3c);
  const numMiniFatSectors = buf.readUInt32LE(0x40);
  const firstDifatSector = buf.readUInt32LE(0x44);
  const numDifatSectors = buf.readUInt32LE(0x48);

  const sectorOffset = (sec) => 512 + sec * sectorSize;
  const readSector = (sec) => {
    const off = sectorOffset(sec);
    if (sec >= 0xfffffffa || off < 512 || off >= buf.length) return null;
    return buf.subarray(off, Math.min(buf.length, off + sectorSize));
  };

  // 收集 FAT 扇区号列表（前 109 个在头部，超出则沿 DIFAT 链）
  const fatSectorIds = [];
  for (let i = 0; i < 109 && fatSectorIds.length < numFatSectors; i += 1) {
    const s = buf.readUInt32LE(0x4c + i * 4);
    if (s !== FREESECT) fatSectorIds.push(s);
  }
  let difatSec = firstDifatSector;
  let difatGuard = 0;
  const perDifat = (sectorSize / 4) - 1;
  while (difatSec !== ENDOFCHAIN && difatSec !== FREESECT && difatGuard < numDifatSectors + 4) {
    difatGuard += 1;
    const sBuf = readSector(difatSec);
    if (!sBuf) break;
    for (let i = 0; i < perDifat && fatSectorIds.length < numFatSectors; i += 1) {
      const s = sBuf.readUInt32LE(i * 4);
      if (s !== FREESECT) fatSectorIds.push(s);
    }
    difatSec = sBuf.readUInt32LE(perDifat * 4);
  }

  // 构建 FAT 整数表
  const intsPerSec = sectorSize / 4;
  const fat = new Uint32Array(fatSectorIds.length * intsPerSec);
  for (let fi = 0; fi < fatSectorIds.length; fi += 1) {
    const sBuf = readSector(fatSectorIds[fi]);
    if (!sBuf) continue;
    for (let j = 0; j < intsPerSec && (j * 4 + 4) <= sBuf.length; j += 1) {
      fat[fi * intsPerSec + j] = sBuf.readUInt32LE(j * 4);
    }
  }

  const readChain = (startSec, limitBytes = MAX_STREAM_READ) => {
    const chunks = [];
    const seen = new Set();
    let cur = startSec;
    let total = 0;
    while (cur < fat.length && cur !== ENDOFCHAIN && cur !== FREESECT && cur !== FATSECT && cur !== DIFSECT) {
      if (seen.has(cur) || total >= limitBytes) break;
      seen.add(cur);
      const sec = readSector(cur);
      if (!sec) break;
      chunks.push(sec);
      total += sec.length;
      cur = fat[cur];
    }
    return Buffer.concat(chunks);
  };

  // 目录流
  const dirBuf = readChain(firstDirSector, 4 * 1024 * 1024);
  const entries = [];
  for (let off = 0; off + 128 <= dirBuf.length; off += 128) {
    const nameBytes = dirBuf.readUInt16LE(off + 0x40);
    const type = dirBuf.readUInt8(off + 0x42); // 0=unused, 1=storage, 2=stream, 5=root
    if (type === 0 || nameBytes < 2) continue;
    const rawLen = Math.min(64, Math.max(0, nameBytes - 2));
    const name = dirBuf.subarray(off, off + rawLen).toString('utf16le');
    const startSec = dirBuf.readUInt32LE(off + 0x74);
    const size = dirBuf.readUInt32LE(off + 0x78);
    entries.push({ name, type, startSec, size });
  }

  // MiniFAT & MiniStream
  const rootEntry = entries.find((e) => e.type === 5);
  const miniStream = rootEntry && rootEntry.startSec !== ENDOFCHAIN ? readChain(rootEntry.startSec, 8 * 1024 * 1024) : Buffer.alloc(0);
  const miniFatBuf = firstMiniFatSector !== ENDOFCHAIN && numMiniFatSectors > 0 ? readChain(firstMiniFatSector, 1024 * 1024) : Buffer.alloc(0);
  const miniFat = new Uint32Array(Math.floor(miniFatBuf.length / 4));
  for (let i = 0; i < miniFat.length; i += 1) miniFat[i] = miniFatBuf.readUInt32LE(i * 4);

  const readMiniChain = (startSec, size) => {
    const chunks = [];
    const seen = new Set();
    let cur = startSec;
    let total = 0;
    while (cur < miniFat.length && cur !== ENDOFCHAIN && cur !== FREESECT && total < size) {
      if (seen.has(cur)) break;
      seen.add(cur);
      const off = cur * miniSectorSize;
      if (off >= miniStream.length) break;
      chunks.push(miniStream.subarray(off, Math.min(miniStream.length, off + miniSectorSize)));
      total += miniSectorSize;
      cur = miniFat[cur];
    }
    return Buffer.concat(chunks).subarray(0, size);
  };

  const streams = new Map();
  for (const e of entries) {
    if (e.type !== 2 || e.size === 0 || e.startSec === ENDOFCHAIN) continue;
    const data = e.size < miniCutoff && miniStream.length > 0 && miniFat.length > 0
      ? readMiniChain(e.startSec, Math.min(e.size, MAX_STREAM_READ))
      : readChain(e.startSec, Math.min(e.size + sectorSize, MAX_STREAM_READ)).subarray(0, e.size);
    streams.set(e.name, data);
  }
  return { entries, streams };
}

function cleanTextRuns(s) {
  return String(s || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\uFFFD]/g, ' ')
    .replace(/\t+/g, ' ')
    .replace(/[ ]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parsePptTextStream(pptBuf) {
  if (!pptBuf || pptBuf.length < 8) return '';
  const chunks = [];
  // PowerPoint record header: ver/inst(2B) + type(2B) + len(4B)
  const scan = (start, end) => {
    let off = start;
    while (off + 8 <= end) {
      const verInst = pptBuf.readUInt16LE(off);
      const ver = verInst & 0x0f;
      const recType = pptBuf.readUInt16LE(off + 2);
      const recLen = pptBuf.readUInt32LE(off + 4);
      const bodyStart = off + 8;
      const bodyEnd = bodyStart + recLen;
      if (recLen > end - bodyStart) break;
      if (ver === 0x0f) {
        scan(bodyStart, bodyEnd);
      } else if (recType === 0x0fa0 && recLen > 0) {
        // TextCharsAtom (UTF-16LE)
        const txt = cleanTextRuns(pptBuf.subarray(bodyStart, bodyEnd).toString('utf16le'));
        if (txt) chunks.push(txt);
      } else if (recType === 0x0fa8 && recLen > 0) {
        // TextBytesAtom (single-byte / CP1252)
        const txt = cleanTextRuns(pptBuf.subarray(bodyStart, bodyEnd).toString('latin1'));
        if (txt) chunks.push(txt);
      }
      off = bodyEnd;
    }
  };
  scan(0, pptBuf.length);
  return cleanTextRuns(chunks.join('\n'));
}

function parseXlsBiffStream(xlsBuf, maxRows = 250) {
  if (!xlsBuf || xlsBuf.length < 4) return '';
  const sst = [];
  const rows = [];
  let off = 0;
  while (off + 4 <= xlsBuf.length) {
    const recType = xlsBuf.readUInt16LE(off);
    const recLen = xlsBuf.readUInt16LE(off + 2);
    const bodyStart = off + 4;
    if (bodyStart + recLen > xlsBuf.length) break;
    // BIFF8 SST (0x00FC)
    if (recType === 0x00fc && recLen >= 8) {
      let pos = bodyStart + 8;
      const totalUnique = xlsBuf.readUInt32LE(bodyStart + 4);
      const end = bodyStart + recLen;
      while (pos + 3 <= end && sst.length < totalUnique && sst.length < maxRows * 12) {
        const cch = xlsBuf.readUInt16LE(pos);
        const flags = xlsBuf.readUInt8(pos + 2);
        pos += 3;
        const hasRich = (flags & 0x08) !== 0;
        const hasExt = (flags & 0x04) !== 0;
        const rtRuns = hasRich && pos + 2 <= end ? xlsBuf.readUInt16LE(pos) : 0;
        if (hasRich) pos += 2;
        const extSz = hasExt && pos + 4 <= end ? xlsBuf.readUInt32LE(pos) : 0;
        if (hasExt) pos += 4;
        const isUtf16 = (flags & 0x01) !== 0;
        const byteLen = isUtf16 ? cch * 2 : cch;
        if (pos + byteLen > end) break;
        const str = isUtf16
          ? xlsBuf.subarray(pos, pos + byteLen).toString('utf16le')
          : xlsBuf.subarray(pos, pos + byteLen).toString('latin1');
        sst.push(cleanTextRuns(str));
        pos += byteLen + rtRuns * 4 + extSz;
      }
    } else if (recType === 0x0204 && recLen >= 8) {
      // LABEL record
      const rowIdx = xlsBuf.readUInt16LE(bodyStart);
      const cch = xlsBuf.readUInt16LE(bodyStart + 6);
      if (bodyStart + 8 + cch <= bodyStart + recLen && rowIdx < maxRows) {
        rows.push(cleanTextRuns(xlsBuf.subarray(bodyStart + 8, bodyStart + 8 + cch).toString('latin1')));
      }
    }
    off = bodyStart + recLen;
  }
  const merged = sst.length ? sst : rows;
  return cleanTextRuns(merged.filter(Boolean).slice(0, maxRows * 8).join('\n'));
}

function extractReadableRunsFromWord(wordBuf) {
  if (!wordBuf || wordBuf.length < 32) return '';
  const runs = [];
  // 先扫描 UTF-16LE 可读片段（中文/ASCII 常见于 .doc 与 .wps 正文区）
  let i = 0;
  let cur = '';
  while (i + 1 < wordBuf.length) {
    const code = wordBuf.readUInt16LE(i);
    i += 2;
    const okChar = (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0x3000 && code <= 0x303f)
      || (code >= 0xff01 && code <= 0xff5e)
      || (code >= 0x20 && code <= 0x7e)
      || code === 0x0d || code === 0x0a;
    if (okChar) {
      cur += String.fromCharCode(code === 0x0d ? 0x0a : code);
    } else {
      if (cur.trim().length >= 6 && /[\u4e00-\u9fffa-zA-Z]/.test(cur)) runs.push(cur.trim());
      cur = '';
    }
  }
  if (cur.trim().length >= 6 && /[\u4e00-\u9fffa-zA-Z]/.test(cur)) runs.push(cur.trim());

  // 如果 UTF-16LE 片段很少，补充 ASCII/GBK 单字节扫描（早期 ANSI .doc）
  if (runs.join('').length < 16) {
    const asciiRuns = [];
    let bufRun = '';
    for (let k = 0; k < wordBuf.length; k += 1) {
      const b = wordBuf[k];
      if ((b >= 0x20 && b <= 0x7e) || b === 0x0d || b === 0x0a) {
        bufRun += String.fromCharCode(b === 0x0d ? 0x0a : b);
      } else {
        if (bufRun.trim().length >= 8 && /[a-zA-Z]{3,}/.test(bufRun)) asciiRuns.push(bufRun.trim());
        bufRun = '';
      }
    }
    if (bufRun.trim().length >= 8 && /[a-zA-Z]{3,}/.test(bufRun)) asciiRuns.push(bufRun.trim());
    if (asciiRuns.length) runs.push(...asciiRuns);
  }
  const filtered = [...new Set(runs)]
    .filter((line) => !/^(Root Entry|WordDocument|1Table|0Table|SummaryInformation|Microsoft Word|WPS Office)/i.test(line));
  return cleanTextRuns(filtered.join('\n'));
}

export async function extractLegacyOffice({ buffer, filePath = '', fileName = '', kind = 'doc', maxRows = 250 } = {}) {
  const hostRes = await tryHostConverter({ buffer, filePath, fileName, kind });
  if (hostRes) return hostRes;

  const buf = buffer || (filePath ? fs.readFileSync(filePath) : null);
  if (!buf || !buf.length) return { ok: false, code: 'legacy_empty', error: '老式办公文档为空' };
  if (!isOle2Buffer(buf)) {
    return {
      ok: false,
      code: 'legacy_invalid_header',
      error: `文件虽以 .${kind} 命名，但不包含有效的 OLE2 复合文档头（请确认是否为加密或损坏文件）`,
    };
  }

  let cfb;
  try {
    cfb = parseCfbStreams(buf);
  } catch (err) {
    return { ok: false, code: 'legacy_cfb_error', error: `解析老式复合文档失败：${err?.message || err}` };
  }

  if (cfb.streams.has('EncryptionInfo') || cfb.streams.has('EncryptedPackage')) {
    return { ok: false, code: 'legacy_encrypted', error: '文档已加密或受密码保护，无法提取正文' };
  }

  if (kind === 'ppt' || kind === 'dps') {
    const pptStream = cfb.streams.get('PowerPoint Document');
    const text = parsePptTextStream(pptStream);
    if (!text) return { ok: false, code: 'legacy_unreadable', error: '老式 PPT/DPS 中未提取到可读文本' };
    return { ok: true, text, meta: { parser: 'cfb_ppt', streams: cfb.streams.size } };
  }

  if (kind === 'xls' || kind === 'et') {
    const wbStream = cfb.streams.get('Workbook') || cfb.streams.get('Book');
    const text = parseXlsBiffStream(wbStream, maxRows);
    if (!text) return { ok: false, code: 'legacy_unreadable', error: '老式 XLS/ET 中未提取到可读文本' };
    return { ok: true, text, meta: { parser: 'cfb_biff8', streams: cfb.streams.size } };
  }

  // .doc / .wps
  const wordStream = cfb.streams.get('WordDocument') || cfb.streams.get('Contents') || [...cfb.streams.values()][0];
  if (cfb.streams.has('WordDocument') && wordStream && wordStream.length >= 12) {
    const flags = wordStream.readUInt16LE(10);
    if ((flags & 0x0100) !== 0) {
      return { ok: false, code: 'legacy_encrypted', error: '该 .doc 文档已设置打开密码（fEncrypted），无法直接提取正文' };
    }
  }
  const text = extractReadableRunsFromWord(wordStream);
  if (!text) {
    return {
      ok: false,
      code: 'legacy_unreadable',
      error: `未能从 .${kind} 提取到可读正文（若含复杂排版或旧版编码，建议转为 .docx 或在主机安装 LibreOffice）`,
    };
  }
  return { ok: true, text, meta: { parser: 'cfb_word', streams: cfb.streams.size } };
}
