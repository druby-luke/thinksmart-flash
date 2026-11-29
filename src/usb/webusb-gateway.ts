// DeviceGateway over WebUSB (navigator.usb in Chromium, or node-usb's WebUSB class in tools/Electron).
// P1: EDL only. ADB and fastboot (software EDL entry, boot wait, setup) arrive in P4; until then
// the person enters EDL with the buttons, and the flash step stays locked (canWrite = false).

import { DEVICE } from '../core/device-profile.ts';
import { FlashError } from '../core/errors.ts';
import type { LoaderInfo } from '../core/types.ts';
import type { DeviceGateway, DeviceMode, Session } from '../device/gateway.ts';
import { RealEdlSession } from '../edl/session.ts';
import { openBulkPipe } from './pipe.ts';

const EDL = DEVICE.usb.edl;
const isEdl = (d: USBDevice) => d.vendorId === EDL.vendorId && d.productId === EDL.productId;

export interface UsbGatewayOptions {
  usb: USB;
  loaderBytes: (info: LoaderInfo) => Promise<Uint8Array>;
  log?: (line: string) => void;
  /** Called when needsPermission changes, so the UI can show the "Choose device" button. */
  onPermissionNeeded?: (needed: boolean) => void;
}

export class UsbGateway implements DeviceGateway {
  readonly kind = 'usb' as const;
  readonly canWrite = false;
  needsPermission = false;
  private readonly disconnectListeners = new Set<() => void>();
  private current: USBDevice | null = null;

  constructor(private readonly opts: UsbGatewayOptions) {
    opts.usb.addEventListener('disconnect', (e) => {
      if (this.current && (e as USBConnectionEvent).device === this.current) {
        this.current = null;
        this.disconnectListeners.forEach((l) => l());
      }
    });
  }

  private setNeedsPermission(v: boolean) {
    if (this.needsPermission === v) return;
    this.needsPermission = v;
    this.opts.onPermissionNeeded?.(v);
  }

  async requestPermission(): Promise<boolean> {
    try {
      await this.opts.usb.requestDevice({ filters: [{ vendorId: EDL.vendorId, productId: EDL.productId }] });
      return true;
    } catch {
      return false; // the person closed the chooser
    }
  }

  private async edlDevices(): Promise<USBDevice[]> {
    return (await this.opts.usb.getDevices()).filter(isEdl);
  }

  private async open(d: USBDevice): Promise<RealEdlSession> {
    this.current = d;
    const pipe = await openBulkPipe(d);
    this.opts.log?.(`usb: opened ${d.manufacturerName ?? ''} ${d.productName ?? ''} (05c6:9008)`.replace(/\s+/g, ' '));
    return new RealEdlSession(pipe, { loaderBytes: this.opts.loaderBytes, log: this.opts.log });
  }

  /**
   * A device we already have permission for; otherwise the chooser (works because the wizard calls
   * this right after the start click). Nothing picked → device-timeout, and detect() falls back to
   * "enter EDL by hand" + waitFor('edl').
   */
  async connect(): Promise<Session> {
    let found = await this.edlDevices();
    if (found.length === 0) {
      await this.requestPermission();
      found = await this.edlDevices();
    }
    if (found.length > 1) throw new FlashError('multiple-devices', `${found.length} EDL devices are connected. EDL can't tell them apart: unplug all but one.`, 'untouched', { count: found.length });
    if (found.length === 0) throw new FlashError('device-timeout', 'No ThinkSmart in EDL was chosen.', 'untouched', { waitingFor: 'edl' });
    return this.open(found[0]!);
  }

  async waitFor<M extends DeviceMode>(mode: M, timeoutMs: number, signal?: AbortSignal): Promise<Extract<Session, { mode: M }>> {
    if (mode !== 'edl') {
      throw new FlashError('internal', `Talking to the device over ${mode} arrives in P4. Put it in EDL with the buttons instead.`, 'untouched');
    }
    const until = Date.now() + timeoutMs;
    this.setNeedsPermission(true);
    try {
      for (;;) {
        signal?.throwIfAborted();
        const found = await this.edlDevices();
        if (found.length > 1) throw new FlashError('multiple-devices', `${found.length} EDL devices are connected. Unplug all but one.`, 'untouched', { count: found.length });
        if (found.length === 1) return (await this.open(found[0]!)) as unknown as Extract<Session, { mode: M }>;
        if (Date.now() > until) throw new FlashError('device-timeout', 'No EDL device appeared.', 'untouched', { waitingFor: 'edl' });
        await new Promise((r) => setTimeout(r, 500));
      }
    } finally {
      this.setNeedsPermission(false);
    }
  }

  async count(mode: DeviceMode): Promise<number> {
    return mode === 'edl' ? (await this.edlDevices()).length : 0;
  }

  onDisconnect(listener: () => void): () => void {
    this.disconnectListeners.add(listener);
    return () => this.disconnectListeners.delete(listener);
  }
}
