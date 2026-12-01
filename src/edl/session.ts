// The real EdlSession (P1: read-only). Implements src/device/gateway.ts on top of Sahara + Firehose.

import { sha256 } from '@noble/hashes/sha2.js';
import { DEVICE, WRITABLE, type WritablePartition } from '../core/device-profile.ts';
import { FlashError } from '../core/errors.ts';
import type { GptEntry, LoaderInfo, SaharaInfo, StorageInfo } from '../core/types.ts';
import type { EdlSession, OnProgress, WriteSource } from '../device/gateway.ts';
import type { BulkPipe } from '../usb/pipe.ts';
import { Firehose } from './firehose.ts';
import { entrySectors, parseEntries, parseHeader, type ParsedGpt } from './gpt.ts';
import { Sahara, type EdlState } from './sahara.ts';

export interface RealEdlOptions {
  /** Bytes of the loader that passed checkLoader(); asked for only when Sahara needs it. */
  loaderBytes: (info: LoaderInfo) => Promise<Uint8Array>;
  log?: (line: string) => void;
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

export class RealEdlSession implements EdlSession {
  readonly mode = 'edl' as const;
  private readonly sahara: Sahara;
  readonly firehose: Firehose;
  private state: EdlState | 'configured' | null = null;
  private gpt: { primary: ParsedGpt; backup: ParsedGpt } | null = null;
  private readonly log: (line: string) => void;

  constructor(private readonly pipe: BulkPipe, private readonly opts: RealEdlOptions) {
    this.log = opts.log ?? (() => undefined);
    this.sahara = new Sahara(pipe, this.log);
    this.firehose = new Firehose(pipe, this.log);
  }

  /** 'sahara': fresh boot ROM. 'firehose': a programmer from an earlier session is still running. */
  async probe(): Promise<EdlState> {
    if (this.state) return this.state === 'configured' ? 'firehose' : this.state;
    const p = await this.sahara.probe();
    this.state = p.state;
    if (p.state === 'silent' && (await this.firehose.ping())) this.state = 'firehose';
    this.log(`edl: device state ${this.state}`);
    return this.state;
  }

  async identify(): Promise<SaharaInfo> {
    const st = await this.probe();
    if (st !== 'sahara') {
      // Only the boot ROM can tell us who the device is. This programmer doesn't support a reset
      // straight back into EDL (tested: <power value="edl"/> is ignored), so restart it normally.
      await this.reset().catch(() => undefined);
      throw new FlashError('edl-stale', 'The device was still running an earlier EDL session, so it couldn’t be identified. It is restarting now.', 'untouched', { state: st });
    }
    const info = await this.sahara.identify();
    if (info.hwid !== DEVICE.hwid || info.pkHash !== DEVICE.pkHash) {
      throw new FlashError('wrong-device', 'This is not a ThinkSmart View CD-18781Y (hardware ID or signing key differs).', 'untouched', { ...info });
    }
    return info;
  }

  async uploadLoader(loader: LoaderInfo, onProgress?: (done: number, total: number) => void): Promise<void> {
    if (this.state === 'firehose' || this.state === 'configured') {
      this.log('edl: programmer already running, no upload needed');
    } else {
      const bytes = await this.opts.loaderBytes(loader);
      if (hex(sha256(bytes)) !== loader.sha256) throw new FlashError('loader-missing', 'The loader file changed after it was checked.', 'untouched');
      await this.sahara.upload(bytes, onProgress);
      this.state = 'firehose';
      await this.firehose.drainStartupLog();
    }
    if (this.state !== 'configured') {
      await this.firehose.configure();
      this.state = 'configured';
    }
  }

  private requireFirehose(): void {
    if (this.state !== 'configured') throw new FlashError('internal', 'Firehose is not running yet.', 'untouched');
  }

  async readGptRaw(): Promise<{ primary: ParsedGpt; backup: ParsedGpt }> {
    this.requireFirehose();
    if (this.gpt) return this.gpt;
    const hdr = parseHeader((await this.firehose.readBytes(1, 1)).subarray(0, 512));
    if (!hdr || !hdr.headerCrcOk) throw new FlashError('gpt-mismatch', 'The primary partition table is missing or damaged.', 'untouched');
    const primary = parseEntries(hdr, await this.firehose.readBytes(hdr.entriesLba, entrySectors(hdr)));
    const bhdr = parseHeader((await this.firehose.readBytes(hdr.backupLba, 1)).subarray(0, 512));
    if (!bhdr || !bhdr.headerCrcOk) throw new FlashError('gpt-mismatch', 'The backup partition table is missing or damaged.', 'untouched');
    const backup = parseEntries(bhdr, await this.firehose.readBytes(bhdr.entriesLba, entrySectors(bhdr)));
    if (!primary.entriesCrcOk || !backup.entriesCrcOk) throw new FlashError('gpt-mismatch', 'A partition table checksum is wrong.', 'untouched');
    this.gpt = { primary, backup };
    return this.gpt;
  }

  async storage(): Promise<StorageInfo> {
    const { primary } = await this.readGptRaw();
    // The backup header sits in the last sector of the disk.
    return { totalSectors: primary.header.backupLba + 1, sectorBytes: 512, memory: 'eMMC' };
  }

  async readGpt(): Promise<{ primary: GptEntry[]; backup: GptEntry[] }> {
    const g = await this.readGptRaw();
    return { primary: g.primary.entries, backup: g.backup.entries };
  }

  private async entry(name: string): Promise<GptEntry> {
    const { primary } = await this.readGptRaw();
    const e = primary.entries.find((x) => x.name === name);
    if (!e) throw new FlashError('gpt-mismatch', `Partition ${name} is not in the partition table.`, 'untouched');
    return e;
  }

  /** Streams a byte range of the eMMC to `sink` (awaited: backpressure), with progress. */
  async readRange(firstLba: number, bytes: number, sink: (c: Uint8Array) => void | Promise<void>, onProgress: OnProgress, signal?: AbortSignal): Promise<void> {
    this.requireFirehose();
    const sectors = Math.ceil(bytes / 512);
    let done = 0;
    await this.firehose.read(firstLba, sectors, async (c) => {
      const take = Math.min(c.length, bytes - done);
      if (take > 0) await sink(take === c.length ? c : c.subarray(0, take));
      done += c.length;
      onProgress({ bytesDone: Math.min(done, bytes), bytesTotal: bytes });
    }, { signal });
  }

  /**
   * Where a backup item lives. Partitions come from the GPT; 'gpt' is the protective MBR + primary
   * header + entries (LBA 0 up to the end of the entry array), 'gpt-backup' the backup entries + header
   * at the end of the disk.
   */
  async region(name: string): Promise<{ firstLba: number; sectors: number }> {
    if (name === 'gpt' || name === 'gpt-backup' || name === 'emmc') {
      const { primary, backup } = await this.readGptRaw();
      // The whole eMMC: LBA 0 up to the backup GPT header, which sits in the last sector (checked in detect).
      if (name === 'emmc') return { firstLba: 0, sectors: backup.header.currentLba + 1 };
      if (name === 'gpt') return { firstLba: 0, sectors: primary.header.entriesLba + entrySectors(primary.header) };
      return { firstLba: backup.header.entriesLba, sectors: backup.header.currentLba - backup.header.entriesLba + 1 };
    }
    return this.entry(name);
  }

  async readHash(partition: string, bytes: number, onProgress: OnProgress, signal?: AbortSignal): Promise<string> {
    const e = await this.entry(partition);
    if (bytes > e.sectors * 512) throw new FlashError('internal', `${bytes} bytes is more than ${partition} holds.`, 'untouched');
    const h = sha256.create();
    await this.readRange(e.firstLba, bytes, (c) => { h.update(c); }, onProgress, signal);
    return hex(h.digest());
  }

  async readForBackup(name: string, onProgress: OnProgress, signal?: AbortSignal, sink?: (c: Uint8Array) => void | Promise<void>): Promise<{ bytes: number; sha256: string }> {
    const r = await this.region(name);
    const bytes = r.sectors * 512;
    const h = sha256.create();
    await this.readRange(r.firstLba, bytes, async (c) => { h.update(c); await sink?.(c); }, onProgress, signal);
    return { bytes, sha256: hex(h.digest()) };
  }

  /**
   * Writes one of the WRITABLE partitions. Guards, all before the first byte:
   *  - the partition is in the pinned table (types + runtime), at its pinned LBA, and the live GPT agrees;
   *  - the data fits the partition.
   * While writing, the bytes sent are hashed; a mismatch with the expected hash is reported after the
   * write (the readback verify is the real check).
   */
  async write(partition: WritablePartition, source: WriteSource, onProgress: OnProgress, signal?: AbortSignal): Promise<void> {
    this.requireFirehose();
    const spec = WRITABLE[partition];
    if (!spec) throw new FlashError('internal', `${partition} is not a writable partition.`, 'untouched');
    const live = await this.entry(spec.name);
    if (live.firstLba !== spec.firstLba || live.sectors * 512 !== spec.bytes) {
      throw new FlashError('gpt-mismatch', `${partition} is not where the stock layout has it; nothing was written.`, 'untouched', { live, spec });
    }
    if (source.bytes > spec.bytes) throw new FlashError('image-set-invalid', `${source.name} (${source.bytes} B) is larger than ${partition} (${spec.bytes} B).`, 'untouched');
    if (!source.open) throw new FlashError('internal', `No data for ${source.name}.`, 'untouched');
    const h = sha256.create();
    let hashed = 0;
    const data = await source.open();
    async function* hashing() {
      for await (const c of data) {
        h.update(c);
        hashed += c.length;
        yield c;
      }
    }
    this.log(`program ${partition} @${spec.firstLba} ${source.bytes} B`);
    let acked = 0;
    let started = false;
    try {
      await this.firehose.program(spec.firstLba, source.bytes, hashing(), {
        signal,
        onStarted: () => { started = true; },
        onProgress: (n) => { acked = n; onProgress({ bytesDone: n, bytesTotal: source.bytes }); },
      });
    } catch (e) {
      // Once the programmer accepted the first <program>, the partition is being overwritten: whatever went
      // wrong (timeout, short USB write, a stop), it is partly written now, even before the first region ACK.
      const aborted = e instanceof DOMException && e.name === 'AbortError';
      const f = e instanceof FlashError ? e : new FlashError(aborted ? 'cancelled' : 'usb-protocol', aborted ? 'Stopped by you.' : e instanceof Error ? e.message : String(e), 'partial-write');
      throw new FlashError(f.code, f.message, started ? 'partial-write' : f.safety, { ...f.details, started, fraction: acked / source.bytes });
    }
    const got = hex(h.digest());
    if (hashed !== source.bytes || got !== source.sha256) {
      throw new FlashError('readback-mismatch', `The bytes sent for ${partition} don’t match the expected hash.`, 'written-unverified', { partition, expected: source.sha256, got, bytes: hashed });
    }
  }

  async close(): Promise<void> {
    await this.pipe.close().catch(() => undefined);
  }

  async reset(): Promise<void> {
    if (this.state === 'sahara') await this.sahara.reset();
    else await this.firehose.reset();
    this.state = null;
    this.gpt = null;
    // The device re-enumerates; releasing the old interface would touch a device that is gone.
    this.pipe.abandon();
  }
}
