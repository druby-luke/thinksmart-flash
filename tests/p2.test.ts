// P2: sparse expansion + streaming hashes.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SparseError, SparseExpander } from '../src/image/sparse.ts';
import { deviceBytes, hashBytes, type ByteSource } from '../src/image/stream.ts';

const FLASH = join(homedir(), 'Projects/lenovothinksmart-android-update-ai/flash');
const which = (c: string) => { try { execFileSync('which', [c], { stdio: 'ignore' }); return true; } catch { return false; } };

// ---- a sparse writer for tests ---------------------------------------------------------------------

type Chunk = { raw: Uint8Array } | { fill: number; blocks: number } | { skip: number } | { crc: number };

function makeSparse(chunks: Chunk[], bs = 4096, extraHeader = 0): Uint8Array {
  const parts: Buffer[] = [];
  let blocks = 0;
  for (const c of chunks) {
    const h = Buffer.alloc(12 + extraHeader);
    if ('raw' in c) { h.writeUInt16LE(0xcac1, 0); h.writeUInt32LE(c.raw.length / bs, 4); h.writeUInt32LE(12 + extraHeader + c.raw.length, 8); parts.push(h, Buffer.from(c.raw)); blocks += c.raw.length / bs; }
    else if ('fill' in c) { h.writeUInt16LE(0xcac2, 0); h.writeUInt32LE(c.blocks, 4); h.writeUInt32LE(16 + extraHeader, 8); const v = Buffer.alloc(4); v.writeUInt32LE(c.fill, 0); parts.push(h, v); blocks += c.blocks; }
    else if ('skip' in c) { h.writeUInt16LE(0xcac3, 0); h.writeUInt32LE(c.skip, 4); h.writeUInt32LE(12 + extraHeader, 8); parts.push(h); blocks += c.skip; }
    else { h.writeUInt16LE(0xcac4, 0); h.writeUInt32LE(16 + extraHeader, 8); const v = Buffer.alloc(4); v.writeUInt32LE(c.crc, 0); parts.push(h, v); }
  }
  const fh = Buffer.alloc(28);
  fh.writeUInt32LE(0xed26ff3a, 0); fh.writeUInt16LE(1, 4); fh.writeUInt16LE(0, 6); fh.writeUInt16LE(28, 8); fh.writeUInt16LE(12 + extraHeader, 10);
  fh.writeUInt32LE(bs, 12); fh.writeUInt32LE(blocks, 16); fh.writeUInt32LE(chunks.length, 20);
  return new Uint8Array(Buffer.concat([fh, ...parts]));
}

function expected(chunks: Chunk[], bs = 4096): Uint8Array {
  const parts: Buffer[] = [];
  for (const c of chunks) {
    if ('raw' in c) parts.push(Buffer.from(c.raw));
    else if ('fill' in c) { const b = Buffer.alloc(c.blocks * bs); for (let i = 0; i < b.length; i += 4) b.writeUInt32LE(c.fill, i); parts.push(b); }
    else if ('skip' in c) parts.push(Buffer.alloc(c.skip * bs));
  }
  return new Uint8Array(Buffer.concat(parts));
}

function expandAll(input: Uint8Array, step: number): Uint8Array {
  const ex = new SparseExpander();
  const out: Buffer[] = [];
  for (let o = 0; o < input.length; o += step) for (const p of ex.push(input.subarray(o, o + step))) out.push(Buffer.from(p));
  ex.finish();
  return new Uint8Array(Buffer.concat(out));
}

async function* fromFile(path: string): ByteSource {
  for await (const c of createReadStream(path, { highWaterMark: 4 << 20 })) yield new Uint8Array(c as Buffer);
}

const raw = (blocks: number, seed: number) => new Uint8Array(blocks * 4096).map((_, i) => (i * seed + 7) & 0xff);

describe('sparse expander', () => {
  const chunks: Chunk[] = [{ raw: raw(3, 5) }, { skip: 300 }, { fill: 0xdeadbeef, blocks: 260 }, { crc: 0x1234 }, { raw: raw(1, 11) }, { skip: 1 }];
  const want = expected(chunks);

  for (const step of [1, 7, 4096, 1 << 20, 1 << 30]) {
    it(`expands every chunk type, input in pieces of ${step} bytes`, () => {
      const img = makeSparse(chunks);
      if (step === 1) {
        // 1-byte steps over 16 KiB of raw data are slow-ish; still worth it for the header-straddling paths.
        expect(createHash('sha256').update(expandAll(img, step)).digest('hex')).toBe(createHash('sha256').update(want).digest('hex'));
      } else expect(expandAll(img, step)).toEqual(want);
    });
  }

  it('honours larger chunk headers', () => {
    expect(expandAll(makeSparse(chunks, 4096, 8), 4096)).toEqual(want);
  });

  it('passes raw (non-sparse) images through unchanged', async () => {
    const data = raw(2, 3);
    async function* src() { yield data.subarray(0, 100); yield data.subarray(100); }
    const r = await hashBytes(deviceBytes(src()));
    expect(r).toEqual({ bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') });
  });

  it('refuses a truncated image', () => {
    const img = makeSparse(chunks);
    expect(() => expandAll(img.subarray(0, img.length - 10), 4096)).toThrow(SparseError);
  });

  it('refuses a damaged chunk header', () => {
    const img = makeSparse(chunks);
    img[28] = 0x99; // first chunk type
    expect(() => expandAll(img, 4096)).toThrow(/Unknown sparse chunk type/);
  });

  it('refuses a wrong size field', () => {
    const img = makeSparse(chunks);
    img[28 + 8] = img[28 + 8]! + 1; // first chunk total_sz
    expect(() => expandAll(img, 4096)).toThrow(/wrong size field/);
  });
});

describe.runIf(which('img2simg') && which('simg2img'))('against libsparse (img2simg / simg2img)', () => {
  it('our expansion equals simg2img byte for byte', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p2-'));
    try {
      // Zeros, a fill pattern and random data, so img2simg emits DONT_CARE, FILL and RAW chunks.
      const img = Buffer.alloc(8 << 20);
      img.fill(0xab, 1 << 20, 3 << 20);
      for (let i = 5 << 20; i < (6 << 20); i++) img[i] = (i * 2654435761) >>> 24;
      writeFileSync(join(dir, 'in.img'), img);
      execFileSync('img2simg', [join(dir, 'in.img'), join(dir, 'in.simg')]);
      execFileSync('simg2img', [join(dir, 'in.simg'), join(dir, 'out.img')]);
      const ours = await hashBytes(deviceBytes(fromFile(join(dir, 'in.simg'))));
      const theirs = createHash('sha256').update(readFileSync(join(dir, 'out.img'))).digest('hex');
      expect(ours.sha256).toBe(theirs);
      expect(ours.sha256).toBe(createHash('sha256').update(img).digest('hex'));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

// Acceptance (PLAN.md P2): every wipe image in flash/*-clean reproduces its EXPANDED.tsv line.
const cleanSets = existsSync(FLASH) ? readdirSync(FLASH).filter((d) => d.startsWith('flash-images-') && d.endsWith('-clean') && existsSync(join(FLASH, d, 'EXPANDED.tsv'))) : [];

describe.runIf(cleanSets.length > 0)('golden: flash/*-clean wipe images vs EXPANDED.tsv', () => {
  for (const set of cleanSets) {
    for (const line of readFileSync(join(FLASH, set, 'EXPANDED.tsv'), 'utf8').trim().split('\n')) {
      const [name, bytes, sha] = line.split('\t');
      it(`${set}/${name}`, async () => {
        // node:crypto for speed here (4 GB of userdata); the expansion is the code under test.
        const h = createHash('sha256');
        let n = 0;
        let header: { expandedBytes: number } | null = null;
        for await (const c of deviceBytes(fromFile(join(FLASH, set, name!)), (hd) => { header = hd; })) { h.update(c); n += c.length; }
        expect(header).not.toBeNull();
        expect(header!.expandedBytes).toBe(Number(bytes));
        expect(n).toBe(Number(bytes));
        expect(h.digest('hex')).toBe(sha);
      }, 300_000);
    }
  }
});
