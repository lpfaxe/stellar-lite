/**
 * Phase 2B-2B Stage B3 通用 ZIP 批量账单安全导入与材料清单适配器（zip-batch-parser-v1）
 *
 * 设计与安全约束：
 * - 严格按中央目录区分 XLSX（含 xl/workbook.xml 返回 null 交表格路径）、DOCX/PPTX（拒绝）与通用 ZIP。
 * - 全程纯内存解压，严禁按压缩包成员名写入磁盘，严禁执行任何成员内容。
 * - 强制限制：压缩包体积、成员数、单成员解压体积、累计解压体积、压缩比（防解压炸弹）、
 *   嵌套 ZIP 深度（禁止嵌套）、处理时长；严拒路径穿越、绝对路径、符号链接、加密成员、损坏 CRC 与不支持类型。
 * - 输出完整内部材料清单（archiveManifest）：明确区分物理附件数、总成员数、去重后独立有效账单数、
 *   同内容副本与失败成员；发生部分失败时保留缺口并标 partialFailure=true，绝不伪装为完整账本交付。
 */
import crypto from 'node:crypto';
import path from 'node:path';
import {scanZipDirectory,inflateBoundedZipEntry} from '../../security/bounded-zip.js';

export const ZIP_PARSER_VERSION = 'zip-batch-parser-v1';

export const DEFAULT_ZIP_LIMITS = Object.freeze({
  maxArchiveBytes: 16 * 1024 * 1024,
  maxEntries: 30,
  maxMemberUncompressedBytes: 16 * 1024 * 1024,
  maxTotalUncompressedBytes: 48 * 1024 * 1024,
  maxCompressionRatio: 100,
  maxNestedZipDepth: 0,
  maxDurationMs: 20_000,
});

const SUPPORTED_MEMBER_EXTS = new Set(['.csv', '.tsv', '.xlsx', '.pdf']);
const BLOCKED_EXECUTABLE_EXTS = new Set(['.exe', '.dll', '.bat', '.cmd', '.ps1', '.vbs', '.js', '.mjs', '.sh', '.msi', '.scr', '.com', '.jar', '.html', '.htm', '.docx', '.doc', '.pptx', '.ppt']);

function sha256Hex(bufOrStr) {
  return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

function makeMaterialCode(materialId) {
  return 'M-' + sha256Hex(String(materialId || 'inline')).slice(0, 6).toUpperCase();
}

function makeErr(code, message, extra = {}) {
  const text = message && !String(message).startsWith(`${code}:`) ? `${code}: ${message}` : (message || code);
  return Object.assign(new Error(text), { code, ...extra });
}

function isZipMagic(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (
    (buf[2] === 0x03 && buf[3] === 0x04)
    || (buf[2] === 0x05 && buf[3] === 0x06)
  );
}

function readZipDirectoryStrict(buf,limits) {
  // OOXML classification may contain more members than a batch of separate bills.
  return [...scanZipDirectory(buf,{maxEntries:2048,allowEmpty:true,allowBackslash:true}).values()];
}
function inflateEntrySafe(buf,entry,limits,tracker){
  const progress={totalBytes:tracker.totalUncompressed};
  try{
    return inflateBoundedZipEntry(buf,entry,{maxEntryBytes:limits.maxMemberUncompressedBytes,maxTotalBytes:limits.maxTotalUncompressedBytes,maxRatio:limits.maxCompressionRatio},progress);
  }catch(err){
    const map={encrypted_zip_unsupported:'zip_member_encrypted',zip_uncompressed_limit_exceeded:'zip_bomb_detected',zip_compression_ratio_exceeded:'zip_bomb_detected',zip_crc_mismatch:'zip_member_corrupted',zip_corrupted:'zip_member_corrupted'};
    if(map[err?.code])throw makeErr(map[err.code],err.message);
    throw err;
  }finally{tracker.totalUncompressed=progress.totalBytes}
}

/**
 * 解析通用 ZIP 批量账单压缩包：
 * - 若为 XLSX（含 xl/workbook.xml），返回 null，交由表格读取器处理；
 * - 若为 DOCX/PPTX，直接抛出不支持格式错误；
 * - 若含路径穿越/符号链接/炸弹/超限等致命安全错误，直接抛出拒绝；
 * - 若为通用 ZIP，逐成员安全内存解析并生成完整 archiveManifest。
 */
export async function parseZipBatchMaterial(rawBytes, {
  material = {},
  limits: userLimits = {},
  parseMember = null,
} = {}) {
  const limits = { ...DEFAULT_ZIP_LIMITS, ...userLimits };
  const startedAt = Date.now();
  const checkTimeout = () => {
    if (Date.now() - startedAt > limits.maxDurationMs) {
      throw makeErr('zip_timeout_exceeded', `ZIP 解压处理超时 (> ${limits.maxDurationMs}ms)`);
    }
  };

  if (!Buffer.isBuffer(rawBytes) || rawBytes.length === 0) {
    throw makeErr('file_empty', 'ZIP 材料为空');
  }
  if (!isZipMagic(rawBytes)) return null;
  if (rawBytes.length > limits.maxArchiveBytes) {
    throw makeErr('zip_file_too_large', `ZIP 压缩包体积超过上限 (${rawBytes.length} > ${limits.maxArchiveBytes})`);
  }

  const entries = readZipDirectoryStrict(rawBytes, limits);
  const nameSet = new Set(entries.map((e) => e.name.replace(/\\/g, '/')));

  // 区分 OOXML 文档与通用 ZIP
  if (nameSet.has('xl/workbook.xml')) return null;
  if (nameSet.has('word/document.xml')) {
    throw makeErr('unsupported_format_docx', '不支持 Word (.docx) 格式，请提供 CSV/XLSX/PDF 或账单 ZIP 包');
  }
  if (nameSet.has('ppt/presentation.xml')) {
    throw makeErr('unsupported_format_pptx', '不支持 PPT (.pptx) 格式');
  }

  const fileEntries = [];
  for (const e of entries) {
    const norm = e.normName;
    if (norm.endsWith('/')) continue; // 忽略目录条目
    if (norm.startsWith('__MACOSX/') || path.posix.basename(norm) === '.DS_Store') continue;
    fileEntries.push({ ...e, normName: norm });
  }

  if (fileEntries.length === 0) {
    throw makeErr('zip_empty_archive', 'ZIP 压缩包内没有任何可读取的文件成员');
  }
  if (fileEntries.length > limits.maxEntries) {
    throw makeErr('zip_too_many_entries', `ZIP 成员数超过上限 (${fileEntries.length} > ${limits.maxEntries})`);
  }

  const materialId = String(material.materialId || 'inline');
  const materialSha256 = String(material.contentSha256 || sha256Hex(rawBytes));
  const matCode = makeMaterialCode(materialId);

  const tracker = { totalUncompressed: 0 };
  const seenContentSha = new Map(); // contentSha256 -> first memberPath
  const members = [];
  const duplicateMembers = [];
  const failedMembers = [];
  const validStatementDigests = [];

  const matchedSheets = [];
  const rows = [];
  const balanceSnapshots = [];
  const excludedRows = [];
  const reviewRows = [];
  const errors = [];
  const reviewHints = [];
  const ignoredMetaRows = [];
  const platformsFound = new Set();

  for (const entry of fileEntries) {
    checkTimeout();
    const memberPath = entry.normName;
    const memberBase = path.posix.basename(memberPath);
    const ext = path.posix.extname(memberBase).toLowerCase();

    if (ext === '.zip') {
      const item = { memberPath, code: 'zip_nested_archive_forbidden', detail: '禁止嵌套 ZIP 压缩包，请解压后重新打包或单独上传' };
      failedMembers.push(item);
      members.push({ memberPath, status: 'failed', errorCode: item.code });
      continue;
    }
    if (BLOCKED_EXECUTABLE_EXTS.has(ext) || (ext && !SUPPORTED_MEMBER_EXTS.has(ext))) {
      const item = { memberPath, code: 'zip_unsupported_member', detail: `压缩包内不支持的成员类型 (${ext || 'unknown'})` };
      failedMembers.push(item);
      members.push({ memberPath, status: 'failed', errorCode: item.code });
      continue;
    }

    let memberBytes;
    try {
      memberBytes = inflateEntrySafe(rawBytes, entry, limits, tracker);
    } catch (err) {
      if (err?.code === 'zip_bomb_detected' || err?.code === 'zip_total_size_exceeded') {
        throw err;
      }
      const code = err?.code || 'zip_member_corrupted';
      failedMembers.push({ memberPath, code, detail: err?.message || code });
      members.push({ memberPath, status: 'failed', errorCode: code });
      continue;
    }

    // 二次检查内容魔数：防止改扩展名的嵌套通用 ZIP
    if (isZipMagic(memberBytes)) {
      let isNestedGenericZip = false;
      try {
        const innerEntries = readZipDirectoryStrict(memberBytes, limits);
        const innerNames = new Set(innerEntries.map((x) => x.name.replace(/\\/g, '/')));
        if (!innerNames.has('xl/workbook.xml')) isNestedGenericZip = true;
      } catch {
        isNestedGenericZip = true;
      }
      if (isNestedGenericZip) {
        const item = { memberPath, code: 'zip_nested_archive_forbidden', detail: '检测到伪装扩展名的嵌套压缩包' };
        failedMembers.push(item);
        members.push({ memberPath, status: 'failed', errorCode: item.code });
        continue;
      }
    }

    const memberSha = sha256Hex(memberBytes);
    if (seenContentSha.has(memberSha)) {
      const firstPath = seenContentSha.get(memberSha);
      duplicateMembers.push({ memberPath, duplicateOf: firstPath, contentSha256: memberSha, byteSize: memberBytes.length });
      members.push({ memberPath, contentSha256: memberSha, byteSize: memberBytes.length, status: 'duplicate', duplicateOf: firstPath });
      continue;
    }
    seenContentSha.set(memberSha, memberPath);

    if (typeof parseMember !== 'function') {
      members.push({ memberPath, contentSha256: memberSha, byteSize: memberBytes.length, status: 'extracted' });
      continue;
    }

    try {
      const parsed = await parseMember({
        memberPath,
        memberBase,
        memberBytes,
        material: {
          materialId: `${materialId}::${memberSha.slice(0, 12)}`,
          contentSha256: memberSha,
          filename: memberBase,
        },
      });
      const memberPlats = new Set();
      for (const s of (parsed.matchedSheets || [])) {
        if (s.platform) {
          memberPlats.add(s.platform);
          platformsFound.add(s.platform);
        }
        matchedSheets.push({
          ...s,
          sheetName: `${memberBase}#${s.sheetName || 'sheet'}`,
          archiveMemberPath: memberPath,
          memberContentSha256: memberSha,
        });
      }
      for (const r of (parsed.rows || [])) {
        if (r.sourceChannel) {
          memberPlats.add(r.sourceChannel);
          platformsFound.add(r.sourceChannel);
        }
        rows.push({
          ...r,
          materialId,
          materialCode: matCode,
          materialSha256,
          memberContentSha256: memberSha,
          archiveMemberPath: memberPath,
          sheetName: `${memberBase}#${r.sheetName || 'sheet'}`,
        });
      }
      for (const b of (parsed.balanceSnapshots || [])) {
        balanceSnapshots.push({
          ...b,
          materialId,
          materialCode: matCode,
          materialSha256,
          memberContentSha256: memberSha,
          archiveMemberPath: memberPath,
          sheetName: `${memberBase}#${b.sheetName || 'sheet'}`,
        });
      }
      for (const ex of (parsed.excludedRows || [])) {
        excludedRows.push({ ...ex, archiveMemberPath: memberPath, memberContentSha256: memberSha, sheetName: `${memberBase}#${ex.sheetName || 'sheet'}` });
      }
      for (const rev of (parsed.reviewRows || [])) {
        reviewRows.push({ ...rev, archiveMemberPath: memberPath, memberContentSha256: memberSha, sheetName: `${memberBase}#${rev.sheetName || 'sheet'}` });
      }
      for (const err of (parsed.errors || [])) {
        errors.push({ ...err, archiveMemberPath: memberPath, memberContentSha256: memberSha, sheetName: `${memberBase}#${err.sheetName || 'sheet'}` });
      }
      for (const h of (parsed.reviewHints || [])) {
        reviewHints.push({ ...h, archiveMemberPath: memberPath, memberContentSha256: memberSha, sheetName: `${memberBase}#${h.sheetName || 'sheet'}` });
      }
      for (const m of (parsed.ignoredMetaRows || [])) {
        ignoredMetaRows.push({ ...m, archiveMemberPath: memberPath });
      }

      const validRowPlats = [...new Set((parsed.rows || []).map((r) => r.sourceChannel).filter(Boolean))].sort();
      validStatementDigests.push(memberSha);
      members.push({
        memberPath,
        memberBase,
        contentSha256: memberSha,
        byteSize: memberBytes.length,
        container: parsed.container || ext.replace(/^\./, ''),
        platform: parsed.platform || (memberPlats.size === 1 ? [...memberPlats][0] : 'mixed'),
        validRowPlatforms: validRowPlats,
        rowCount: (parsed.rows || []).length,
        status: 'parsed',
      });
    } catch (err) {
      const code = err?.code || 'zip_member_parse_failed';
      failedMembers.push({ memberPath, code, detail: err?.message || code });
      members.push({ memberPath, memberBase, contentSha256: memberSha, byteSize: memberBytes.length, status: 'failed', errorCode: code });
    }
  }

  const partialFailure = failedMembers.length > 0;
  const platform = platformsFound.size === 1 ? [...platformsFound][0] : (platformsFound.size > 1 ? 'mixed' : 'unknown');

  return {
    parserVersion: ZIP_PARSER_VERSION,
    formatStatus: 'candidate_unverified_real_export',
    platform,
    container: 'zip',
    encoding: 'zip',
    partialFailure,
    materialId,
    materialCode: matCode,
    materialSha256,
    archiveManifest: {
      physicalAttachments: 1,
      totalMembers: fileEntries.length,
      validStatementMembers: validStatementDigests.length,
      distinctStatementDigests: validStatementDigests,
      duplicateMembers,
      failedMembers,
      totalUncompressedBytes: tracker.totalUncompressed,
      members,
    },
    matchedSheets,
    skippedSheets: [],
    ignoredMetaRows,
    rows,
    balanceSnapshots,
    excludedRows,
    reviewRows,
    errors,
    reviewHints,
    summary: {
      platform,
      container: 'zip',
      physicalAttachments: 1,
      totalMembers: fileEntries.length,
      validStatementMembers: validStatementDigests.length,
      duplicateMemberCount: duplicateMembers.length,
      failedMemberCount: failedMembers.length,
      partialFailure,
      rowCount: rows.length,
      balanceSnapshotCount: balanceSnapshots.length,
      excludedCount: excludedRows.length,
      reviewCount: reviewRows.length,
      errorCount: errors.length,
      reviewHintCount: reviewHints.length,
    },
  };
}
