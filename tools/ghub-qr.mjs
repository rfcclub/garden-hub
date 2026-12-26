// ghub-qr - a small QR Code encoder for the pairing payload (#236).
//
// A desktop or mobile client pairs by scanning a QR code the hub shows. The
// payload is the single-use code and, when the hub knows its own address, that
// address (`ghub:pair:XXXX-XXXX-XXXX@https://hub.example`). This encoder covers
// QR versions 2 to 5, error correction level L, byte mode, one Reed-Solomon
// block each (up to 106 bytes). The smallest version that fits is used. Anything
// longer is refused rather than silently truncated, and the caller falls back to
// showing the text itself.
//
// No dependency: the matrix is computed here and rendered as an inline SVG on
// the server, so the page needs no script and the CSP needs no exception.
//
// Reference: ISO/IEC 18004. The module layout, mask formulas and format-bit
// placement follow the standard; the tests re-derive the format information and
// check the Reed-Solomon codewords against the generator polynomial.

// Versions 2 to 5 at error correction level L: one block, one alignment pattern
// (centred at 4 * version + 10), no version information.
const VERSIONS = [
  { version: 2, dataCodewords: 34, ecCodewords: 10 },
  { version: 3, dataCodewords: 55, ecCodewords: 15 },
  { version: 4, dataCodewords: 80, ecCodewords: 20 },
  { version: 5, dataCodewords: 108, ecCodewords: 26 },
];
const sizeOf = (spec) => 17 + 4 * spec.version;
const maxBytesOf = (spec) => spec.dataCodewords - 2; // 4-bit mode + 8-bit length
const EC_CODEWORDS = 10;
export const QR_MAX_BYTES = maxBytesOf(VERSIONS[VERSIONS.length - 1]);

function specFor(text) {
  const length = Buffer.byteLength(text, 'utf8');
  return VERSIONS.find((spec) => length <= maxBytesOf(spec)) ?? null;
}
// Error correction level L has format bits 01.
const EC_LEVEL_L = 1;

// GF(256) with the QR primitive polynomial x^8 + x^4 + x^3 + x^2 + 1.
function gfMultiply(a, b) {
  let result = 0;
  for (let i = 7; i >= 0; i--) {
    result = (result << 1) ^ ((result >>> 7) * 0x11d);
    result ^= ((b >>> i) & 1) * a;
  }
  return result & 0xff;
}

// Generator polynomial of the given degree, highest coefficient first (leading 1 omitted).
function generatorPolynomial(degree) {
  let poly = [1];
  let root = 1; // 2^i in GF(256)
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMultiply(poly[j], root);
    }
    poly = next;
    root = gfMultiply(root, 2);
  }
  return poly;
}

export function reedSolomonRemainder(data, degree = EC_CODEWORDS) {
  const generator = generatorPolynomial(degree);
  const remainder = new Array(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ remainder[0];
    remainder.shift();
    remainder.push(0);
    for (let i = 0; i < degree; i++) {
      remainder[i] ^= gfMultiply(generator[i + 1], factor);
    }
  }
  return remainder;
}

function encodeCodewords(text, spec) {
  const { dataCodewords: DATA_CODEWORDS, ecCodewords } = spec;
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length > maxBytesOf(spec)) return null;
  const bits = [];
  const push = (value, length) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  push(0b0100, 4); // byte mode
  push(bytes.length, 8);
  for (const byte of bytes) push(byte, 8);
  // Terminator, then pad to a byte boundary, then the two pad codewords.
  for (let i = 0; i < 4 && bits.length < DATA_CODEWORDS * 8; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    data.push(byte);
  }
  for (let pad = 0xec; data.length < DATA_CODEWORDS; pad ^= 0xec ^ 0x11) data.push(pad);
  const ec = reedSolomonRemainder(data, ecCodewords);
  return [...data, ...ec];
}

const MASK_FUNCTIONS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x, y) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => ((((x * y) % 2) + ((x * y) % 3)) % 2) === 0,
  (x, y) => ((((x + y) % 2) + ((x * y) % 3)) % 2) === 0,
];

// Format information: 5 data bits (EC level + mask) with a BCH(15,5) check,
// XORed with the standard 0x5412 mask. Exported so a test can decode it back.
export function formatBits(mask) {
  const data = (EC_LEVEL_L << 3) | mask;
  let remainder = data;
  for (let i = 0; i < 10; i++) remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
  return (((data << 10) | remainder) ^ 0x5412) & 0x7fff;
}

function buildMatrix(text, mask, spec) {
  const SIZE = sizeOf(spec);
  const TOTAL_CODEWORDS = spec.dataCodewords + spec.ecCodewords;
  const matrix = Array.from({ length: SIZE }, () => new Array(SIZE).fill(false));
  const isFunction = Array.from({ length: SIZE }, () => new Array(SIZE).fill(false));
  const set = (x, y, dark) => {
    matrix[y][x] = dark;
    isFunction[y][x] = true;
  };

  // Finder patterns with their separators.
  const drawFinder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) continue;
        const distance = Math.max(Math.abs(dx), Math.abs(dy));
        set(x, y, distance !== 2 && distance !== 4);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(SIZE - 4, 3);
  drawFinder(3, SIZE - 4);

  // Timing patterns.
  for (let i = 8; i < SIZE - 8; i++) {
    set(i, 6, i % 2 === 0);
    set(6, i, i % 2 === 0);
  }

  // The single alignment pattern of versions 2 to 5, centred at (c, c).
  const centre = SIZE - 7;
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      set(centre + dx, centre + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }

  // Format information: bit i (LSB first) down column 8, then across row 8.
  const bits = formatBits(mask);
  const bit = (i) => ((bits >>> i) & 1) === 1;
  for (let i = 0; i < 15; i++) {
    if (i < 6) set(8, i, bit(i));
    else if (i < 8) set(8, i + 1, bit(i));
    else set(8, SIZE - 15 + i, bit(i));
  }
  for (let i = 0; i < 15; i++) {
    if (i < 8) set(SIZE - i - 1, 8, bit(i));
    else if (i === 8) set(7, 8, bit(i));
    else set(15 - i - 1, 8, bit(i));
  }
  set(8, SIZE - 8, true); // always-dark module

  // Data modules, two columns at a time, zigzagging. Column 6 is the timing pattern.
  const codewords = encodeCodewords(text, spec);
  const bitAt = (index) => ((codewords[index >>> 3] >>> (7 - (index & 7))) & 1) === 1;
  let placed = 0;
  for (let right = SIZE - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vertical = 0; vertical < SIZE; vertical++) {
      for (let offset = 0; offset < 2; offset++) {
        const x = right - offset;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? SIZE - 1 - vertical : vertical;
        if (isFunction[y][x]) continue;
        let dark = false;
        if (placed < TOTAL_CODEWORDS * 8) dark = bitAt(placed);
        placed += 1;
        if (MASK_FUNCTIONS[mask](x, y)) dark = !dark;
        matrix[y][x] = dark;
      }
    }
  }
  return matrix;
}

// Penalty score from the standard: runs, 2x2 blocks, and the dark-module balance.
function penalty(matrix) {
  const SIZE = matrix.length;
  let score = 0;
  for (let y = 0; y < SIZE; y++) {
    let runColor = matrix[y][0];
    let runLength = 1;
    for (let x = 1; x < SIZE; x++) {
      if (matrix[y][x] === runColor) {
        runLength += 1;
      } else {
        if (runLength >= 5) score += runLength - 2;
        runColor = matrix[y][x];
        runLength = 1;
      }
    }
    if (runLength >= 5) score += runLength - 2;
  }
  for (let x = 0; x < SIZE; x++) {
    let runColor = matrix[0][x];
    let runLength = 1;
    for (let y = 1; y < SIZE; y++) {
      if (matrix[y][x] === runColor) {
        runLength += 1;
      } else {
        if (runLength >= 5) score += runLength - 2;
        runColor = matrix[y][x];
        runLength = 1;
      }
    }
    if (runLength >= 5) score += runLength - 2;
  }
  for (let y = 0; y < SIZE - 1; y++) {
    for (let x = 0; x < SIZE - 1; x++) {
      const color = matrix[y][x];
      if (color === matrix[y][x + 1] && color === matrix[y + 1][x] && color === matrix[y + 1][x + 1]) score += 3;
    }
  }
  let dark = 0;
  for (const row of matrix) for (const cell of row) if (cell) dark += 1;
  const percent = (dark * 100) / (SIZE * SIZE);
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;
  return score;
}

/**
 * The QR matrix for a pairing payload, or null when the payload is too long for
 * the largest shape this encoder covers. `true` is a dark module.
 */
function bestMask(text, spec) {
  let best = null;
  for (let mask = 0; mask < 8; mask++) {
    const matrix = buildMatrix(text, mask, spec);
    const score = penalty(matrix);
    if (best === null || score < best.score) best = { matrix, mask, score };
  }
  return best;
}

/**
 * The QR matrix for a pairing payload, or null when the payload is too long for
 * the largest shape this encoder covers. `true` is a dark module.
 */
export function qrMatrix(text, forcedMask = null) {
  if (typeof text !== 'string' || text === '') return null;
  const spec = specFor(text);
  if (spec === null) return null;
  if (Number.isInteger(forcedMask) && forcedMask >= 0 && forcedMask < 8) return buildMatrix(text, forcedMask, spec);
  return bestMask(text, spec).matrix;
}

export function qrMaskOf(text) {
  if (typeof text !== 'string' || text === '') return null;
  const spec = specFor(text);
  if (spec === null) return null;
  return bestMask(text, spec).mask;
}

/**
 * An inline SVG of the QR code, or null when the payload does not fit.
 * `dark` and `light` are CSS colours; the SVG carries no script and no external
 * reference, so it renders under the dashboard's own CSP.
 */
export function qrSvg(text, { dark = '#0b0f14', light = '#ffffff', quietZone = 4, label = 'Pairing QR code' } = {}) {
  const matrix = qrMatrix(text);
  if (matrix === null) return null;
  const SIZE = matrix.length;
  const dimension = SIZE + quietZone * 2;
  let path = '';
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      if (matrix[y][x]) path += `M${x + quietZone},${y + quietZone}h1v1h-1z`;
    }
  }
  const safeLabel = String(label).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dimension} ${dimension}" width="220" height="220" role="img" aria-label="${safeLabel}" shape-rendering="crispEdges">`
    + `<rect width="${dimension}" height="${dimension}" fill="${light}"/>`
    + `<path d="${path}" fill="${dark}"/></svg>`;
}
