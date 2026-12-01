// Intrinsic size of an image file, so every <img> carries width and height (no layout shift).

/** @returns {{width: number, height: number}} */
export function imageSize(buf, name = 'image') {
  // PNG: 8-byte signature, then the IHDR chunk with width and height as big-endian uint32.
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47 && buf.toString('ascii', 12, 16) === 'IHDR') {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // GIF
  if (buf.length >= 10 && buf.toString('ascii', 0, 3) === 'GIF') {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  // JPEG: walk the segments to the first start-of-frame marker.
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) break;
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      }
      i += 2 + len;
    }
  }
  // SVG with width/height or a viewBox.
  const head = buf.toString('utf8', 0, Math.min(buf.length, 2048));
  if (/<svg[\s>]/.test(head)) {
    const w = /\swidth="([\d.]+)(?:px)?"/.exec(head);
    const h = /\sheight="([\d.]+)(?:px)?"/.exec(head);
    if (w && h) return { width: Math.round(+w[1]), height: Math.round(+h[1]) };
    const vb = /viewBox="[\d.-]+[\s,]+[\d.-]+[\s,]+([\d.]+)[\s,]+([\d.]+)"/.exec(head);
    if (vb) return { width: Math.round(+vb[1]), height: Math.round(+vb[2]) };
  }
  throw new Error(`${name}: cannot read the image size (PNG, GIF, JPEG and SVG with a size are supported)`);
}
