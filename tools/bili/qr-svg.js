// 标准 Byte-mode ECC-L QR 码生成器（支持 Version 1–10，最大 271 字节，零外部依赖）
// 仅生成本地登录 SVG 展示，不访问任何第三方二维码 API。

const ECC_L_SPEC = [
  null,
  { ver: 1, size: 21, total: 26, data: 19, ecPerBlock: 7, g1: 1, d1: 19, g2: 0, d2: 0 },
  { ver: 2, size: 25, total: 44, data: 34, ecPerBlock: 10, g1: 1, d1: 34, g2: 0, d2: 0 },
  { ver: 3, size: 29, total: 70, data: 55, ecPerBlock: 15, g1: 1, d1: 55, g2: 0, d2: 0 },
  { ver: 4, size: 33, total: 100, data: 80, ecPerBlock: 20, g1: 1, d1: 80, g2: 0, d2: 0 },
  { ver: 5, size: 37, total: 134, data: 108, ecPerBlock: 26, g1: 1, d1: 108, g2: 0, d2: 0 },
  { ver: 6, size: 41, total: 172, data: 136, ecPerBlock: 18, g1: 2, d1: 68, g2: 0, d2: 0 },
  { ver: 7, size: 45, total: 196, data: 156, ecPerBlock: 20, g1: 2, d1: 78, g2: 0, d2: 0 },
  { ver: 8, size: 49, total: 242, data: 194, ecPerBlock: 24, g1: 2, d1: 97, g2: 0, d2: 0 },
  { ver: 9, size: 53, total: 292, data: 232, ecPerBlock: 30, g1: 2, d1: 116, g2: 0, d2: 0 },
  { ver: 10, size: 57, total: 346, data: 274, ecPerBlock: 18, g1: 2, d1: 68, g2: 2, d2: 69 },
];

const ALIGN_CENTERS = [
  [], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (const byte of data) {
    const factor = byte ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    for (let j = 0; j < ecLen; j += 1) {
      rem[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return Array.from(rem);
}

function encodeBytePayload(bytes, spec) {
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, spec.ver <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);

  const capBits = spec.data * 8;
  const term = Math.min(4, capBits - bits.length);
  for (let i = 0; i < term; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j += 1) val = (val << 1) | bits[i + j];
    codewords.push(val);
  }
  let padIdx = 0;
  while (codewords.length < spec.data) {
    codewords.push(padIdx % 2 === 0 ? 0xec : 0x11);
    padIdx += 1;
  }
  return codewords;
}

function interleaveBlocks(codewords, spec) {
  const blocks = [];
  const eccs = [];
  let offset = 0;
  for (let i = 0; i < spec.g1; i += 1) {
    const b = codewords.slice(offset, offset + spec.d1);
    offset += spec.d1;
    blocks.push(b);
    eccs.push(rsComputeEcc(b, spec.ecPerBlock));
  }
  for (let i = 0; i < spec.g2; i += 1) {
    const b = codewords.slice(offset, offset + spec.d2);
    offset += spec.d2;
    blocks.push(b);
    eccs.push(rsComputeEcc(b, spec.ecPerBlock));
  }
  const out = [];
  const maxD = Math.max(spec.d1, spec.d2);
  for (let col = 0; col < maxD; col += 1) {
    for (const b of blocks) if (col < b.length) out.push(b[col]);
  }
  for (let col = 0; col < spec.ecPerBlock; col += 1) {
    for (const e of eccs) out.push(e[col]);
  }
  return out;
}

function buildMatrix(spec) {
  const n = spec.size;
  const modules = Array.from({ length: n }, () => new Int8Array(n)); // 0/1
  const reserved = Array.from({ length: n }, () => new Uint8Array(n)); // 1=fixed

  const setFixed = (r, c, v) => {
    if (r >= 0 && r < n && c >= 0 && c < n) {
      modules[r][c] = v ? 1 : 0;
      reserved[r][c] = 1;
    }
  };

  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || r >= n || c < 0 || c >= n) continue;
        const isDark = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 && (
          dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
        );
        setFixed(r, c, isDark);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, n - 7);
  drawFinder(n - 7, 0);

  for (let i = 8; i < n - 8; i += 1) {
    setFixed(6, i, i % 2 === 0);
    setFixed(i, 6, i % 2 === 0);
  }

  const centers = ALIGN_CENTERS[spec.ver] || [];
  for (const r0 of centers) {
    for (const c0 of centers) {
      if (reserved[r0][c0]) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const isDark = Math.max(Math.abs(dr), Math.abs(dc)) === 2 || (dr === 0 && dc === 0);
          setFixed(r0 + dr, c0 + dc, isDark);
        }
      }
    }
  }

  // Dark module & reserve format info strips
  setFixed(n - 8, 8, true);
  for (let i = 0; i < 9; i += 1) {
    if (i !== 6) {
      reserved[8][i] = 1;
      reserved[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i += 1) {
    reserved[8][n - 1 - i] = 1;
    reserved[n - 1 - i][8] = 1;
  }
  if (spec.ver >= 7) {
    for (let i = 0; i < 6; i += 1) {
      for (let j = 0; j < 3; j += 1) {
        reserved[i][n - 11 + j] = 1;
        reserved[n - 11 + j][i] = 1;
      }
    }
  }
  return { n, modules, reserved };
}

function drawVersionInfo(spec, modules) {
  if (spec.ver < 7) return;
  let d = spec.ver;
  for (let i = 0; i < 12; i += 1) d = (d << 1) ^ ((d >>> 11) * 0x1f25);
  const bits = (spec.ver << 12) | d;
  const n = spec.size;
  for (let i = 0; i < 18; i += 1) {
    const bit = (bits >>> i) & 1;
    const r = Math.floor(i / 3);
    const c = n - 11 + (i % 3);
    modules[r][c] = bit;
    modules[c][r] = bit;
  }
}

function placeDataBits(mat, streamBytes) {
  const { n, modules, reserved } = mat;
  let bitIdx = 0;
  const totalBits = streamBytes.length * 8;
  let dir = -1;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < n; step += 1) {
      const r = dir === -1 ? (n - 1 - step) : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const c = right - dx;
        if (reserved[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (streamBytes[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        modules[r][c] = bit;
      }
    }
    dir = -dir;
  }
}

function formatBits(eccLevelBits, maskId) {
  const data = (eccLevelBits << 3) | maskId;
  let d = data;
  for (let i = 0; i < 10; i += 1) d = (d << 1) ^ ((d >>> 9) * 0x537);
  return ((data << 10) | d) ^ 0x5412;
}

function applyMaskAndFormat(mat, maskId) {
  const { n, modules, reserved } = mat;
  const masked = modules.map((row, r) => row.map((v, c) => {
    if (reserved[r][c]) return v;
    const cond = maskId === 0 ? ((r + c) % 2 === 0)
      : maskId === 1 ? (r % 2 === 0)
      : maskId === 2 ? (c % 3 === 0)
      : ((r + c) % 3 === 0);
    return cond ? (v ^ 1) : v;
  }));

  // ECC-L = 0b01
  const fmt = formatBits(0b01, maskId);
  for (let i = 0; i < 15; i += 1) {
    const bit = (fmt >>> i) & 1;
    if (i < 6) masked[i][8] = bit;
    else if (i < 8) masked[i + 1][8] = bit;
    else masked[n - 15 + i][8] = bit;

    if (i < 8) masked[8][n - 1 - i] = bit;
    else if (i < 9) masked[8][15 - i] = bit;
    else masked[8][14 - i] = bit;
  }
  return masked;
}

function penaltyScore(grid) {
  const n = grid.length;
  let score = 0;
  for (let r = 0; r < n; r += 1) {
    let run = 1;
    for (let c = 1; c < n; c += 1) {
      if (grid[r][c] === grid[r][c - 1]) run += 1;
      else { if (run >= 5) score += 3 + (run - 5); run = 1; }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  for (let c = 0; c < n; c += 1) {
    let run = 1;
    for (let r = 1; r < n; r += 1) {
      if (grid[r][c] === grid[r - 1][c]) run += 1;
      else { if (run >= 5) score += 3 + (run - 5); run = 1; }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  return score;
}

export function encodeQrMatrix(text) {
  const bytes = Array.from(Buffer.from(String(text || ''), 'utf8'));
  const spec = ECC_L_SPEC.slice(1).find((s) => bytes.length <= s.data - 3);
  if (!spec) throw new Error(`文本过长（${bytes.length} 字节），超过 QR v10-L 上限`);

  const codewords = encodeBytePayload(bytes, spec);
  const stream = interleaveBlocks(codewords, spec);
  const mat = buildMatrix(spec);
  drawVersionInfo(spec, mat.modules);
  placeDataBits(mat, stream);

  let best = null;
  let bestScore = Infinity;
  for (const maskId of [0, 1, 2, 3]) {
    const candidate = applyMaskAndFormat(mat, maskId);
    const sc = penaltyScore(candidate);
    if (sc < bestScore) {
      bestScore = sc;
      best = candidate;
    }
  }
  return { version: spec.ver, size: spec.size, matrix: best };
}

export function renderQrSvg(text, { margin = 3, modulePx = 6 } = {}) {
  const { version, size, matrix } = encodeQrMatrix(text);
  const dim = (size + margin * 2) * modulePx;
  const rects = [];
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (matrix[r][c]) {
        rects.push(`<rect x="${(c + margin) * modulePx}" y="${(r + margin) * modulePx}" width="${modulePx}" height="${modulePx}"/>`);
      }
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${dim}" height="${dim}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#ffffff"/><g fill="#0f172a">${rects.join('')}</g></svg>`;
  return { version, size, svg };
}
