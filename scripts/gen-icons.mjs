// src/icons/*.png を生成する。依存パッケージなしで PNG を書き出す。
// 使い方: node scripts/gen-icons.mjs

import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'src', 'icons');

const BG = [0x1b, 0x1b, 0x25];
const BAR = [0xa3, 0x94, 0xff];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function encodePng(size, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;

  // 各行の先頭にフィルタ種別 0 を付ける
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 縦に積んだ 3 本のバー = Zen の縦タブ。 */
function render(size) {
  const ss = 4; // スーパーサンプリング
  const acc = new Float32Array(size * size * 4);

  const radius = size * 0.22;
  const barWidth = size * 0.115;
  const gap = size * 0.085;
  const bars = [0.58, 0.42, 0.28]; // 各バーの高さ（size 比）
  const totalWidth = barWidth * 3 + gap * 2;
  const startX = (size - totalWidth) / 2;

  const insideRounded = (x, y, r) => {
    const cx = Math.min(Math.max(x, r), size - r);
    const cy = Math.min(Math.max(y, r), size - r);
    const dx = x - cx;
    const dy = y - cy;
    return dx * dx + dy * dy <= r * r;
  };

  for (let sy = 0; sy < size * ss; sy += 1) {
    for (let sx = 0; sx < size * ss; sx += 1) {
      const x = (sx + 0.5) / ss;
      const y = (sy + 0.5) / ss;
      if (!insideRounded(x, y, radius)) continue;

      let color = BG;
      for (let i = 0; i < 3; i += 1) {
        const left = startX + i * (barWidth + gap);
        const right = left + barWidth;
        const height = size * bars[i];
        const top = (size + height) / 2 - height;
        if (x >= left && x <= right && y >= top) {
          color = BAR;
          break;
        }
      }

      const px = (Math.floor(sy / ss) * size + Math.floor(sx / ss)) * 4;
      acc[px] += color[0];
      acc[px + 1] += color[1];
      acc[px + 2] += color[2];
      acc[px + 3] += 255;
    }
  }

  const rgba = Buffer.alloc(size * size * 4);
  const samples = ss * ss;
  for (let i = 0; i < size * size; i += 1) {
    const alpha = acc[i * 4 + 3] / samples;
    if (alpha === 0) continue;
    // 平均は「塗られたサンプル数」で割る（縁の AA を正しく出す）
    const covered = acc[i * 4 + 3] / 255;
    rgba[i * 4] = Math.round(acc[i * 4] / covered);
    rgba[i * 4 + 1] = Math.round(acc[i * 4 + 1] / covered);
    rgba[i * 4 + 2] = Math.round(acc[i * 4 + 2] / covered);
    rgba[i * 4 + 3] = Math.round(alpha);
  }
  return rgba;
}

mkdirSync(outDir, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const file = join(outDir, `icon-${size}.png`);
  writeFileSync(file, encodePng(size, render(size)));
  console.log(`wrote ${file}`);
}
