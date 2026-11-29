// Just enough zip to take one file out of the Lenovo stock package (1.3 GB) without reading all of it:
// the central directory sits at the end, so we read the tail, find the entry, and read only that
// entry's bytes. Works on any random-access source (File.slice in the browser, HTTP Range in tests).
// Supports stored and deflate entries and zip64.

import { crc32 } from './crc32.ts';

export interface RandomAccess {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

export interface ZipEntry {
  name: string;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  localHeaderOffset: number;
}

export class ZipError extends Error {}

const dv = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const u64 = (v: DataView, o: number) => Number(v.getBigUint64(o, true));

export function fileAccess(file: Blob): RandomAccess {
  return {
    size: file.size,
    read: async (offset, length) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()),
  };
}

export async function listZip(ra: RandomAccess): Promise<ZipEntry[]> {
  // End of central directory: 22 bytes + up to 64 KiB comment.
  const tailLen = Math.min(ra.size, 22 + 0xffff + 20);
  const tail = await ra.read(ra.size - tailLen, tailLen);
  const tv = dv(tail);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError('Not a zip file.');
  let count = tv.getUint16(eocd + 10, true);
  let cdSize = tv.getUint32(eocd + 12, true);
  let cdOffset = tv.getUint32(eocd + 16, true);
  if (cdOffset === 0xffffffff || cdSize === 0xffffffff || count === 0xffff) {
    // zip64: the locator sits right before the EOCD.
    const loc = eocd - 20;
    if (loc < 0 || tv.getUint32(loc, true) !== 0x07064b50) throw new ZipError('Broken zip64 directory.');
    const z64 = await ra.read(u64(tv, loc + 8), 56);
    const zv = dv(z64);
    if (zv.getUint32(0, true) !== 0x06064b50) throw new ZipError('Broken zip64 directory.');
    count = u64(zv, 32);
    cdSize = u64(zv, 40);
    cdOffset = u64(zv, 48);
  }
  const cd = await ra.read(cdOffset, cdSize);
  const v = dv(cd);
  const dec = new TextDecoder();
  const entries: ZipEntry[] = [];
  let o = 0;
  for (let i = 0; i < count; i++) {
    if (v.getUint32(o, true) !== 0x02014b50) throw new ZipError('Broken central directory.');
    const method = v.getUint16(o + 10, true);
    const crc = v.getUint32(o + 16, true);
    let compressedSize = v.getUint32(o + 20, true);
    let size = v.getUint32(o + 24, true);
    const nameLen = v.getUint16(o + 28, true);
    const extraLen = v.getUint16(o + 30, true);
    const commentLen = v.getUint16(o + 32, true);
    let localHeaderOffset = v.getUint32(o + 42, true);
    const name = dec.decode(cd.subarray(o + 46, o + 46 + nameLen));
    // zip64 extra field (0x0001): the 64-bit values, in this order, for the fields that are 0xffffffff.
    for (let e = o + 46 + nameLen; e < o + 46 + nameLen + extraLen; ) {
      const id = v.getUint16(e, true);
      const len = v.getUint16(e + 2, true);
      if (id === 0x0001) {
        let p = e + 4;
        if (size === 0xffffffff) { size = u64(v, p); p += 8; }
        if (compressedSize === 0xffffffff) { compressedSize = u64(v, p); p += 8; }
        if (localHeaderOffset === 0xffffffff) { localHeaderOffset = u64(v, p); p += 8; }
      }
      e += 4 + len;
    }
    entries.push({ name, method, crc, compressedSize, size, localHeaderOffset });
    o += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

export async function extract(ra: RandomAccess, e: ZipEntry, maxBytes = 64 << 20): Promise<Uint8Array> {
  if (e.size > maxBytes) throw new ZipError(`${e.name} is larger than expected.`);
  const lh = await ra.read(e.localHeaderOffset, 30);
  const lv = dv(lh);
  if (lv.getUint32(0, true) !== 0x04034b50) throw new ZipError('Broken local header.');
  const start = e.localHeaderOffset + 30 + lv.getUint16(26, true) + lv.getUint16(28, true);
  const raw = await ra.read(start, e.compressedSize);
  let out: Uint8Array;
  if (e.method === 0) out = raw;
  else if (e.method === 8) {
    const stream = new Blob([raw as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    out = new Uint8Array(await new Response(stream).arrayBuffer());
  } else throw new ZipError(`Unsupported zip compression (method ${e.method}).`);
  if (out.length !== e.size || crc32(out) !== e.crc) throw new ZipError(`${e.name} is damaged (size or CRC mismatch).`);
  return out;
}
