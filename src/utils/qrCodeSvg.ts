/**
 * 纯本地零依赖 QR Code (ISO/IEC 18004, Level L, Byte Mode, Version 1–12) SVG Data URL 生成器。
 * 彻底消除对海外 api.qrserver.com 的运行时依赖，支持国内内网/离线环境直接扫码打开分享链接。
 */

interface QrVersionSpec {
  version: number;
  size: number;
  dataCodewords: number;
  ecCodewordsPerBlock: number;
  blocks: Array<{ count: number; dataCodewords: number }>;
  alignmentCenters: number[];
}

// Level L 纠错等级（支持最长约 367 UTF-8 字节，完全覆盖站内分享 URL）
const QR_VERSIONS_L: readonly QrVersionSpec[] = [
  { version: 1, size: 21, dataCodewords: 19, ecCodewordsPerBlock: 7, blocks: [{ count: 1, dataCodewords: 19 }], alignmentCenters: [] },
  { version: 2, size: 25, dataCodewords: 34, ecCodewordsPerBlock: 10, blocks: [{ count: 1, dataCodewords: 34 }], alignmentCenters: [6, 18] },
  { version: 3, size: 29, dataCodewords: 55, ecCodewordsPerBlock: 15, blocks: [{ count: 1, dataCodewords: 55 }], alignmentCenters: [6, 22] },
  { version: 4, size: 33, dataCodewords: 80, ecCodewordsPerBlock: 20, blocks: [{ count: 1, dataCodewords: 80 }], alignmentCenters: [6, 26] },
  { version: 5, size: 37, dataCodewords: 108, ecCodewordsPerBlock: 26, blocks: [{ count: 1, dataCodewords: 108 }], alignmentCenters: [6, 30] },
  { version: 6, size: 41, dataCodewords: 136, ecCodewordsPerBlock: 18, blocks: [{ count: 2, dataCodewords: 68 }], alignmentCenters: [6, 34] },
  { version: 7, size: 45, dataCodewords: 156, ecCodewordsPerBlock: 20, blocks: [{ count: 2, dataCodewords: 78 }], alignmentCenters: [6, 22, 38] },
  { version: 8, size: 49, dataCodewords: 194, ecCodewordsPerBlock: 24, blocks: [{ count: 2, dataCodewords: 97 }], alignmentCenters: [6, 24, 42] },
  { version: 9, size: 53, dataCodewords: 232, ecCodewordsPerBlock: 30, blocks: [{ count: 2, dataCodewords: 116 }], alignmentCenters: [6, 26, 46] },
  { version: 10, size: 57, dataCodewords: 274, ecCodewordsPerBlock: 18, blocks: [{ count: 2, dataCodewords: 68 }, { count: 2, dataCodewords: 69 }], alignmentCenters: [6, 28, 50] },
  { version: 11, size: 61, dataCodewords: 324, ecCodewordsPerBlock: 20, blocks: [{ count: 4, dataCodewords: 81 }], alignmentCenters: [6, 30, 54] },
  { version: 12, size: 65, dataCodewords: 370, ecCodewordsPerBlock: 24, blocks: [{ count: 2, dataCodewords: 92 }, { count: 2, dataCodewords: 93 }], alignmentCenters: [6, 32, 58] },
];

// GF(256) 对数与反对数表（本原多项式 x^8 + x^4 + x^3 + x^2 + 1 = 0x11D）
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let value = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = value;
    GF_LOG[value] = i;
    value <<= 1;
    if (value & 0x100) {
      value ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function buildRsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function computeRsRemainder(data: Uint8Array, ecLength: number): Uint8Array {
  const gen = buildRsGenerator(ecLength);
  const buffer = new Uint8Array(data.length + ecLength);
  buffer.set(data);
  for (let i = 0; i < data.length; i += 1) {
    const coef = buffer[i];
    if (coef !== 0) {
      for (let j = 1; j < gen.length; j += 1) {
        buffer[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return buffer.slice(data.length);
}

function selectVersion(byteLength: number): QrVersionSpec {
  for (const spec of QR_VERSIONS_L) {
    const countBits = spec.version <= 9 ? 8 : 16;
    const totalBits = 4 + countBits + byteLength * 8;
    if (Math.ceil(totalBits / 8) <= spec.dataCodewords) {
      return spec;
    }
  }
  return QR_VERSIONS_L[QR_VERSIONS_L.length - 1];
}

function encodeDataCodewords(bytes: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const countBits = spec.version <= 9 ? 8 : 16;
  const maxBytes = spec.dataCodewords - Math.ceil((4 + countBits) / 8);
  const payload = bytes.length > maxBytes ? bytes.slice(0, maxBytes) : bytes;

  const bits: number[] = [];
  const pushBits = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i -= 1) {
      bits.push((value >>> i) & 1);
    }
  };

  // Byte mode indicator (0100)
  pushBits(0b0100, 4);
  pushBits(payload.length, countBits);
  for (const byte of payload) {
    pushBits(byte, 8);
  }

  const maxBits = spec.dataCodewords * 8;
  const terminator = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < terminator; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = new Uint8Array(spec.dataCodewords);
  let cursor = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) {
      byte = (byte << 1) | bits[i + j];
    }
    codewords[cursor++] = byte;
  }

  let padToggle = true;
  while (cursor < spec.dataCodewords) {
    codewords[cursor++] = padToggle ? 0xec : 0x11;
    padToggle = !padToggle;
  }
  return codewords;
}

function interleaveCodewords(data: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;

  for (const group of spec.blocks) {
    for (let i = 0; i < group.count; i += 1) {
      const block = data.slice(offset, offset + group.dataCodewords);
      offset += group.dataCodewords;
      dataBlocks.push(block);
      ecBlocks.push(computeRsRemainder(block, spec.ecCodewordsPerBlock));
    }
  }

  const maxDataLen = Math.max(...dataBlocks.map(block => block.length));
  const totalLen = data.length + ecBlocks.length * spec.ecCodewordsPerBlock;
  const result = new Uint8Array(totalLen);
  let idx = 0;

  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) result[idx++] = block[i];
    }
  }
  for (let i = 0; i < spec.ecCodewordsPerBlock; i += 1) {
    for (const block of ecBlocks) {
      result[idx++] = block[i];
    }
  }
  return result;
}

function drawFinderPattern(matrix: number[][], reserved: boolean[][], top: number, left: number): void {
  const size = matrix.length;
  for (let dy = -1; dy <= 7; dy += 1) {
    for (let dx = -1; dx <= 7; dx += 1) {
      const y = top + dy;
      const x = left + dx;
      if (y < 0 || y >= size || x < 0 || x >= size) continue;
      const isBorder = dy === -1 || dy === 7 || dx === -1 || dx === 7;
      const isDark = !isBorder && (
        dy === 0 || dy === 6 || dx === 0 || dx === 6 || (dy >= 2 && dy <= 4 && dx >= 2 && dx <= 4)
      );
      matrix[y][x] = isDark ? 1 : 0;
      reserved[y][x] = true;
    }
  }
}

function drawAlignmentPattern(matrix: number[][], reserved: boolean[][], centerY: number, centerX: number): void {
  for (let dy = -2; dy <= 2; dy += 1) {
    for (let dx = -2; dx <= 2; dx += 1) {
      const y = centerY + dy;
      const x = centerX + dx;
      if (reserved[y][x]) return;
    }
  }
  for (let dy = -2; dy <= 2; dy += 1) {
    for (let dx = -2; dx <= 2; dx += 1) {
      const y = centerY + dy;
      const x = centerX + dx;
      const dist = Math.max(Math.abs(dy), Math.abs(dx));
      matrix[y][x] = dist === 0 || dist === 2 ? 1 : 0;
      reserved[y][x] = true;
    }
  }
}

function computeFormatBits(maskPattern: number): number {
  // Error correction Level L = 01 (2 bits), mask = 3 bits
  const data = (0b01 << 3) | (maskPattern & 0b111);
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= 0x1f25 << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function placeFormatBits(matrix: number[][], reserved: boolean[][], formatBits: number): void {
  const size = matrix.length;
  const getBit = (idx: number) => (formatBits >>> idx) & 1;

  for (let i = 0; i <= 5; i += 1) {
    matrix[8][i] = getBit(14 - i);
    reserved[8][i] = true;
  }
  matrix[8][7] = getBit(8);
  reserved[8][7] = true;
  matrix[8][8] = getBit(7);
  reserved[8][8] = true;
  matrix[7][8] = getBit(6);
  reserved[7][8] = true;
  for (let i = 0; i <= 5; i += 1) {
    matrix[5 - i][8] = getBit(5 - i);
    reserved[5 - i][8] = true;
  }

  for (let i = 0; i <= 7; i += 1) {
    matrix[8][size - 1 - i] = getBit(i);
    reserved[8][size - 1 - i] = true;
  }
  for (let i = 0; i <= 6; i += 1) {
    matrix[size - 7 + i][8] = getBit(14 - i);
    reserved[size - 7 + i][8] = true;
  }
  matrix[size - 8][8] = 1; // Dark module
  reserved[size - 8][8] = true;
}

function placeVersionBits(matrix: number[][], reserved: boolean[][], version: number): void {
  if (version < 7) return;
  const size = matrix.length;
  const bits = computeVersionBits(version);
  for (let i = 0; i < 18; i += 1) {
    const bit = (bits >>> i) & 1;
    const row = Math.floor(i / 3);
    const col = size - 11 + (i % 3);
    matrix[row][col] = bit;
    reserved[row][col] = true;
    matrix[col][row] = bit;
    reserved[col][row] = true;
  }
}

function applyMask(maskPattern: number, row: number, col: number): boolean {
  switch (maskPattern) {
    case 0: return (row + col) % 2 === 0;
    case 1: return row % 2 === 0;
    case 2: return col % 3 === 0;
    case 3: return (row + col) % 3 === 0;
    case 4: return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5: return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6: return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    default: return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
  }
}

function computePenalty(matrix: number[][]): number {
  const size = matrix.length;
  let penalty = 0;

  for (let r = 0; r < size; r += 1) {
    let runColor = matrix[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      if (matrix[r][c] === runColor) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = matrix[r][c];
        runLen = 1;
      }
    }
  }

  for (let c = 0; c < size; c += 1) {
    let runColor = matrix[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      if (matrix[r][c] === runColor) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = matrix[r][c];
        runLen = 1;
      }
    }
  }

  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = matrix[r][c];
      if (v === matrix[r][c + 1] && v === matrix[r + 1][c] && v === matrix[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  let darkCount = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      darkCount += matrix[r][c];
    }
  }
  const ratio = Math.abs((darkCount * 100) / (size * size) - 50);
  penalty += Math.floor(ratio / 5) * 10;
  return penalty;
}

export function buildQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  const spec = selectVersion(bytes.length);
  const dataCodewords = encodeDataCodewords(bytes, spec);
  const stream = interleaveCodewords(dataCodewords, spec);
  const size = spec.size;

  const baseMatrix = Array.from({ length: size }, () => Array<number>(size).fill(0));
  const reserved = Array.from({ length: size }, () => Array<boolean>(size).fill(false));

  drawFinderPattern(baseMatrix, reserved, 0, 0);
  drawFinderPattern(baseMatrix, reserved, 0, size - 7);
  drawFinderPattern(baseMatrix, reserved, size - 7, 0);

  for (let i = 8; i < size - 8; i += 1) {
    const bit = i % 2 === 0 ? 1 : 0;
    baseMatrix[6][i] = bit;
    reserved[6][i] = true;
    baseMatrix[i][6] = bit;
    reserved[i][6] = true;
  }

  for (const cy of spec.alignmentCenters) {
    for (const cx of spec.alignmentCenters) {
      drawAlignmentPattern(baseMatrix, reserved, cy, cx);
    }
  }

  // Reserve format & version areas before placing data bits
  placeFormatBits(baseMatrix, reserved, computeFormatBits(0));
  placeVersionBits(baseMatrix, reserved, spec.version);

  let bitIndex = 0;
  const totalBits = stream.length * 8;
  let upward = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1;
    for (let step = 0; step < size; step += 1) {
      const row = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const c = col - dx;
        if (reserved[row][c]) continue;
        let bit = 0;
        if (bitIndex < totalBits) {
          bit = (stream[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1;
          bitIndex += 1;
        }
        baseMatrix[row][c] = bit;
      }
    }
    upward = !upward;
  }

  let bestMask = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  let bestMatrix: number[][] = baseMatrix;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = baseMatrix.map((row, r) =>
      row.map((val, c) => (reserved[r][c] ? val : (applyMask(mask, r, c) ? val ^ 1 : val))),
    );
    placeFormatBits(candidate, reserved, computeFormatBits(mask));
    const score = computePenalty(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
      bestMatrix = candidate;
    }
  }

  placeFormatBits(bestMatrix, reserved, computeFormatBits(bestMask));
  return bestMatrix.map(row => row.map(cell => cell === 1));
}

export function generateQrCodeSvgDataUrl(text: string, size = 168, quietZone = 4): string {
  const normalized = text.trim();
  if (!normalized) return '';
  const matrix = buildQrMatrix(normalized);
  const dimension = matrix.length + quietZone * 2;
  const rects: string[] = [];

  for (let r = 0; r < matrix.length; r += 1) {
    let runStart = -1;
    for (let c = 0; c <= matrix.length; c += 1) {
      const isDark = c < matrix.length && matrix[r][c];
      if (isDark && runStart === -1) {
        runStart = c;
      } else if (!isDark && runStart !== -1) {
        rects.push(`M${runStart + quietZone},${r + quietZone}h${c - runStart}v1h-${c - runStart}z`);
        runStart = -1;
      }
    }
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${dimension} ${dimension}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#ffffff"/><path fill="#0f172a" d="${rects.join('')}"/></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
