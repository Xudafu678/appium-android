/** Reads the dimensions from the first SOFn marker; null if not found. */
export function readJpegSize(buf: Buffer): {width: number; height: number} | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    return null;
  }
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) {
      return null;
    }
    // ITU-T T.81 §B.1.1.2 allows any number of 0xFF fill bytes before a marker
    while (i < buf.length && buf[i] === 0xff) {
      i++;
    }
    if (i >= buf.length) {
      return null;
    }
    const marker = buf[i++];
    // Standalone markers without a length field (TEM, RST0..RST7, SOI)
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue;
    }
    // EOI or SOS (start of entropy-coded scan data)
    if (marker === 0xd9 || marker === 0xda) {
      return null;
    }
    if (i + 2 > buf.length) {
      return null;
    }
    const segmentLength = buf.readUInt16BE(i);
    if (segmentLength < 2) {
      return null;
    }
    // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC)
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (segmentLength < 7 || i + 7 > buf.length) {
        return null;
      }
      return {height: buf.readUInt16BE(i + 3), width: buf.readUInt16BE(i + 5)};
    }
    i += segmentLength;
  }
  return null;
}
