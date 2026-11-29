// Minimal fastboot for lk2nd (18d1:d00d): getvar and oem, nothing else. In particular no flash, erase or
// `oem unlock`: the tool writes only through EDL, and the bootloader stays as it is.
// Protocol: one ASCII command per bulk OUT; the answer is a 4-byte status (OKAY, FAIL, INFO, DATA) + text.

import { FlashError } from '../core/errors.ts';
import type { FastbootSession } from '../device/gateway.ts';
import type { BulkPipe } from '../usb/pipe.ts';

const ALLOWED_OEM = new Set(['reboot-edl']);
const dec = new TextDecoder();
const enc = new TextEncoder();

export class UsbFastbootSession implements FastbootSession {
  readonly mode = 'fastboot' as const;

  constructor(private readonly pipe: BulkPipe, private readonly log: (l: string) => void = () => undefined) {}

  private async command(cmd: string, timeoutMs = 5000): Promise<string> {
    await this.pipe.write(enc.encode(cmd));
    const info: string[] = [];
    for (;;) {
      const r = dec.decode(await this.pipe.read(timeoutMs));
      const status = r.slice(0, 4);
      const text = r.slice(4);
      if (status === 'INFO') {
        info.push(text);
        this.log(`fastboot: ${text}`);
      } else if (status === 'OKAY') return text;
      else if (status === 'FAIL') throw new FlashError('usb-protocol', `fastboot ${cmd}: ${text || 'failed'}`, 'untouched', { info });
      else throw new FlashError('usb-protocol', `fastboot ${cmd}: unexpected answer "${r.slice(0, 32)}"`, 'untouched');
    }
  }

  getvar(name: string): Promise<string> {
    if (!/^[\w.-]+$/.test(name)) throw new FlashError('internal', `Bad variable name ${name}.`, 'untouched');
    return this.command(`getvar:${name}`);
  }

  async oem(command: string): Promise<void> {
    if (!ALLOWED_OEM.has(command)) throw new FlashError('internal', `fastboot oem ${command} is not allowed by this tool.`, 'untouched');
    try {
      await this.command(`oem ${command}`, 3000);
    } catch (e) {
      // The device may re-enumerate before the OKAY arrives; the caller waits for EDL either way.
      this.log(`fastboot oem ${command}: ${e instanceof Error ? e.message : e}`);
    }
    this.pipe.abandon();
  }

  close(): Promise<void> {
    return this.pipe.close();
  }
}
