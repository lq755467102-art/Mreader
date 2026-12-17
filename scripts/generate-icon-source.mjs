import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const buildDir = path.join(rootDir, 'build');
fs.mkdirSync(buildDir, { recursive: true });

// CRC32 table for PNG chunks
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function distToSegment(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const c1 = vx * wx + vy * wy;
  if (c1 <= 0) return Math.hypot(px - ax, py - ay);
  const c2 = vx * vx + vy * vy;
  if (c2 <= c1) return Math.hypot(px - bx, py - by);
  const t = c1 / c2;
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

function roundedRectSdf(x, y, cx, cy, hw, hh, r) {
  const qx = Math.abs(x - cx) - hw + r;
  const qy = Math.abs(y - cy) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function blendPixel(rgba, idx, r, g, b, a) {
  if (a <= 0) return;
  const srcA = clamp(a, 0, 1);
  const dstA = rgba[idx + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) return;
  rgba[idx] = Math.round((r * srcA + rgba[idx] * dstA * (1 - srcA)) / outA);
  rgba[idx + 1] = Math.round((g * srcA + rgba[idx + 1] * dstA * (1 - srcA)) / outA);
  rgba[idx + 2] = Math.round((b * srcA + rgba[idx + 2] * dstA * (1 - srcA)) / outA);
  rgba[idx + 3] = Math.round(outA * 255);
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const pxScale = 1 / size;
  const aa = 1.6 * pxScale;

  for (let py = 0; py < size; py++) {
    const ny = (py + 0.5) / size;
    for (let px = 0; px < size; px++) {
      const nx = (px + 0.5) / size;
      const idx = (py * size + px) * 4;

      // Outer rounded squircle container
      const bgSdf = roundedRectSdf(nx, ny, 0.5, 0.5, 0.435, 0.435, 0.19);
      const bgAlpha = 1 - smoothstep(-aa, aa, bgSdf);
      if (bgAlpha <= 0) continue;

      // Deep indigo -> slate-blue -> vibrant cyan gradient
      const g = clamp(nx * 0.55 + ny * 0.65 - 0.1, 0, 1);
      const rad = Math.hypot(nx - 0.25, ny - 0.2);
      const highlight = clamp(1 - rad * 1.15, 0, 1) * 0.25;

      const br = clamp(Math.round(28 + 26 * (1 - g) + 18 * g + highlight * 90), 0, 255);
      const bg = clamp(Math.round(52 + 56 * (1 - g) + 115 * g + highlight * 75), 0, 255);
      const bb = clamp(Math.round(138 + 90 * (1 - g) + 46 * g + highlight * 65), 0, 255);

      blendPixel(rgba, idx, br, bg, bb, bgAlpha);

      // Subtle inner glass highlight ring
      const ringSdf = Math.abs(bgSdf + 0.012) - 0.004;
      const ringAlpha = (1 - smoothstep(-aa, aa, ringSdf)) * 0.22 * bgAlpha;
      if (ringAlpha > 0.001) {
        blendPixel(rgba, idx, 255, 255, 255, ringAlpha);
      }

      // Soft document page silhouette inside
      const pageSdf = roundedRectSdf(nx, ny, 0.5, 0.51, 0.275, 0.305, 0.055);
      const pageAlpha = (1 - smoothstep(-aa, aa, pageSdf)) * 0.14 * bgAlpha;
      if (pageAlpha > 0.001) {
        blendPixel(rgba, idx, 255, 255, 255, pageAlpha);
      }

      // Bold geometric "M" monogram with crisp strokes
      const stroke = 0.056;
      const d1 = distToSegment(nx, ny, 0.26, 0.69, 0.26, 0.31);
      const d2 = distToSegment(nx, ny, 0.26, 0.31, 0.47, 0.54);
      const d3 = distToSegment(nx, ny, 0.47, 0.54, 0.68, 0.31);
      const d4 = distToSegment(nx, ny, 0.68, 0.31, 0.68, 0.69);
      const dM = Math.min(d1, d2, d3, d4) - stroke * 0.5;
      const mAlpha = (1 - smoothstep(-aa, aa, dM)) * bgAlpha;
      if (mAlpha > 0.001) {
        blendPixel(rgba, idx, 255, 255, 255, mAlpha);
      }

      // Emerald-mint reading accent dot / cursor bar at bottom-right
      const dBar = distToSegment(nx, ny, 0.775, 0.53, 0.775, 0.69) - 0.029;
      const barAlpha = (1 - smoothstep(-aa, aa, dBar)) * bgAlpha;
      if (barAlpha > 0.001) {
        blendPixel(rgba, idx, 74, 222, 128, barAlpha);
      }

      // Subtle top page line accent
      const dTopDot = Math.hypot(nx - 0.775, ny - 0.38) - 0.032;
      const dotAlpha = (1 - smoothstep(-aa, aa, dTopDot)) * bgAlpha;
      if (dotAlpha > 0.001) {
        blendPixel(rgba, idx, 125, 211, 252, dotAlpha);
      }
    }
  }
  return rgba;
}

const size = 1024;
const rgba = renderIcon(size);
const png = encodePng(size, size, rgba);
const outPath = path.join(buildDir, 'icon-source.png');
fs.writeFileSync(outPath, png);
console.log(`Generated ${outPath} (${png.length} bytes, ${size}x${size})`);
