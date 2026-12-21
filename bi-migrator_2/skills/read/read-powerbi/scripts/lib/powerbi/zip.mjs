// Minimal zip reader (store + deflate) for .twbx / .tdsx / .pbit / .pbix packages. No deps.
// Canonical copy: shared/lib/powerbi/ (vendored into every *-to-powerbi / powerbi-to-* plugin).
import { inflateRawSync } from 'node:zlib';

export function readZip(buf) {
  // locate End Of Central Directory record
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip archive (no end-of-central-directory record)');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let k = 0; k < count; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('corrupt zip central directory');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    entries.set(name, () => {
      const lNameLen = buf.readUInt16LE(local + 26);
      const lExtraLen = buf.readUInt16LE(local + 28);
      const start = local + 30 + lNameLen + lExtraLen;
      const data = buf.subarray(start, start + csize);
      if (method === 0) return Buffer.from(data);
      if (method === 8) return inflateRawSync(data);
      throw new Error(`unsupported zip compression method ${method} for ${name}`);
    });
  }
  return entries;
}

export const isZip = (buf) => buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50;

// Return the .twb (or .tds) XML text from a .twb/.twbx/.tds/.tdsx buffer.
export function workbookXmlFromBuffer(buf) {
  if (!isZip(buf)) return buf.toString('utf8');
  const entries = readZip(buf);
  const names = [...entries.keys()].filter((n) => !n.includes('/') || !n.startsWith('Data/'));
  const pick = names.find((n) => /\.twb$/i.test(n)) || names.find((n) => /\.tds$/i.test(n));
  if (!pick) throw new Error('package contains no .twb or .tds');
  return entries.get(pick)().toString('utf8');
}
