'use strict';

const zlib = require('zlib');

/**
 * A small ZIP writer (and the matching reader used by the tests and the bundle import).
 *
 * The export is one archive of a few dozen small text files. Writing the ZIP container needs
 * the DEFLATE stream Node already ships (zlib) plus three fixed record layouts, so no archive
 * dependency is added. What is written: local file headers, a central directory and the end
 * record of the base format (PKWARE APPNOTE 4.3), method 8 (deflate) or 0 (stored), UTF-8 names
 * (general purpose bit 11), no encryption, no ZIP64 (the archive is refused above 4 GiB or
 * 65535 entries, far beyond what an export holds).
 */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** DOS date and time words of a Date (local fields are not used: the archive stores UTC). */
function dosStamp(date) {
  const y = Math.max(1980, date.getUTCFullYear());
  return {
    time: (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1),
    date: ((y - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate()
  };
}

const NAME_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

/**
 * Build a ZIP archive. `files`: [{ path, data }] with `data` a string (stored as UTF-8) or a
 * Buffer. Paths are relative, '/'-separated and restricted to letters, digits, '.', '_' and '-',
 * which rules out absolute paths and '..' by construction. Returns a Buffer.
 */
function createZip(files, { date = new Date() } = {}) {
  if (!Array.isArray(files) || files.length > 0xffff) throw new Error('zip: too many entries');
  const stamp = dosStamp(date);
  const seen = new Set();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    if (typeof f.path !== 'string' || !NAME_RE.test(f.path) || f.path.split('/').includes('..')) throw new Error(`zip: unsafe entry name ${JSON.stringify(f.path)}`);
    if (seen.has(f.path)) throw new Error(`zip: duplicate entry ${f.path}`);
    seen.add(f.path);
    const name = Buffer.from(f.path, 'utf8');
    const raw = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data), 'utf8');
    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    const stored = deflated.length >= raw.length;
    const body = stored ? raw : deflated;
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed: 2.0
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt16LE(stamp.time, 10);
    local.writeUInt16LE(stamp.date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4); // made by: 2.0, MS-DOS attributes
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt16LE(stored ? 0 : 8, 10);
    dir.writeUInt16LE(stamp.time, 12);
    dir.writeUInt16LE(stamp.date, 14);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(body.length, 20);
    dir.writeUInt32LE(raw.length, 24);
    dir.writeUInt16LE(name.length, 28);
    dir.writeUInt32LE(offset, 42);
    parts.push(local, name, body);
    central.push(dir, name);
    offset += local.length + name.length + body.length;
    if (offset > 0xffffffff) throw new Error('zip: archive larger than 4 GiB');
  }
  const dirBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dirBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dirBuf, end]);
}

/**
 * Read an archive written by createZip (or any plain deflate/stored ZIP without ZIP64 or
 * encryption): -> [{ path, data: Buffer }]. Sizes are bounded so a crafted archive cannot make the
 * server allocate without limit; entry names are checked like on write.
 */
function readZip(buf, { maxEntries = 2000, maxBytes = 64 * 1024 * 1024 } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('zip: not an archive');
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error('zip: end record not found');
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  if (count > maxEntries) throw new Error('zip: too many entries');
  const out = [];
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zip: bad central directory');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue; // directory entry
    if (flags & 1) throw new Error('zip: encrypted entries are not supported');
    if (!NAME_RE.test(name) || name.split('/').includes('..')) throw new Error(`zip: unsafe entry name ${JSON.stringify(name.slice(0, 80))}`);
    total += usize;
    if (total > maxBytes) throw new Error('zip: archive expands beyond the size limit');
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw new Error('zip: bad local header');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const body = buf.subarray(start, start + csize);
    let data;
    if (method === 0) data = Buffer.from(body);
    else if (method === 8) data = zlib.inflateRawSync(body, { maxOutputLength: Math.max(1, usize) });
    else throw new Error(`zip: unsupported compression method ${method}`);
    if (data.length !== usize || crc32(data) !== crc) throw new Error(`zip: ${name} is corrupt (size or CRC mismatch)`);
    out.push({ path: name, data });
  }
  return out;
}

module.exports = { createZip, readZip, crc32 };
