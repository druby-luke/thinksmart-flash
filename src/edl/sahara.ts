// Sahara (v2, as spoken by the MSM8953 boot ROM): read the hardware identity in command mode, then
// send the Firehose programmer into RAM. Written from the protocol description (packet = u32 command,
// u32 length, little-endian fields); no code from bkerler/edl.
//
// Nothing here writes the eMMC. The programmer only lives in RAM until the next reset.

import { FlashError } from '../core/errors.ts';
import type { SaharaInfo } from '../core/types.ts';
import type { BulkPipe } from '../usb/pipe.ts';
import { TimeoutError } from '../usb/pipe.ts';

const CMD = {
  hello: 0x01,
  helloResp: 0x02,
  readData: 0x03,
  endImageTx: 0x04,
  done: 0x05,
  doneResp: 0x06,
  reset: 0x07,
  resetResp: 0x08,
  cmdReady: 0x0b,
  switchMode: 0x0c,
  execute: 0x0d,
  executeResp: 0x0e,
  executeData: 0x0f,
  readData64: 0x12,
} as const;

const MODE = { imageTxPending: 0, command: 3 } as const;
const EXEC = { serial: 0x01, hwid: 0x02, pkHash: 0x03 } as const;

export type SaharaLog = (line: string) => void;

interface Packet {
  cmd: number;
  view: DataView;
  bytes: Uint8Array;
}

function packet(cmd: number, fields: number[]): Uint8Array {
  const b = new Uint8Array(8 + fields.length * 4);
  const v = new DataView(b.buffer);
  v.setUint32(0, cmd, true);
  v.setUint32(4, b.length, true);
  fields.forEach((f, i) => v.setUint32(8 + i * 4, f, true));
  return b;
}

function parse(bytes: Uint8Array): Packet {
  if (bytes.length < 8) throw new FlashError('usb-protocol', `Short Sahara packet (${bytes.length} bytes).`, 'untouched');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { cmd: view.getUint32(0, true), view, bytes };
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** What the first bytes from the device say about the state it is in. */
export type EdlState = 'sahara' | 'firehose' | 'silent';

export class Sahara {
  private version = 2;

  constructor(private readonly pipe: BulkPipe, private readonly log: SaharaLog = () => undefined) {}

  /**
   * Waits for the boot ROM's hello. A device that already runs Firehose (a previous session didn't
   * reset it) says nothing or sends XML instead.
   */
  async probe(timeoutMs = 3000): Promise<{ state: EdlState; hello?: Packet }> {
    try {
      const b = await this.pipe.read(timeoutMs);
      if (b[0] === 0x3c /* < */) return { state: 'firehose' };
      const p = parse(b);
      if (p.cmd === CMD.hello) {
        this.version = p.view.getUint32(8, true);
        this.log(`sahara: hello v${this.version} (compatible v${p.view.getUint32(12, true)}), mode ${p.view.getUint32(20, true)}`);
        return { state: 'sahara', hello: p };
      }
      throw new FlashError('usb-protocol', `Unexpected first packet 0x${p.cmd.toString(16)}.`, 'untouched');
    } catch (e) {
      if (e instanceof TimeoutError) return { state: 'silent' };
      throw e;
    }
  }

  private async helloResp(mode: number): Promise<void> {
    // cmd, len, version, version_compatible, status, mode, 6 reserved
    await this.pipe.write(packet(CMD.helloResp, [2, 1, 0, mode, 0, 0, 0, 0, 0, 0]));
  }

  private async recv(timeoutMs = 5000): Promise<Packet> {
    return parse(await this.pipe.read(timeoutMs));
  }

  private async expect(cmd: number, timeoutMs = 5000): Promise<Packet> {
    const p = await this.recv(timeoutMs);
    if (p.cmd !== cmd) {
      const extra = p.cmd === CMD.endImageTx ? ` (status 0x${p.view.getUint32(12, true).toString(16)})` : '';
      throw new FlashError('usb-protocol', `Sahara: expected 0x${cmd.toString(16)}, got 0x${p.cmd.toString(16)}${extra}.`, 'untouched');
    }
    return p;
  }

  private async execute(client: number): Promise<Uint8Array> {
    await this.pipe.write(packet(CMD.execute, [client]));
    const r = await this.expect(CMD.executeResp);
    const len = r.view.getUint32(12, true);
    await this.pipe.write(packet(CMD.executeData, [client]));
    return this.pipe.readExact(len, 5000);
  }

  /** After probe() returned 'sahara': command mode, read serial / HWID / PK_HASH, back to image mode. */
  async identify(): Promise<SaharaInfo> {
    await this.helloResp(MODE.command);
    await this.expect(CMD.cmdReady);
    const serialB = await this.execute(EXEC.serial);
    const hwidB = await this.execute(EXEC.hwid);
    const pkB = await this.execute(EXEC.pkHash);
    const sv = new DataView(serialB.buffer, serialB.byteOffset, serialB.byteLength);
    const hv = new DataView(hwidB.buffer, hwidB.byteOffset, hwidB.byteLength);
    const info: SaharaInfo = {
      serial: `0x${sv.getUint32(0, true).toString(16).padStart(8, '0')}`,
      hwid: `0x${hv.getBigUint64(0, true).toString(16).padStart(16, '0')}`,
      // v2 returns the hash once per (identical) slot; the first 32 bytes are the SHA-256.
      pkHash: hex(pkB.subarray(0, 32)),
    };
    this.log(`sahara: serial ${info.serial} hwid ${info.hwid} pk_hash ${info.pkHash.slice(0, 16)}…`);
    // Back to image transfer: the device answers with a fresh hello.
    await this.pipe.write(packet(CMD.switchMode, [MODE.imageTxPending]));
    await this.expect(CMD.hello);
    return info;
  }

  /** Sends the programmer. Call after probe() or identify(); the device then starts Firehose. */
  async upload(programmer: Uint8Array, onProgress?: (done: number, total: number) => void): Promise<void> {
    await this.helloResp(MODE.imageTxPending);
    let sent = 0;
    for (;;) {
      const p = await this.recv(10_000);
      if (p.cmd === CMD.readData || p.cmd === CMD.readData64) {
        const wide = p.cmd === CMD.readData64;
        const offset = wide ? Number(p.view.getBigUint64(16, true)) : p.view.getUint32(12, true);
        const length = wide ? Number(p.view.getBigUint64(24, true)) : p.view.getUint32(16, true);
        if (offset + length > programmer.length) {
          throw new FlashError('usb-protocol', `Sahara asked for bytes ${offset}+${length} beyond the programmer (${programmer.length}).`, 'untouched');
        }
        await this.pipe.write(programmer.subarray(offset, offset + length));
        sent += length;
        onProgress?.(Math.min(sent, programmer.length), programmer.length);
      } else if (p.cmd === CMD.endImageTx) {
        const status = p.view.getUint32(12, true);
        if (status !== 0) {
          throw new FlashError('loader-wrong-device', `The boot ROM refused the programmer (Sahara status 0x${status.toString(16)}).`, 'untouched');
        }
        break;
      } else {
        throw new FlashError('usb-protocol', `Sahara: unexpected 0x${p.cmd.toString(16)} during upload.`, 'untouched');
      }
    }
    await this.pipe.write(packet(CMD.done, []));
    const d = await this.expect(CMD.doneResp);
    this.log(`sahara: programmer accepted (${sent} bytes sent), image tx status ${d.view.getUint32(8, true)}`);
  }

  /** Leaves Sahara without uploading: the device resets (back to whatever boots). */
  async reset(): Promise<void> {
    await this.pipe.write(packet(CMD.reset, []));
    await this.expect(CMD.resetResp).catch(() => undefined);
  }
}
