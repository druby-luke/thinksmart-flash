// Firehose: the XML protocol of the Qualcomm programmer that runs in RAM after Sahara.
// configure, read, program, nop, power reset. There is deliberately no erase/patch/GPT command here,
// and `program` is only reachable through RealEdlSession.write, which allows the WRITABLE partitions only.

import { FlashError } from '../core/errors.ts';
import type { BulkPipe } from '../usb/pipe.ts';
import { concat, TimeoutError } from '../usb/pipe.ts';

export type FirehoseLog = (line: string) => void;

export interface FirehoseResponse {
  value: 'ACK' | 'NAK';
  attrs: Record<string, string>;
  logs: string[];
}

export interface FirehoseConfig {
  maxPayloadToTarget: number;
  maxPayloadFromTarget: number;
  memoryName: string;
}

const dec = new TextDecoder();
const enc = new TextEncoder();

function attrsOf(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([A-Za-z_][\w]*)="([^"]*)"/g)) out[m[1]!] = m[2]!;
  return out;
}

const xml = (body: string) => enc.encode(`<?xml version="1.0" encoding="UTF-8" ?><data>${body}</data>`);

export class Firehose {
  /** Text received but not yet parsed into complete <data> documents. */
  private text = '';
  config: FirehoseConfig = { maxPayloadToTarget: 1 << 20, maxPayloadFromTarget: 1 << 20, memoryName: 'eMMC' };

  constructor(private readonly pipe: BulkPipe, private readonly log: FirehoseLog = () => undefined) {}

  /** Reads until a <response>; collects <log> lines on the way. */
  private async response(timeoutMs = 10_000): Promise<FirehoseResponse> {
    const logs: string[] = [];
    for (;;) {
      // Parse complete documents already buffered.
      for (;;) {
        const end = this.text.indexOf('</data>');
        if (end < 0) break;
        const doc = this.text.slice(0, end + 7);
        this.text = this.text.slice(end + 7);
        for (const m of doc.matchAll(/<log\s[^>]*\/>/g)) {
          const v = attrsOf(m[0]).value ?? '';
          logs.push(v);
          // The programmer confirms every <read>/<program> with this line; keep it out of the log.
          if (!/^Finished sector address/.test(v)) this.log(`firehose: ${v}`);
        }
        const r = doc.match(/<response\s[^>]*\/>/);
        if (r) {
          const attrs = attrsOf(r[0]);
          return { value: attrs.value === 'ACK' ? 'ACK' : 'NAK', attrs, logs };
        }
      }
      this.text += dec.decode(await this.pipe.read(timeoutMs));
    }
  }

  private async command(body: string, timeoutMs?: number): Promise<FirehoseResponse> {
    await this.pipe.write(xml(body));
    return this.response(timeoutMs);
  }

  /** Throws away the boot log the programmer prints when it starts. */
  async drainStartupLog(timeoutMs = 600): Promise<string[]> {
    const raw = dec.decode(await this.pipe.drain(timeoutMs));
    const logs = [...raw.matchAll(/<log\s[^>]*\/>/g)].map((m) => attrsOf(m[0]).value ?? '');
    logs.forEach((l) => this.log(`firehose: ${l}`));
    return logs;
  }

  /** True when a programmer answers (used when a previous session left Firehose running). */
  async ping(timeoutMs = 2000): Promise<boolean> {
    try {
      const r = await this.command('<nop />', timeoutMs);
      return r.value === 'ACK' || r.value === 'NAK';
    } catch (e) {
      if (e instanceof TimeoutError) return false;
      throw e;
    }
  }

  async configure(wantPayload = 1 << 20): Promise<FirehoseConfig> {
    const body = (n: number) =>
      `<configure MemoryName="eMMC" Verbose="0" AlwaysValidate="0" MaxDigestTableSizeInBytes="2048" MaxPayloadSizeToTargetInBytes="${n}" ZLPAwareHost="1" SkipStorageInit="0" SkipWrite="0" />`;
    let r = await this.command(body(wantPayload));
    if (r.value === 'NAK' && r.attrs.MaxPayloadSizeToTargetInBytesSupported) {
      // The programmer tells us what it supports; ask again with that.
      r = await this.command(body(Number(r.attrs.MaxPayloadSizeToTargetInBytesSupported)));
    }
    if (r.value !== 'ACK') {
      const why = r.logs.at(-1) ?? 'configure was refused';
      // "Only nop and sig tag can be received before authentication" etc. means a session is already configured.
      if (!/already/i.test(why)) throw new FlashError('usb-protocol', `Firehose configure failed: ${why}`, 'untouched');
    }
    this.config = {
      maxPayloadToTarget: Number(r.attrs.MaxPayloadSizeToTargetInBytes ?? wantPayload),
      maxPayloadFromTarget: Number(r.attrs.MaxPayloadSizeFromTargetInBytes ?? 1 << 20),
      memoryName: r.attrs.MemoryName ?? 'eMMC',
    };
    this.log(`firehose: configured, payload to target ${this.config.maxPayloadToTarget}, from target ${this.config.maxPayloadFromTarget}`);
    return this.config;
  }

  /**
   * Reads `sectors` sectors from `startSector` and hands the bytes to `sink` in order.
   * One <read> per chunk so a stop request is honoured between chunks.
   */
  async read(
    startSector: number,
    sectors: number,
    sink: (chunk: Uint8Array) => void | Promise<void>,
    opts: { sectorBytes?: number; chunkSectors?: number; signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<void> {
    const sectorBytes = opts.sectorBytes ?? 512;
    const chunkSectors = opts.chunkSectors ?? 128 * 1024; // 64 MiB
    let done = 0;
    while (done < sectors) {
      opts.signal?.throwIfAborted();
      const n = Math.min(chunkSectors, sectors - done);
      await this.pipe.write(xml(
        `<read SECTOR_SIZE_IN_BYTES="${sectorBytes}" num_partition_sectors="${n}" physical_partition_number="0" start_sector="${startSector + done}" />`,
      ));
      const start = await this.response(opts.timeoutMs);
      if (start.value !== 'ACK' || start.attrs.rawmode !== 'true') {
        throw new FlashError('usb-protocol', `Firehose refused the read at sector ${startSector + done}: ${start.logs.at(-1) ?? start.value}`, 'untouched');
      }
      // Raw data follows; any leftover text in our buffer would be a protocol error.
      if (this.text.trim()) throw new FlashError('usb-protocol', 'Firehose sent XML where raw data was expected.', 'untouched');
      let left = n * sectorBytes;
      // MaxPayloadSizeFromTarget is the programmer's packet size; the host may read more at once.
      const step = 8 << 20;
      while (left > 0) {
        const want = Math.min(step, left);
        await sink(await this.pipe.readExact(want, opts.timeoutMs ?? 10_000));
        left -= want;
      }
      const end = await this.response(opts.timeoutMs);
      if (end.value !== 'ACK') throw new FlashError('usb-protocol', `Firehose read failed at sector ${startSector + done}: ${end.logs.at(-1) ?? 'NAK'}`, 'untouched');
      done += n;
    }
  }

  /**
   * Writes `totalBytes` from `src` starting at `startSector`. The data goes out in payloads of
   * MaxPayloadSizeToTarget, each followed by a zero-length packet (as bkerler/edl does), one <program>
   * per region of `regionBytes`, so a stop is honoured between regions. The last sector is zero-padded.
   * `onProgress` gets the bytes the device has acknowledged.
   */
  async program(
    startSector: number,
    totalBytes: number,
    src: AsyncIterable<Uint8Array>,
    opts: { onProgress?: (acked: number) => void; onStarted?: () => void; signal?: AbortSignal; regionBytes?: number; sectorBytes?: number } = {},
  ): Promise<void> {
    const sectorBytes = opts.sectorBytes ?? 512;
    const payload = this.config.maxPayloadToTarget;
    const region = Math.max(payload, Math.floor((opts.regionBytes ?? 64 << 20) / payload) * payload);
    const pieces = exactPieces(src, payload);
    let acked = 0;
    try {
      while (acked < totalBytes) {
        opts.signal?.throwIfAborted();
        const regionLen = Math.min(region, totalBytes - acked);
        const sectors = Math.ceil(regionLen / sectorBytes);
        const start = startSector + acked / sectorBytes;
        await this.pipe.write(xml(
          `<program SECTOR_SIZE_IN_BYTES="${sectorBytes}" num_partition_sectors="${sectors}" physical_partition_number="0" start_sector="${start}" />`,
        ));
        const ready = await this.response();
        if (ready.value !== 'ACK' || ready.attrs.rawmode !== 'true') {
          throw new FlashError('usb-protocol', `Firehose refused to write at sector ${start}: ${ready.logs.at(-1) ?? ready.value}`, acked > 0 ? 'partial-write' : 'untouched', { acked });
        }
        // From here on the partition is being overwritten: any failure leaves it partly written.
        opts.onStarted?.();
        let sent = 0;
        // Keep a few transfers in flight: awaiting each 1 MiB payload before sending the next one costs
        // ~30 % throughput in Chromium. USB delivers transfers on one endpoint in order.
        const inflight: Promise<void>[] = [];
        const queue = (p: Promise<void>) => {
          p.catch(() => undefined); // awaited below; avoid an unhandled-rejection report meanwhile
          inflight.push(p);
        };
        while (sent < regionLen) {
          const { value, done } = await pieces.next();
          if (done || !value) throw new FlashError('image-corrupt', `The image ended after ${acked + sent} of ${totalBytes} bytes.`, 'untouched', { acked });
          // Never send more than this region asked for, even if the source runs long.
          let data = value.length > regionLen - sent ? value.subarray(0, regionLen - sent) : value;
          if (data.length % sectorBytes) {
            const padded = new Uint8Array(Math.ceil(data.length / sectorBytes) * sectorBytes);
            padded.set(data);
            data = padded;
          }
          queue(this.pipe.write(data));
          queue(this.pipe.write(new Uint8Array(0)));
          sent += Math.min(value.length, regionLen - sent);
          while (inflight.length > 6) await inflight.shift();
        }
        await Promise.all(inflight);
        const end = await this.response(30_000);
        if (end.value !== 'ACK') throw new FlashError('usb-protocol', `Firehose write failed at sector ${start}: ${end.logs.at(-1) ?? 'NAK'}`, 'untouched', { acked });
        acked += regionLen;
        opts.onProgress?.(acked);
      }
    } finally {
      // Release the source (an HTTP body or a file stream) also when the write stops early.
      await pieces.return?.(undefined).catch(() => undefined);
    }
  }

  async readBytes(startSector: number, sectors: number, sectorBytes = 512): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    await this.read(startSector, sectors, (c) => { parts.push(c.slice()); }, { sectorBytes });
    return concat(parts);
  }

  /** Reboots the device. The USB device disappears, so a missing answer is fine. */
  async reset(): Promise<void> {
    await this.pipe.write(xml('<power value="reset" />'));
    await this.response(3000).catch(() => undefined);
  }
}

/** Re-cuts a byte stream into pieces of exactly `size` bytes (the last may be shorter). Always copies. */
async function* exactPieces(src: AsyncIterable<Uint8Array>, size: number): AsyncGenerator<Uint8Array> {
  let buf = new Uint8Array(size);
  let fill = 0;
  for await (const c of src) {
    let o = 0;
    while (o < c.length) {
      const n = Math.min(size - fill, c.length - o);
      buf.set(c.subarray(o, o + n), fill);
      fill += n;
      o += n;
      if (fill === size) {
        yield buf;
        buf = new Uint8Array(size);
        fill = 0;
      }
    }
  }
  if (fill) yield buf.subarray(0, fill);
}
