import zlib from 'node:zlib';

// Только нечересстрочные 8-битные RGB/RGBA от Page.captureScreenshot.
// Ограничение относится к распакованным данным, а не к размеру сжатого PNG.
const maxBytes = 256 * 1024 * 1024;

// Предиктор PNG для фильтра Paeth (слева, сверху и по диагонали).
function paeth(a, b, c) {
  const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

// Восстанавливаем строки на месте. Первый байт каждой строки — номер фильтра.
function decode(png, stride, height, channels) {
  const parts = [];
  for (let offset = 33; offset + 12 <= png.length;) {
    const size = png.readUInt32BE(offset);
    if (offset + size + 12 > png.length) throw new Error('BROWSER_SCREENSHOT: truncated PNG chunk');
    if (png.toString('latin1', offset + 4, offset + 8) === 'IDAT') parts.push(png.subarray(offset + 8, offset + 8 + size));
    offset += size + 12;
  }
  const raw = zlib.inflateSync(Buffer.concat(parts), { maxOutputLength: stride * height });
  if (raw.length !== stride * height) throw new Error('BROWSER_SCREENSHOT: incomplete PNG');
  for (let row = 0; row < raw.length; row += stride) {
    const filter = raw[row];
    if (!filter) continue;
    if (filter > 4) throw new Error('BROWSER_SCREENSHOT: invalid PNG filter');
    for (let i = row + 1; i < row + stride; i++) {
      const a = i > row + channels ? raw[i - channels] : 0;
      const b = row ? raw[i - stride] : 0;
      const c = row && i > row + channels ? raw[i - stride - channels] : 0;
      raw[i] += filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : paeth(a, b, c);
    }
  }
  return raw;
}

// Усредняем площадь покрытия, включая дробные края при DPR 1.5.
// Шаг исходной строки учитывает полосы прокрутки, но в выборку они не попадают.
function resize(raw, stride, channels, cropWidth, cropHeight, width, height) {
  const out = Buffer.alloc((width * channels + 1) * height);
  const dx = cropWidth / width, dy = cropHeight / height;
  let pos = 0;
  for (let y = 0; y < height; y++) {
    pos++; // Фильтр 0.
    const top = y * dy, bottom = Math.min((y + 1) * dy, cropHeight);
    for (let x = 0; x < width; x++) {
      const left = x * dx, right = Math.min((x + 1) * dx, cropWidth);
      let r = 0, g = 0, b = 0, alpha = 0;
      for (let sy = Math.floor(top); sy < bottom; sy++) {
        const vertical = Math.min(bottom, sy + 1) - Math.max(top, sy);
        for (let sx = Math.floor(left); sx < right; sx++) {
          const i = sy * stride + 1 + sx * channels;
          const weight = vertical * (Math.min(right, sx + 1) - Math.max(left, sx)) * (channels === 4 ? raw[i + 3] : 1);
          r += raw[i] * weight; g += raw[i + 1] * weight; b += raw[i + 2] * weight;
          alpha += weight;
        }
      }
      out[pos++] = Math.round(r / (alpha || 1));
      out[pos++] = Math.round(g / (alpha || 1));
      out[pos++] = Math.round(b / (alpha || 1));
      if (channels === 4) out[pos++] = Math.round(alpha / (dx * dy));
    }
  }
  return out;
}

// CRC32 считается по типу и данным блока. В Node 22.0–22.1 ещё нет zlib.crc32.
function chunk(type, data) {
  const block = Buffer.alloc(12 + data.length);
  block.writeUInt32BE(data.length);
  block.write(type, 4);
  data.copy(block, 8);
  const bytes = block.subarray(4, -4);
  const crc = zlib.crc32 ? zlib.crc32(bytes) : zlib.gzipSync(bytes, { level: 0 }).subarray(-8).readUInt32LE();
  block.writeUInt32BE(crc, block.length - 4);
  return block;
}

// CDP без clip уже возвращает видимую часть документа от pageX/pageY.
// Убираем полосы справа и снизу в физических пикселях и только затем меняем масштаб.
export function viewportPng(data, view, ratio, cssScale) {
  const png = Buffer.from(data, 'base64');
  if (png.length < 45 || png.readUInt32BE(0) !== 0x89504e47 || png[24] !== 8 || ![2, 6].includes(png[25]) || png[28])
    throw new Error('BROWSER_SCREENSHOT: unsupported PNG');
  const srcWidth = png.readUInt32BE(16), srcHeight = png.readUInt32BE(20);
  const width = Math.max(1, Math.round(view.clientWidth * cssScale));
  const height = Math.max(1, Math.round(view.clientHeight * cssScale));
  const pixelsPerCss = ratio * (view.scale || 1);
  const cropWidth = Math.min(srcWidth, Math.round(view.clientWidth * pixelsPerCss));
  const cropHeight = Math.min(srcHeight, Math.round(view.clientHeight * pixelsPerCss));
  if (width === srcWidth && height === srcHeight && cropWidth === width && cropHeight === height)
    return { base64: data, width, height };
  const channels = png[25] === 6 ? 4 : 3, stride = srcWidth * channels + 1;
  if (!(cropWidth > 0 && cropHeight > 0 && stride * srcHeight <= maxBytes && (width * channels + 1) * height <= maxBytes))
    throw new Error('BROWSER_SCREENSHOT: invalid viewport size');
  const raw = decode(png, stride, srcHeight, channels);
  const pixels = resize(raw, stride, channels, cropWidth, cropHeight, width, height);
  const header = png.subarray(16, 29);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4);
  const result = Buffer.concat([png.subarray(0, 8), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(pixels, { level: 3 })), png.subarray(-12)]);
  return { base64: result.toString('base64'), width, height };
}
