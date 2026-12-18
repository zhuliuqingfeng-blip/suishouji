// Only the primary TIFF directory describes the photo. A thumbnail can have
// its own, different orientation. Keep every offset inside this APP1 segment.
function exifOrientation(segment: Buffer) {
  if (segment.length < 14 || segment.toString('latin1', 0, 6) !== 'Exif\0\0') return;
  const tiff = segment.subarray(6);
  const order = tiff.toString('latin1', 0, 2);
  if (order !== 'II' && order !== 'MM') return;
  const u16 = (at: number) => order === 'II' ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at);
  const u32 = (at: number) => order === 'II' ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at);
  if (u16(2) !== 42) return;
  const dir = u32(4);
  if (dir < 8 || dir + 2 > tiff.length) return;
  const count = u16(dir);
  for (let i = 0, at = dir + 2; i < count && at + 12 <= tiff.length; i++, at += 12) {
    if (u16(at) !== 0x112 || u16(at + 2) !== 3 || u32(at + 4) !== 1) continue;
    const orientation = u16(at + 8);
    if (orientation >= 1 && orientation <= 8) {
      return { orientation, byte: 6 + at + (order === 'II' ? 8 : 9) };
    }
  }
}

export function jpegInfo(bytes: Buffer) {
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8) return;
  let width = 0, height = 0, orientation = 1, orientationByte = -1, complete = false;
  for (let i = 2; i + 3 < bytes.length;) {
    if (bytes[i++] !== 0xff || bytes[i] === 0xff) continue;
    const marker = bytes[i++];
    if (marker === 0xd9) break;
    const size = bytes.readUInt16BE(i);
    if (size < 2 || i + size > bytes.length) break;
    if (marker === 0xda) {
      // A thumbnail in APP1 can contain its own end marker. Look only
      // after the primary scan header, allowing metadata after the EOI.
      complete = size >= 8 && bytes.indexOf(Buffer.from([0xff, 0xd9]), i + size + 1) >= 0;
      break;
    }
    if (marker === 0xe1 && orientationByte < 0) {
      const tag = exifOrientation(bytes.subarray(i + 2, i + size));
      if (tag) { orientation = tag.orientation; orientationByte = i + 2 + tag.byte; }
    }
    if (size >= 8 && marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      width = bytes.readUInt16BE(i + 5);
      height = bytes.readUInt16BE(i + 3);
    }
    i += size;
  }
  if (!width || !height) return;
  return { width: orientation >= 5 ? height : width, height: orientation >= 5 ? width : height, orientation, orientationByte, complete };
}

// Work in whole BGRA pixels. Orientations 5–8 transpose the axes.
export function orientPixels(bitmap: Buffer, width: number, height: number, orientation: number) {
  const source = new Uint32Array(bitmap.buffer, bitmap.byteOffset, bitmap.length / 4);
  const target = new Uint32Array(source.length);
  const transpose = orientation >= 5;
  const flipX = [2, 3, 7, 8].includes(orientation);
  const flipY = [3, 4, 6, 7].includes(orientation);
  let index = 0;
  for (let y = 0; y < height; y++) {
    const row = flipY ? height - 1 - y : y;
    for (let x = 0; x < width; x++) {
      const col = flipX ? width - 1 - x : x;
      target[transpose ? col * height + row : row * width + col] = source[index++];
    }
  }
  return Buffer.from(target.buffer);
}

// Decode only the private in-memory copy, one picture at a time. Neutralize
// the tag first so a decoder honoring EXIF cannot apply the rotation twice.
export async function orientedPng(bytes: Buffer, width: number, height: number) {
  const info = jpegInfo(bytes);
  if (!info?.complete || info.orientation < 2 || info.width !== width || info.height !== height ||
      width * height > 64_000_000) throw new Error('照片尺寸不支持或文件已变化，请检查图片或改用网页导出');
  bytes[info.orientationByte] = 1;
  const { nativeImage } = await import('electron');
  const image = nativeImage.createFromBuffer(bytes);
  const size = image.getSize();
  const bitmap = image.toBitmap();
  if (size.width !== (info.orientation >= 5 ? height : width) ||
      size.height !== (info.orientation >= 5 ? width : height) || bitmap.length !== width * height * 4)
    throw new Error('无法解码照片，请检查图片或改用网页导出');
  const pixels = orientPixels(bitmap, size.width, size.height, info.orientation);
  const png = nativeImage.createFromBitmap(pixels, { width, height }).toPNG();
  if (!png.length) throw new Error('照片方向校正失败，请检查图片或改用网页导出');
  return png;
}
