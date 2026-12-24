import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import zlib from 'node:zlib';

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let j = 0; j < 8; j += 1) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function updateCrc32(crc, buf) {
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function zipError(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function toDosDateTime(ms) {
  const d = new Date(Number.isFinite(ms) ? ms : Date.now());
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const minutes = d.getMinutes();
  const seconds = Math.floor(d.getSeconds() / 2);
  return {
    time: ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f),
    date: (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f),
  };
}

function buildLocalHeader({ nameBuf, crc, compSize, uncompSize, dosTime, dosDate }) {
  const buf = Buffer.alloc(30 + nameBuf.length);
  buf.writeUInt32LE(0x04034b50, 0);
  buf.writeUInt16LE(20, 4); // version needed: 2.0 (DEFLATE)
  buf.writeUInt16LE(0x0800, 6); // general purpose bit flag: UTF-8 filename
  buf.writeUInt16LE(8, 8); // compression method: DEFLATE
  buf.writeUInt16LE(dosTime, 10);
  buf.writeUInt16LE(dosDate, 12);
  buf.writeUInt32LE(crc >>> 0, 14);
  buf.writeUInt32LE(compSize >>> 0, 18);
  buf.writeUInt32LE(uncompSize >>> 0, 22);
  buf.writeUInt16LE(nameBuf.length, 26);
  buf.writeUInt16LE(0, 28); // extra field length
  nameBuf.copy(buf, 30);
  return buf;
}

function buildCentralHeader({ nameBuf, crc, compSize, uncompSize, dosTime, dosDate, localOffset }) {
  const buf = Buffer.alloc(46 + nameBuf.length);
  buf.writeUInt32LE(0x02014b50, 0);
  buf.writeUInt16LE(20, 4); // version made by
  buf.writeUInt16LE(20, 6); // version needed
  buf.writeUInt16LE(0x0800, 8); // UTF-8 filename
  buf.writeUInt16LE(8, 10); // DEFLATE
  buf.writeUInt16LE(dosTime, 12);
  buf.writeUInt16LE(dosDate, 14);
  buf.writeUInt32LE(crc >>> 0, 16);
  buf.writeUInt32LE(compSize >>> 0, 20);
  buf.writeUInt32LE(uncompSize >>> 0, 24);
  buf.writeUInt16LE(nameBuf.length, 28);
  buf.writeUInt16LE(0, 30); // extra length
  buf.writeUInt16LE(0, 32); // comment length
  buf.writeUInt16LE(0, 34); // disk number start
  buf.writeUInt16LE(0, 36); // internal attrs
  buf.writeUInt32LE(0, 38); // external attrs
  buf.writeUInt32LE(localOffset >>> 0, 42);
  nameBuf.copy(buf, 46);
  return buf;
}

function buildEocd({ cdSize, cdOffset }) {
  const buf = Buffer.alloc(22);
  buf.writeUInt32LE(0x06054b50, 0);
  buf.writeUInt16LE(0, 4); // disk number
  buf.writeUInt16LE(0, 6); // CD start disk
  buf.writeUInt16LE(1, 8); // entries on disk
  buf.writeUInt16LE(1, 10); // total entries
  buf.writeUInt32LE(cdSize >>> 0, 12);
  buf.writeUInt32LE(cdOffset >>> 0, 16);
  buf.writeUInt16LE(0, 20); // comment length
  return buf;
}

async function writeFull(fh, buf, position) {
  let offset = 0;
  while (offset < buf.length) {
    const { bytesWritten } = await fh.write(buf, offset, buf.length - offset, position + offset);
    if (bytesWritten <= 0) throw zipError('写入临时压缩包失败', 'cabinet_zip_write_failed');
    offset += bytesWritten;
  }
}

export async function sha256File(filePath, { expectedBytes = null, maxBytes = null } = {}) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(filePath, flags);
  } catch (err) {
    if (err?.code === 'ELOOP') throw zipError('禁止读取符号链接或目录联接', 'cabinet_symlink_denied');
    if (err?.code === 'ENOENT') throw zipError('文件不存在', 'cabinet_not_found');
    throw err;
  }
  const st = fs.fstatSync(fd);
  if (!st.isFile()) {
    fs.closeSync(fd);
    throw zipError('目标不是普通文件', 'cabinet_not_regular_file');
  }
  if (maxBytes !== null && st.size > maxBytes) {
    fs.closeSync(fd);
    throw zipError('文件超出大小上限', 'cabinet_file_too_large', { bytes: st.size, maxBytes });
  }
  if (expectedBytes !== null && st.size !== expectedBytes) {
    fs.closeSync(fd);
    throw zipError('文件大小已变化', 'cabinet_file_changed', { expectedBytes, actualBytes: st.size });
  }
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  const stream = fs.createReadStream(filePath, { fd, autoClose: true, highWaterMark: 256 * 1024 });
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (maxBytes !== null && bytes > maxBytes) {
      stream.destroy();
      throw zipError('文件超出大小上限', 'cabinet_file_too_large', { bytes, maxBytes });
    }
    hash.update(chunk);
  }
  if (expectedBytes !== null && bytes !== expectedBytes) {
    throw zipError('文件大小已变化', 'cabinet_file_changed', { expectedBytes, actualBytes: bytes });
  }
  return { sha256: hash.digest('hex'), bytes };
}

/**
 * 流式将单个普通文件无损压缩为标准 32 位 PKZIP（方法 8 DEFLATE，UTF-8 文件名标记 0x0800）。
 * 压缩体积一旦注定超过 maxZipBytes 立即销毁流并删除临时文件止损，不修改原件。
 */
export async function createSingleEntryZip({
  sourcePath,
  entryName,
  expectedBytes,
  mtimeMs,
  tempDir,
  maxZipBytes,
  maxSourceBytes,
  level = 6,
}) {
  const nameBuf = Buffer.from(String(entryName || ''), 'utf8');
  if (!nameBuf.length || nameBuf.length > 0xffff) {
    throw zipError('压缩包成员文件名长度不合法', 'cabinet_bad_name');
  }
  const headerSize = 30 + nameBuf.length;
  const cdSize = 46 + nameBuf.length;
  const eocdSize = 22;
  const fixedOverhead = headerSize + cdSize + eocdSize;
  if (fixedOverhead >= maxZipBytes) {
    throw zipError('压缩包头部已超过发送上限', 'cabinet_compressed_too_large', {
      sourceBytes: expectedBytes,
      sendBytes: fixedOverhead,
      maxDirectBytes: maxZipBytes,
    });
  }

  const tmpName = `tmp-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}.zip`;
  const tmpPath = path.join(tempDir, tmpName);
  const { time: dosTime, date: dosDate } = toDosDateTime(mtimeMs);

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let srcFd;
  try {
    srcFd = fs.openSync(sourcePath, openFlags);
  } catch (err) {
    if (err?.code === 'ELOOP') throw zipError('禁止读取符号链接或目录联接', 'cabinet_symlink_denied');
    if (err?.code === 'ENOENT') throw zipError('文件不存在', 'cabinet_not_found');
    throw err;
  }
  const srcStat = fs.fstatSync(srcFd);
  if (!srcStat.isFile()) {
    fs.closeSync(srcFd);
    throw zipError('目标不是普通文件', 'cabinet_not_regular_file');
  }
  if (srcStat.size === 0) {
    fs.closeSync(srcFd);
    throw zipError('文件是空的（0 字节），无法压缩发送', 'cabinet_file_empty');
  }
  if (srcStat.size > maxSourceBytes) {
    fs.closeSync(srcFd);
    throw zipError('文件超出文件柜上限', 'cabinet_file_too_large', { bytes: srcStat.size, maxCabinetBytes: maxSourceBytes });
  }
  if (expectedBytes !== undefined && srcStat.size !== expectedBytes) {
    fs.closeSync(srcFd);
    throw zipError('文件在压缩前已变化', 'cabinet_file_changed');
  }

  let fh = null;
  let srcStream = null;
  let deflate = null;
  let closedSrc = false;

  try {
    fh = await fs.promises.open(tmpPath, 'wx', 0o600);
    await writeFull(fh, Buffer.alloc(headerSize), 0);

    srcStream = fs.createReadStream(sourcePath, { fd: srcFd, autoClose: true, highWaterMark: 256 * 1024 });
    closedSrc = true;
    deflate = zlib.createDeflateRaw({ level });

    const srcHash = crypto.createHash('sha256');
    let uncompSize = 0;
    let compSize = 0;
    let crc = 0;
    let fatalErr = null;

    const abortAll = (err) => {
      if (!fatalErr) fatalErr = err;
      srcStream.destroy(err);
      deflate.destroy(err);
    };

    const produce = (async () => {
      try {
        for await (const chunk of srcStream) {
          if (fatalErr) throw fatalErr;
          uncompSize += chunk.length;
          if (uncompSize > maxSourceBytes) {
            throw zipError('文件在压缩过程中超出文件柜上限', 'cabinet_file_too_large', {
              bytes: uncompSize,
              maxCabinetBytes: maxSourceBytes,
            });
          }
          srcHash.update(chunk);
          crc = updateCrc32(crc, chunk);
          if (!deflate.write(chunk)) {
            await once(deflate, 'drain');
          }
        }
        if (fatalErr) throw fatalErr;
        deflate.end();
      } catch (err) {
        abortAll(err);
        throw err;
      }
    })();

    const consume = (async () => {
      try {
        for await (const outChunk of deflate) {
          if (fatalErr) throw fatalErr;
          const nextComp = compSize + outChunk.length;
          const minFinal = fixedOverhead + nextComp;
          if (minFinal > maxZipBytes) {
            throw zipError('文件压缩后仍超过单文件发送上限', 'cabinet_compressed_too_large', {
              sourceBytes: uncompSize,
              sendBytes: minFinal,
              maxDirectBytes: maxZipBytes,
            });
          }
          await writeFull(fh, outChunk, headerSize + compSize);
          compSize = nextComp;
        }
        if (fatalErr) throw fatalErr;
      } catch (err) {
        abortAll(err);
        throw err;
      }
    })();

    await Promise.all([produce, consume]);

    if (uncompSize === 0) {
      throw zipError('文件是空的（0 字节），无法压缩发送', 'cabinet_file_empty');
    }
    if (expectedBytes !== undefined && uncompSize !== expectedBytes) {
      throw zipError('文件在压缩过程中发生变化', 'cabinet_file_changed');
    }
    if (uncompSize > 0xffffffff || compSize > 0xffffffff) {
      throw zipError('文件体积超出标准 ZIP32 范围', 'cabinet_compressed_too_large', {
        sourceBytes: uncompSize,
        sendBytes: fixedOverhead + compSize,
        maxDirectBytes: maxZipBytes,
      });
    }

    const totalZipBytes = fixedOverhead + compSize;
    if (totalZipBytes > maxZipBytes) {
      throw zipError('文件压缩后仍超过单文件发送上限', 'cabinet_compressed_too_large', {
        sourceBytes: uncompSize,
        sendBytes: totalZipBytes,
        maxDirectBytes: maxZipBytes,
      });
    }

    const localHeader = buildLocalHeader({ nameBuf, crc, compSize, uncompSize, dosTime, dosDate });
    const centralHeader = buildCentralHeader({ nameBuf, crc, compSize, uncompSize, dosTime, dosDate, localOffset: 0 });
    const cdOffset = headerSize + compSize;
    const eocd = buildEocd({ cdSize: centralHeader.length, cdOffset });

    await writeFull(fh, localHeader, 0);
    await writeFull(fh, centralHeader, cdOffset);
    await writeFull(fh, eocd, cdOffset + centralHeader.length);
    await fh.close();
    fh = null;

    const { sha256: zipSha256, bytes: finalBytes } = await sha256File(tmpPath, {
      expectedBytes: totalZipBytes,
      maxBytes: maxZipBytes,
    });

    return {
      tempFile: tmpPath,
      sourceBytes: uncompSize,
      sourceSha256: srcHash.digest('hex'),
      sendBytes: finalBytes,
      sendSha256: zipSha256,
      crc32: crc >>> 0,
    };
  } catch (err) {
    if (!closedSrc) {
      try { fs.closeSync(srcFd); } catch {}
    }
    if (fh) {
      try { await fh.close(); } catch {}
    }
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}
