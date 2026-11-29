// One bulk IN/OUT pair on a WebUSB-shaped device. The same code runs on navigator.usb (browser) and
// on node-usb's WebUSB class (CLI tools now, Electron in P8).
//
// WebUSB has no transfer timeout and no way to cancel a transferIn. A read that times out therefore
// keeps its transfer outstanding, and the next read picks up that same transfer, so no bytes are lost.

import { FlashError } from '../core/errors.ts';

export interface BulkPipe {
  write(data: Uint8Array): Promise<void>;
  /** Whatever the device sends next (at least 1 byte), or a timeout error. */
  read(timeoutMs: number): Promise<Uint8Array>;
  /** Exactly n bytes. */
  readExact(n: number, timeoutMs: number): Promise<Uint8Array>;
  /** Waits up to timeoutMs for pending input and discards it. Returns the discarded bytes. */
  drain(timeoutMs: number): Promise<Uint8Array>;
  close(): Promise<void>;
  /** The device went away on purpose (reset/reboot): drop it without touching USB again. */
  abandon(): void;
}

export class TimeoutError extends FlashError {
  constructor(what: string, ms: number) {
    super('device-timeout', `No answer from the device within ${Math.round(ms / 1000)} s (${what}).`, 'untouched');
  }
}

export interface PipeOptions {
  /** Size of one transferIn. Large reads are faster; short packets still end a transfer early. */
  transferBytes?: number;
  /** Extra transferIns kept in flight during readExact of large amounts (throughput). */
  queueDepth?: number;
}

export async function openBulkPipe(device: USBDevice, opts: PipeOptions = {}): Promise<BulkPipe> {
  if (!device.opened) await device.open();
  if (device.configuration === null) await device.selectConfiguration(1);
  const iface = device.configuration!.interfaces.find((i) =>
    i.alternate.endpoints.some((e) => e.type === 'bulk' && e.direction === 'in') &&
    i.alternate.endpoints.some((e) => e.type === 'bulk' && e.direction === 'out'),
  );
  if (!iface) throw new FlashError('usb-protocol', 'The device has no bulk interface.', 'untouched');
  // Desktop services (fwupd, ModemManager) briefly open new USB devices to probe them; a freshly
  // enumerated device can therefore be busy for a moment. Retry for a few seconds before giving up.
  for (let attempt = 0; ; attempt++) {
    try {
      await device.claimInterface(iface.interfaceNumber);
      break;
    } catch (e) {
      if (attempt >= 20) {
        throw new FlashError('usb-claimed', 'Another program is using the device (close edl, QFIL or adb and try again).', 'untouched', { cause: String(e) });
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  const epIn = iface.alternate.endpoints.find((e) => e.type === 'bulk' && e.direction === 'in')!;
  const epOut = iface.alternate.endpoints.find((e) => e.type === 'bulk' && e.direction === 'out')!;
  return new WebUsbPipe(device, iface.interfaceNumber, epIn.endpointNumber, epOut.endpointNumber, epIn.packetSize, opts);
}

class WebUsbPipe implements BulkPipe {
  private readonly inflight: Promise<USBInTransferResult>[] = [];
  private buf: Uint8Array = new Uint8Array(0);
  private readonly transferBytes: number;
  private readonly queueDepth: number;

  constructor(
    private readonly device: USBDevice,
    private readonly iface: number,
    private readonly epIn: number,
    private readonly epOut: number,
    private readonly packetSize: number,
    opts: PipeOptions,
  ) {
    this.transferBytes = opts.transferBytes ?? 1 << 20;
    this.queueDepth = opts.queueDepth ?? 4;
  }

  async write(data: Uint8Array): Promise<void> {
    // The programmer is single-threaded: while it blocks sending a log line it doesn't read our
    // command. Keeping one IN transfer open means it can always send, and nothing is lost (FIFO).
    if (this.inflight.length === 0) this.submit();
    const r = await this.device.transferOut(this.epOut, data as Uint8Array<ArrayBuffer>);
    if (r.status !== 'ok' || r.bytesWritten !== data.length) {
      throw new FlashError('usb-protocol', `USB write failed (${r.status}, ${r.bytesWritten}/${data.length} bytes).`, 'untouched');
    }
  }

  private submit(): void {
    this.inflight.push(this.device.transferIn(this.epIn, this.transferBytes));
  }

  /** Next completed transfer (may be empty for a ZLP). */
  private async next(timeoutMs: number, what: string): Promise<Uint8Array> {
    if (this.inflight.length === 0) this.submit();
    const head = this.inflight[0]!;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((res) => { timer = setTimeout(() => res('timeout'), timeoutMs); });
    const r = await Promise.race([head, timeout]).finally(() => clearTimeout(timer));
    if (r === 'timeout') throw new TimeoutError(what, timeoutMs);
    this.inflight.shift();
    if (r.status === 'stall') {
      await this.device.clearHalt('in', this.epIn);
      throw new FlashError('usb-protocol', 'The device stalled the USB pipe.', 'untouched');
    }
    if (r.status !== 'ok' || !r.data) throw new FlashError('usb-protocol', `USB read failed (${r.status}).`, 'untouched');
    return new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
  }

  async read(timeoutMs: number): Promise<Uint8Array> {
    if (this.buf.length) {
      const b = this.buf;
      this.buf = new Uint8Array(0);
      return b;
    }
    for (;;) {
      const d = await this.next(timeoutMs, 'read');
      if (d.length) return d;
    }
  }

  async readExact(n: number, timeoutMs: number): Promise<Uint8Array> {
    const out = new Uint8Array(n);
    let got = 0;
    if (this.buf.length) {
      const take = Math.min(n, this.buf.length);
      out.set(this.buf.subarray(0, take));
      this.buf = this.buf.subarray(take);
      got = take;
    }
    while (got < n) {
      // Keep the queue full only while the remaining amount needs whole transfers, so we never
      // leave an extra transfer outstanding that would swallow the next response.
      const remaining = n - got;
      const want = Math.min(this.queueDepth, Math.floor(remaining / this.transferBytes));
      while (this.inflight.length < Math.max(1, want)) this.submit();
      const d = await this.next(timeoutMs, `read ${n} bytes`);
      const take = Math.min(d.length, n - got);
      out.set(d.subarray(0, take), got);
      got += take;
      if (take < d.length) this.buf = d.slice(take);
    }
    return out;
  }

  async drain(timeoutMs: number): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    if (this.buf.length) parts.push(this.buf);
    this.buf = new Uint8Array(0);
    for (;;) {
      try {
        parts.push(await this.next(timeoutMs, 'drain'));
      } catch (e) {
        if (e instanceof TimeoutError) break;
        throw e;
      }
    }
    return concat(parts);
  }

  async close(): Promise<void> {
    try {
      await this.device.releaseInterface(this.iface);
    } catch { /* already gone */ }
    try {
      await this.device.close();
    } catch { /* already gone */ }
  }

  abandon(): void {
    this.inflight.length = 0;
    this.buf = new Uint8Array(0);
  }

  get maxPacket(): number {
    return this.packetSize;
  }
}

export function concat(parts: Uint8Array[]): Uint8Array {
  const n = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
