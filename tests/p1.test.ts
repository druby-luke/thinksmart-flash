// P1: loader file handling (zip, checks), GPT parsing, and Sahara/Firehose against a scripted device.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { DEVICE } from '../src/core/device-profile.ts';
import { crc32 } from '../src/core/crc32.ts';
import { checkLoader } from '../src/core/loader-checks.ts';
import { describeLoader, LOADER_NAME, loaderFromFile } from '../src/core/loader-file.ts';
import { listZip, type RandomAccess } from '../src/core/zip.ts';
import { Firehose } from '../src/edl/firehose.ts';
import { parseEntries, parseHeader } from '../src/edl/gpt.ts';
import { Sahara } from '../src/edl/sahara.ts';
import { TimeoutError, type BulkPipe } from '../src/usb/pipe.ts';

const REAL_LOADER = join(homedir(), 'ThinkSmartView/image', LOADER_NAME);
const haveLoader = existsSync(REAL_LOADER);
const mem = (b: Uint8Array): RandomAccess => ({ size: b.length, read: async (o, n) => b.slice(o, o + n) });

// ---- a minimal zip writer for tests (stored + deflate, optional zip64 records) ------------------

function makeZip(files: { name: string; data: Uint8Array; deflate?: boolean }[], zip64 = false): Uint8Array {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let off = 0;
  for (const f of files) {
    const comp = f.deflate ? deflateRawSync(f.data) : Buffer.from(f.data);
    const name = Buffer.from(f.name);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(f.deflate ? 8 : 0, 8);
    lh.writeUInt32LE(crc32(f.data), 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(f.data.length, 22); lh.writeUInt16LE(name.length, 26);
    const extra = zip64 ? Buffer.alloc(4 + 24) : Buffer.alloc(0);
    if (zip64) { extra.writeUInt16LE(1, 0); extra.writeUInt16LE(24, 2); extra.writeBigUInt64LE(BigInt(f.data.length), 4); extra.writeBigUInt64LE(BigInt(comp.length), 12); extra.writeBigUInt64LE(BigInt(off), 20); }
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(45, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(f.deflate ? 8 : 0, 10);
    ch.writeUInt32LE(crc32(f.data), 16);
    ch.writeUInt32LE(zip64 ? 0xffffffff : comp.length, 20); ch.writeUInt32LE(zip64 ? 0xffffffff : f.data.length, 24);
    ch.writeUInt16LE(name.length, 28); ch.writeUInt16LE(extra.length, 30); ch.writeUInt32LE(zip64 ? 0xffffffff : off, 42);
    central.push(ch, name, extra);
    parts.push(lh, name, comp);
    off += lh.length + name.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const tail: Buffer[] = [];
  if (zip64) {
    const z = Buffer.alloc(56);
    z.writeUInt32LE(0x06064b50, 0); z.writeBigUInt64LE(44n, 4); z.writeBigUInt64LE(BigInt(files.length), 24); z.writeBigUInt64LE(BigInt(files.length), 32);
    z.writeBigUInt64LE(BigInt(cd.length), 40); z.writeBigUInt64LE(BigInt(off), 48);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0); loc.writeBigUInt64LE(BigInt(off + cd.length), 8); loc.writeUInt32LE(1, 16);
    tail.push(z, loc);
  }
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0);
  e.writeUInt16LE(zip64 ? 0xffff : files.length, 8); e.writeUInt16LE(zip64 ? 0xffff : files.length, 10);
  e.writeUInt32LE(zip64 ? 0xffffffff : cd.length, 12); e.writeUInt32LE(zip64 ? 0xffffffff : off, 16);
  return new Uint8Array(Buffer.concat([...parts, cd, ...tail, e]));
}

describe('crc32 + GPT', () => {
  it('crc32 check value', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });

  it('parses a GPT header + entries and checks both CRCs', () => {
    const entries = new Uint8Array(4 * 128);
    const ev = new DataView(entries.buffer);
    const put = (i: number, name: string, first: number, last: number) => {
      entries.fill(0xab, i * 128, i * 128 + 16); // type GUID (non-zero = used)
      ev.setBigUint64(i * 128 + 32, BigInt(first), true);
      ev.setBigUint64(i * 128 + 40, BigInt(last), true);
      [...name].forEach((c, j) => ev.setUint16(i * 128 + 56 + j * 2, c.charCodeAt(0), true));
    };
    put(0, 'boot', 790528, 790528 + 65535);
    put(2, 'system', 923648, 923648 + 3145727);
    const hdr = new Uint8Array(512);
    const hv = new DataView(hdr.buffer);
    hdr.set(new TextEncoder().encode('EFI PART'));
    hv.setUint32(12, 92, true);
    hv.setBigUint64(24, 1n, true);
    hv.setBigUint64(32, BigInt(DEVICE.totalSectors - 1), true);
    hv.setBigUint64(72, 2n, true);
    hv.setUint32(80, 4, true);
    hv.setUint32(84, 128, true);
    hv.setUint32(88, crc32(entries), true);
    hv.setUint32(16, crc32(hdr.subarray(0, 92)), true);
    const h = parseHeader(hdr)!;
    expect(h.headerCrcOk).toBe(true);
    expect(h.backupLba + 1).toBe(DEVICE.totalSectors);
    const g = parseEntries(h, entries);
    expect(g.entriesCrcOk).toBe(true);
    expect(g.entries).toEqual([
      { name: 'boot', firstLba: 790528, sectors: 65536 },
      { name: 'system', firstLba: 923648, sectors: 3145728 },
    ]);
    hdr[40] = hdr[40]! ^ 1; // corrupt a covered byte
    expect(parseHeader(hdr)!.headerCrcOk).toBe(false);
  });
});

describe('zip', () => {
  const data = new Uint8Array(200_000).map((_, i) => (i * 7) & 0xff);
  for (const zip64 of [false, true]) {
    it(`finds and extracts the loader (${zip64 ? 'zip64' : 'zip32'}, deflate)`, async () => {
      const z = makeZip([
        { name: 'CD-18781Y.200628.084/image/rawprogram_unsparse.xml', data: new TextEncoder().encode('<data/>') },
        { name: `CD-18781Y.200628.084/image/${LOADER_NAME}`, data, deflate: true },
      ], zip64);
      expect((await listZip(mem(z))).map((e) => e.name)).toHaveLength(2);
      const r = await loaderFromFile(mem(z), 'CD-18781Y.200628.084.zip');
      expect(r.bytes).toEqual(data);
      expect(r.info.source).toBe('stock-zip');
      expect(r.info.sha256).toBe(createHash('sha256').update(data).digest('hex'));
    });
  }

  it('says so when the zip has no loader', async () => {
    const z = makeZip([{ name: 'something/else.txt', data: new Uint8Array([1, 2, 3]) }]);
    await expect(loaderFromFile(mem(z), 'x.zip')).rejects.toThrow(/has no prog_emmc/);
  });

  it('refuses a damaged entry (CRC)', async () => {
    const z = makeZip([{ name: `a/image/${LOADER_NAME}`, data }]);
    z[200] = z[200]! ^ 0xff; // inside the stored data
    await expect(loaderFromFile(mem(z), 'x.zip')).rejects.toThrow(/damaged/);
  });

  // The real 1.3 GB Lenovo package, read with HTTP Range requests (a few MB). Opt in: FLASH_NET=1.
  it.runIf(process.env.FLASH_NET === '1')('extracts the known-good loader from the real stock zip', async () => {
    const url = 'https://s3.wasabisys.com/filestash-buk/lenovo-thinksmart-view/CD-18781Y.200628.084.zip';
    const size = Number((await fetch(url, { method: 'HEAD' })).headers.get('content-length'));
    let fetched = 0;
    const ra: RandomAccess = {
      size,
      read: async (o, n) => {
        const r = await fetch(url, { headers: { range: `bytes=${o}-${o + n - 1}` } });
        const b = new Uint8Array(await r.arrayBuffer());
        fetched += b.length;
        return b;
      },
    };
    const r = await loaderFromFile(ra, 'CD-18781Y.200628.084.zip');
    expect(r.info.sha256).toBe('82de738475737c8a31cb64791a2111a459f5f3c7bbc3acfd0970d155498f0887');
    expect(checkLoader(r.info, DEVICE.pkHash)).toMatchObject({ ok: true, knownGood: true });
    expect(fetched).toBeLessThan(8 << 20);
  }, 120_000);
});

describe.runIf(haveLoader)('loader checks on the real programmer', () => {
  // Read lazily: runIf skips the tests, but the describe body still runs on machines without the loader (CI).
  let cached: Uint8Array | null = null;
  const loaderBytes = () => (cached ??= new Uint8Array(readFileSync(REAL_LOADER)));

  it('the configured loader is Lenovo-signed for this device and known-good', () => {
    const info = describeLoader(loaderBytes(), LOADER_NAME, 'configured-path');
    expect(info.rootCertSha256).toBe(DEVICE.pkHash);
    expect(checkLoader(info, DEVICE.pkHash)).toMatchObject({ ok: true, knownGood: true });
  });

  it('a tampered copy (one code byte) is not known-good: it needs the typed confirmation', () => {
    const t = loaderBytes().slice();
    t[0x1000] = t[0x1000]! ^ 0xff;
    const v = checkLoader(describeLoader(t, 'tampered.mbn', 'dropped-file'), DEVICE.pkHash);
    expect(v).toMatchObject({ ok: true, knownGood: false });
  });

  it('a copy with a different root certificate is refused outright (wrong key)', () => {
    const info = describeLoader(loaderBytes(), LOADER_NAME, 'dropped-file');
    const root = describeLoader(loaderBytes(), '', 'dropped-file');
    expect(root.certificates).toBeGreaterThanOrEqual(2);
    // Change one byte inside the last (root) certificate.
    const t = loaderBytes().slice();
    const certStart = findLastCert(t);
    t[certStart + 200] = t[certStart + 200]! ^ 0xff;
    const v = checkLoader(describeLoader(t, 'wrong-pk.mbn', 'dropped-file'), DEVICE.pkHash);
    expect(info.rootCertSha256).toBe(DEVICE.pkHash);
    expect(v).toMatchObject({ ok: false, reason: 'wrong-device' });
  });

  it('a file that is not a programmer is refused', () => {
    expect(checkLoader(describeLoader(new Uint8Array(4096), 'zeros.bin', 'dropped-file'), DEVICE.pkHash)).toMatchObject({ ok: false, reason: 'not-a-loader' });
  });
});

function findLastCert(d: Uint8Array): number {
  let last = -1;
  for (let i = 0; i + 8 < d.length; i++) {
    if (d[i] === 0x30 && d[i + 1] === 0x82 && d[i + 4] === 0x30 && d[i + 5] === 0x82) {
      const len = ((d[i + 2]! << 8) | d[i + 3]!) + 4;
      if (len > 600 && len < 2500) { last = i; i += len - 1; }
    }
  }
  return last;
}

// ---- Sahara + Firehose against a scripted device ------------------------------------------------

/** Plays the boot ROM and then a Firehose programmer that blocks while it has output pending. */
class FakeEdl implements BulkPipe {
  private out: Uint8Array[] = [];
  private mode: 'sahara' | 'firehose' = 'sahara';
  readonly disk = new Uint8Array(64 * 512).map((_, i) => (i * 13) & 0xff);
  received = 0;
  private waiting: ((b: Uint8Array) => void) | null = null;

  constructor(private readonly programmerSize: number) {
    this.push(this.pkt(0x01, [2, 1, 0x400, 0, 0, 0, 0, 0, 0, 0]));
  }
  private pkt(cmd: number, f: number[]) {
    const b = new Uint8Array(8 + f.length * 4);
    const v = new DataView(b.buffer);
    v.setUint32(0, cmd, true); v.setUint32(4, b.length, true);
    f.forEach((x, i) => v.setUint32(8 + i * 4, x, true));
    return b;
  }
  private push(b: Uint8Array) {
    if (this.waiting) { const w = this.waiting; this.waiting = null; w(b); } else this.out.push(b);
  }
  private xml(s: string) { this.push(new TextEncoder().encode(`<?xml version="1.0" ?><data>${s}</data>`)); }
  private execData: Record<number, Uint8Array> = {
    1: new Uint8Array([0x78, 0x56, 0x34, 0x12]), // made-up serial 0x12345678
    2: new Uint8Array(Buffer.from('00800060e1600600'.repeat(3), 'hex')),
    3: new Uint8Array(Buffer.from(DEVICE.pkHash.repeat(3), 'hex')),
  };
  private pendingExec = 0;
  private nextOffset = 0;

  /** Raw program data still expected, and where it goes. */
  private programLeft = 0;
  private programAt = 0;
  readonly writes: number[] = [];
  zlps = 0;

  async write(d: Uint8Array) {
    if (this.mode === 'firehose' && d.length === 0) { this.zlps++; return; }
    if (this.mode === 'firehose' && this.programLeft > 0) {
      this.writes.push(d.length);
      this.disk.set(d.subarray(0, Math.min(d.length, this.disk.length - this.programAt)), this.programAt);
      this.programAt += d.length;
      this.programLeft -= d.length;
      if (this.programLeft === 0) this.xml('<response value="ACK" rawmode="false" />');
      return;
    }
    if (this.mode === 'firehose') {
      const t = new TextDecoder().decode(d);
      if (t.includes('<program')) {
        const n = Number(/num_partition_sectors="(\d+)"/.exec(t)![1]); const s = Number(/start_sector="(\d+)"/.exec(t)![1]);
        this.programLeft = n * 512; this.programAt = s * 512;
        this.xml('<response value="ACK" rawmode="true" />');
        return;
      }
      if (t.includes('<configure')) { this.xml('<log value="hello from fake" />'); this.xml('<response value="ACK" MaxPayloadSizeToTargetInBytes="1048576" MaxPayloadSizeFromTargetInBytes="4096" />'); }
      else if (t.includes('<read')) {
        const n = Number(/num_partition_sectors="(\d+)"/.exec(t)![1]); const s = Number(/start_sector="(\d+)"/.exec(t)![1]);
        this.xml('<response value="ACK" rawmode="true" />');
        this.push(this.disk.slice(s * 512, (s + n) * 512));
        this.xml('<response value="ACK" rawmode="false" />');
      } else if (t.includes('<nop')) this.xml('<response value="ACK" />');
      return;
    }
    if (this.nextOffset > 0 && d.length !== 8 && d.length !== 12 && d.length !== 48) {
      this.received += d.length; this.requestNext(); return;
    }
    const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
    const cmd = v.getUint32(0, true);
    if (cmd === 0x02) {
      const mode = v.getUint32(20, true);
      if (mode === 3) this.push(this.pkt(0x0b, []));
      else { this.nextOffset = 0; this.requestNext(); }
    } else if (cmd === 0x0d) { this.pendingExec = v.getUint32(8, true); this.push(this.pkt(0x0e, [this.pendingExec, this.execData[this.pendingExec]!.length])); }
    else if (cmd === 0x0f) this.push(this.execData[this.pendingExec]!);
    else if (cmd === 0x0c) this.push(this.pkt(0x01, [2, 1, 0x400, 0, 0, 0, 0, 0, 0, 0]));
    else if (cmd === 0x05) { this.push(this.pkt(0x06, [0])); this.mode = 'firehose'; }
  }
  private requestNext() {
    if (this.nextOffset >= this.programmerSize) { this.nextOffset = -1; this.push(this.pkt(0x04, [13, 0])); return; }
    const len = Math.min(4096, this.programmerSize - this.nextOffset);
    this.push(this.pkt(0x03, [13, this.nextOffset, len]));
    this.nextOffset += len;
    if (this.nextOffset === 0) this.nextOffset = 1;
  }
  private buf: Uint8Array = new Uint8Array(0);
  async read(timeoutMs: number): Promise<Uint8Array> {
    if (this.buf.length) { const b = this.buf; this.buf = new Uint8Array(0); return b; }
    const b = this.out.shift();
    if (b) return b;
    return new Promise((res, rej) => {
      const t = setTimeout(() => { this.waiting = null; rej(new TimeoutError('fake', timeoutMs)); }, Math.min(timeoutMs, 50));
      this.waiting = (x) => { clearTimeout(t); res(x); };
    });
  }
  async readExact(n: number, timeoutMs: number): Promise<Uint8Array> {
    const out = new Uint8Array(n);
    let got = 0;
    while (got < n) {
      const b = await this.read(timeoutMs);
      const take = Math.min(b.length, n - got);
      out.set(b.subarray(0, take), got);
      got += take;
      if (take < b.length) this.buf = b.slice(take);
    }
    return out;
  }
  async drain(timeoutMs: number) {
    const parts: Uint8Array[] = [];
    for (;;) { try { parts.push(await this.read(timeoutMs)); } catch { break; } }
    return new Uint8Array(Buffer.concat(parts));
  }
  async close() {}
  abandon() {}
}

describe('Sahara + Firehose (scripted device)', () => {
  it('identifies, uploads the programmer, configures and reads sectors', async () => {
    const programmer = new Uint8Array(10_000).map((_, i) => i & 0xff);
    const dev = new FakeEdl(programmer.length);
    const sahara = new Sahara(dev);
    expect((await sahara.probe()).state).toBe('sahara');
    const info = await sahara.identify();
    expect(info).toEqual({ serial: '0x12345678', hwid: DEVICE.hwid, pkHash: DEVICE.pkHash });
    const seen: number[] = [];
    await sahara.upload(programmer, (d) => seen.push(d));
    expect(dev.received).toBe(programmer.length);
    expect(seen.at(-1)).toBe(programmer.length);

    const fh = new Firehose(dev);
    expect((await fh.configure()).maxPayloadFromTarget).toBe(4096);
    const got = await fh.readBytes(3, 5);
    expect(got).toEqual(dev.disk.slice(3 * 512, 8 * 512));
    expect(await fh.ping()).toBe(true);
  });

  it('programs in payload-sized writes with a ZLP after each, padding the last sector', async () => {
    const dev = new FakeEdl(1);
    (dev as unknown as { mode: string }).mode = 'firehose';
    const fh = new Firehose(dev);
    await fh.configure();
    fh.config.maxPayloadToTarget = 4096; // small, so a few payloads and regions happen
    const data = new Uint8Array(3 * 4096 + 1000).map((_, i) => (i * 31 + 5) & 0xff);
    async function* src() { for (let o = 0; o < data.length; o += 777) yield data.subarray(o, o + 777); }
    const acked: number[] = [];
    await fh.program(4, data.length, src(), { regionBytes: 8192, onProgress: (n) => acked.push(n) });
    expect(dev.disk.slice(4 * 512, 4 * 512 + data.length)).toEqual(data);
    expect(dev.disk.slice(4 * 512 + data.length, 4 * 512 + 13 * 1024)).toEqual(new Uint8Array(13 * 1024 - data.length)); // padded with zeros up to the sector
    expect(dev.writes).toEqual([4096, 4096, 4096, 1024]);
    expect(dev.zlps).toBe(4);
    expect(acked).toEqual([8192, data.length]);
  });

  it('a failure inside the first region is reported as started (partly written), not "nothing written"', async () => {
    const dev = new FakeEdl(1);
    (dev as unknown as { mode: string }).mode = 'firehose';
    const fh = new Firehose(dev);
    await fh.configure();
    fh.config.maxPayloadToTarget = 4096;
    // The image ends after 6000 of 8192 bytes: the programmer already accepted the <program> and got data.
    async function* short() { yield new Uint8Array(4096); yield new Uint8Array(1904); }
    let started = false;
    const err = await fh.program(4, 8192, short(), { regionBytes: 8192, onStarted: () => { started = true; } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(started).toBe(true);
    expect(dev.writes.length).toBeGreaterThan(0);
  });

  it('never sends more than the partition length when the source runs long', async () => {
    const dev = new FakeEdl(1);
    (dev as unknown as { mode: string }).mode = 'firehose';
    const fh = new Firehose(dev);
    await fh.configure();
    fh.config.maxPayloadToTarget = 4096;
    let released = false;
    async function* long() { try { yield new Uint8Array(4096).fill(1); yield new Uint8Array(4096).fill(2); yield new Uint8Array(4096).fill(3); } finally { released = true; } }
    await fh.program(4, 5000, long(), { regionBytes: 8192 });
    expect(dev.writes.reduce((a, b) => a + b, 0)).toBe(5120); // 5000 bytes padded to whole sectors, nothing more
    expect(released).toBe(true); // the source was closed, not left open
  });
});
