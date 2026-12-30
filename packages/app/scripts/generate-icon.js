const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

// Generates crisp WatchParty VLC-orange cone icon assets (256x256 PNG + ICO containing PNG)
// with zero external image dependencies.
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function renderIconRgba(size) {
  const rgba = Buffer.alloc(size * size * 4, 0);
  const s = size;
  const cx = s / 2;

  for (let y = 0; y < s; y += 1) {
    for (let x = 0; x < s; x += 1) {
      const idx = (y * s + x) * 4;
      // Rounded dark charcoal badge background
      const margin = s * 0.06;
      const rad = s * 0.22;
      const px = Math.max(margin + rad, Math.min(s - margin - rad, x));
      const py = Math.max(margin + rad, Math.min(s - margin - rad, y));
      const dist = Math.hypot(x - px, y - py);
      if (dist > rad) continue;

      // Subtle dark background gradient #23252b -> #15161a
      const t = y / s;
      let r = Math.round(37 - t * 14);
      let g = Math.round(39 - t * 14);
      let b = Math.round(45 - t * 15);
      let a = 255;

      // Cone base
      const inBase =
        y >= s * 0.72 &&
        y <= s * 0.83 &&
        Math.abs(x - cx) <= s * 0.34;
      // Smooth rounded cone body
      const topY = s * 0.17;
      const botY = s * 0.76;
      let inCone = false;
      if (y >= topY && y <= botY) {
        const p = (y - topY) / (botY - topY);
        const halfW = s * (0.045 + p * 0.23);
        if (Math.abs(x - cx) <= halfW) inCone = true;
      }

      if (inBase || inCone) {
        const inStripe1 = inCone && y >= s * 0.36 && y <= s * 0.45;
        const inStripe2 = inCone && y >= s * 0.56 && y <= s * 0.65;
        if (inStripe1 || inStripe2) {
          r = 244;
          g = 245;
          b = 247;
        } else {
          // VLC orange #ff8800 with slight right-side shade
          const shade = x > cx ? -16 : 0;
          r = 255;
          g = Math.max(0, 136 + shade);
          b = 0;
        }
      }

      // Soft anti-aliased edge on rounded background
      if (dist > rad - 1.5) {
        a = Math.max(0, Math.min(255, Math.round((rad - dist) / 1.5 * 255)));
      }

      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = a;
    }
  }
  return rgba;
}

function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (stride + 1)] = 0; // no filter
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function wrapPngAsIco(pngBuf) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // ICO type
  header.writeUInt16LE(1, 4); // 1 image

  const entry = Buffer.alloc(16);
  entry[0] = 0; // 0 => 256px
  entry[1] = 0; // 0 => 256px
  entry[2] = 0;
  entry[3] = 0;
  entry.writeUInt16LE(1, 4); // color planes
  entry.writeUInt16LE(32, 6); // bpp
  entry.writeUInt32LE(pngBuf.length, 8);
  entry.writeUInt32LE(6 + 16, 12); // offset

  return Buffer.concat([header, entry, pngBuf]);
}

const outDir = path.join(__dirname, '..', 'assets');
fs.mkdirSync(outDir, { recursive: true });
const png256 = encodePng(256, renderIconRgba(256));
fs.writeFileSync(path.join(outDir, 'icon.png'), png256);
fs.writeFileSync(path.join(outDir, 'icon.ico'), wrapPngAsIco(png256));
console.log(`Generated icon.png (${png256.length} bytes) and icon.ico in ${outDir}`);
