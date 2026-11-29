// DeviceGateway over WebUSB (navigator.usb in Chromium, or node-usb's WebUSB class in tools/Electron).
// Three modes, three USB identities:
//   adb       18d1:4ee7 "ThinkView Smart" (LineageOS 24, USB debugging on)   has a USB serial
//   fastboot  18d1:d00d lk2nd                                                has a USB serial
//   edl       05c6:9008 QUSB__BULK                                           no serial
// Chrome keeps a WebUSB permission only for devices with a serial, so ADB and fastboot are asked for
// once, EDL after every new EDL entry (one click on "Choose the device").

import type { AdbCredentialStore } from '@yume-chan/adb';
import { connectAdb } from '../adb/session.ts';
import { DEVICE } from '../core/device-profile.ts';
import { FlashError } from '../core/errors.ts';
import type { LoaderInfo } from '../core/types.ts';
import type { DeviceGateway, DeviceMode, Session } from '../device/gateway.ts';
import { RealEdlSession } from '../edl/session.ts';
import { UsbFastbootSession } from '../fastboot/session.ts';
import { openBulkPipe } from './pipe.ts';

const EDL = DEVICE.usb.edl;
const FB = DEVICE.usb.lk2ndFastboot;
const ADB_IFACE = { classCode: 0xff, subclassCode: 0x42, protocolCode: 0x01 };

const isEdl = (d: USBDevice) => d.vendorId === EDL.vendorId && d.productId === EDL.productId;
const isFastboot = (d: USBDevice) => d.vendorId === FB.vendorId && d.productId === FB.productId;
const hasAdbInterface = (d: USBDevice) =>
  !!d.configurations?.some((c) => c.interfaces.some((i) => i.alternates.some((a) =>
    a.interfaceClass === ADB_IFACE.classCode && a.interfaceSubclass === ADB_IFACE.subclassCode && a.interfaceProtocol === ADB_IFACE.protocolCode)));
/** Other phones may be plugged in too: a ThinkSmart says so in its USB product string. */
const isThinkSmartAdb = (d: USBDevice) => hasAdbInterface(d) && /thinkview|thinksmart/i.test(`${d.productName ?? ''}`) && !isFastboot(d);

const MATCH: Record<DeviceMode, (d: USBDevice) => boolean> = { edl: isEdl, fastboot: isFastboot, adb: isThinkSmartAdb };
const FILTERS: Record<DeviceMode, USBDeviceFilter[]> = {
  edl: [{ vendorId: EDL.vendorId, productId: EDL.productId }],
  fastboot: [{ vendorId: FB.vendorId, productId: FB.productId }],
  adb: [ADB_IFACE],
};

export interface UsbGatewayOptions {
  usb: USB;
  loaderBytes: (info: LoaderInfo) => Promise<Uint8Array>;
  adbCredentials: AdbCredentialStore;
  log?: (line: string) => void;
  /** The mode a "Choose the device" button should ask for, or null. */
  onPermissionNeeded?: (mode: DeviceMode | null) => void;
  /** The device is probably showing "Allow USB debugging?". */
  onAdbAuthWaiting?: (waiting: boolean) => void;
}

export class UsbGateway implements DeviceGateway {
  readonly kind = 'usb' as const;
  readonly canWrite = true;
  permissionFor: DeviceMode | null = null;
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

  get needsPermission(): boolean {
    return this.permissionFor !== null;
  }

  private setPermissionFor(mode: DeviceMode | null) {
    if (this.permissionFor === mode) return;
    this.permissionFor = mode;
    this.opts.onPermissionNeeded?.(mode);
  }

  /** Opens the chooser for the mode being waited for (or all modes). Call from a click handler. */
  async requestPermission(mode: DeviceMode | null = this.permissionFor): Promise<boolean> {
    const filters = mode ? FILTERS[mode] : [...FILTERS.edl, ...FILTERS.fastboot, ...FILTERS.adb];
    try {
      await this.opts.usb.requestDevice({ filters });
      return true;
    } catch {
      return false; // the person closed the chooser
    }
  }

  private async devices(mode: DeviceMode): Promise<USBDevice[]> {
    return (await this.opts.usb.getDevices()).filter(MATCH[mode]);
  }

  private async open(mode: DeviceMode, d: USBDevice): Promise<Session> {
    this.current = d;
    const log = this.opts.log;
    if (mode === 'edl') {
      const pipe = await openBulkPipe(d);
      log?.('usb: opened EDL device (05c6:9008)');
      return new RealEdlSession(pipe, { loaderBytes: this.opts.loaderBytes, log });
    }
    if (mode === 'fastboot') {
      const pipe = await openBulkPipe(d);
      log?.(`usb: opened lk2nd fastboot (18d1:d00d) ${d.serialNumber ?? ''}`);
      return new UsbFastbootSession(pipe, log);
    }
    const s = await connectAdb({ usb: this.opts.usb, device: d, credentials: this.opts.adbCredentials, onAuthWaiting: this.opts.onAdbAuthWaiting, log });
    const product = await s.getprop('ro.product.device');
    if (product !== 'thinksmart') {
      await s.close().catch(() => undefined);
      throw new FlashError('wrong-device', `The ADB device is a "${product}", not a ThinkSmart View on LineageOS 24.`, 'untouched', { product });
    }
    return s;
  }

  private async single(mode: DeviceMode): Promise<USBDevice | null> {
    const found = await this.devices(mode);
    if (found.length > 1) {
      throw new FlashError('multiple-devices', `${found.length} ThinkSmarts are connected (${mode}). ${mode === 'edl' ? 'EDL can’t tell them apart: ' : ''}unplug all but one.`, 'untouched', { count: found.length, mode });
    }
    return found[0] ?? null;
  }

  /**
   * The device in whatever mode it is (EDL first, then fastboot, then ADB). Without any permitted device,
   * the chooser opens (the wizard calls this right after the start click). Nothing → device-timeout, and
   * detect() falls back to "enter EDL by hand".
   */
  async connect(): Promise<Session> {
    for (let attempt = 0; attempt < 2; attempt++) {
      for (const mode of ['edl', 'fastboot', 'adb'] as const) {
        const d = await this.single(mode);
        if (d) return this.open(mode, d);
      }
      if (attempt === 0) await this.requestPermission(null);
    }
    throw new FlashError('device-timeout', 'No ThinkSmart was chosen.', 'untouched', { waitingFor: 'any' });
  }

  async waitFor<M extends DeviceMode>(mode: M, timeoutMs: number, signal?: AbortSignal): Promise<Extract<Session, { mode: M }>> {
    const until = Date.now() + timeoutMs;
    // ADB and fastboot devices we already know come back without a new permission; give them a moment
    // before showing the "Choose the device" button.
    const askAfter = Date.now() + (mode === 'edl' ? 0 : 8000);
    try {
      for (;;) {
        signal?.throwIfAborted();
        const d = await this.single(mode);
        if (d) {
          this.setPermissionFor(null);
          return (await this.open(mode, d)) as Extract<Session, { mode: M }>;
        }
        if (Date.now() > until) throw new FlashError('device-timeout', `No ${mode} device appeared.`, 'untouched', { waitingFor: mode });
        if (Date.now() > askAfter) this.setPermissionFor(mode);
        await new Promise((r) => setTimeout(r, 500));
      }
    } finally {
      this.setPermissionFor(null);
    }
  }

  async count(mode: DeviceMode): Promise<number> {
    return (await this.devices(mode)).length;
  }

  onDisconnect(listener: () => void): () => void {
    this.disconnectListeners.add(listener);
    return () => this.disconnectListeners.delete(listener);
  }
}
