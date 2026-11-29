// ADB over WebUSB via Tango (@yume-chan/adb, MIT). We use it for: properties, shell commands, reboot to
// the bootloader (software EDL entry), and (P5) installing Kiosk Satellite.

import { Adb, AdbDaemonTransport, type AdbCredentialStore } from '@yume-chan/adb';
import { AdbDaemonWebUsbDevice, AdbDaemonWebUsbDeviceManager } from '@yume-chan/adb-daemon-webusb';
import { PackageManager } from '@yume-chan/android-bin';
import { ReadableStream } from '@yume-chan/stream-extra';
import { FlashError } from '../core/errors.ts';
import type { AndroidInfo } from '../core/types.ts';
import type { AdbSession, OnProgress } from '../device/gateway.ts';

export interface AdbConnectOptions {
  usb: USB;
  device: USBDevice;
  credentials: AdbCredentialStore;
  /** Called with true when authentication takes long: the device is probably showing "Allow USB debugging?". */
  onAuthWaiting?: (waiting: boolean) => void;
  log?: (line: string) => void;
}

export async function connectAdb(o: AdbConnectOptions): Promise<UsbAdbSession> {
  const manager = new AdbDaemonWebUsbDeviceManager(o.usb);
  const found = (await manager.getDevices()).find((d) => d.raw === o.device);
  if (!found) throw new FlashError('device-timeout', 'The device has no ADB interface (USB debugging off?).', 'untouched', { waitingFor: 'adb' });
  let connection;
  for (let attempt = 0; ; attempt++) {
    try {
      connection = await found.connect();
      break;
    } catch (e) {
      if (!(e instanceof AdbDaemonWebUsbDevice.DeviceBusyError)) throw e;
      // A desktop service may be probing the new device for a moment (see openBulkPipe); the adb server
      // holds it for good, so give up after a few seconds.
      if (attempt >= 12) throw new FlashError('usb-claimed', 'Another program (usually the adb server) is using the device.', 'untouched');
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  const slow = setTimeout(() => o.onAuthWaiting?.(true), 1500);
  try {
    const transport = await AdbDaemonTransport.authenticate({ serial: found.serial, connection, credentialStore: o.credentials });
    o.log?.(`adb: connected to ${found.serial} (${transport.banner.product ?? ''} ${transport.banner.model ?? ''})`.replace(/\s+\)/, ')'));
    return new UsbAdbSession(new Adb(transport));
  } finally {
    clearTimeout(slow);
    o.onAuthWaiting?.(false);
  }
}

export class UsbAdbSession implements AdbSession {
  readonly mode = 'adb' as const;

  constructor(readonly adb: Adb) {}

  get serial(): string {
    return this.adb.serial;
  }

  getprop(key: string): Promise<string> {
    return this.adb.getProp(key).then((v) => v.trim());
  }

  async info(): Promise<AndroidInfo> {
    const [release, lineageVersion, abi, commit, fingerprint, serial] = await Promise.all(
      ['ro.build.version.release', 'ro.lineage.version', 'ro.product.cpu.abi', 'ro.tsv.device_commit', 'ro.build.fingerprint', 'ro.serialno'].map((k) => this.getprop(k)),
    );
    return { release: release!, lineageVersion: lineageVersion!, abi: abi!, deviceCommit: commit || null, fingerprint: fingerprint!, serial: serial || this.serial };
  }

  async shell(command: string): Promise<{ stdout: string; exitCode: number }> {
    const sp = this.adb.subprocess.shellProtocol;
    if (sp) {
      const r = await sp.spawnWaitText(command);
      return { stdout: r.stdout + r.stderr, exitCode: r.exitCode };
    }
    // Old devices without the shell protocol: no exit code, so ask the shell for it.
    const out = await this.adb.subprocess.noneProtocol.spawnWaitText(`${command}; echo "__exit=$?"`);
    const m = out.match(/__exit=(\d+)\s*$/);
    return { stdout: out.replace(/__exit=\d+\s*$/, ''), exitCode: m ? Number(m[1]) : 0 };
  }

  /** Streams the APK to `pm install` (an update keeps the app's data). `data` must already be verified. */
  async install(apk: { name: string; bytes: number; sha256: string; data?: Uint8Array }, onProgress?: OnProgress): Promise<void> {
    const data = apk.data;
    if (!data || data.length !== apk.bytes) throw new FlashError('setup-failed', `No verified bytes for ${apk.name}.`, 'written-verified');
    const piece = 256 * 1024;
    let o = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (o >= data.length) {
          controller.close();
          return;
        }
        const end = Math.min(o + piece, data.length);
        controller.enqueue(data.subarray(o, end));
        o = end;
        onProgress?.({ bytesDone: o, bytesTotal: data.length });
      },
    });
    try {
      await new PackageManager(this.adb).installStream(data.length, stream);
    } catch (e) {
      throw new FlashError('setup-failed', `Installing ${apk.name} failed: ${e instanceof Error ? e.message : e}`, 'written-verified');
    }
  }

  async reboot(target?: 'bootloader'): Promise<void> {
    try {
      await this.adb.power.reboot(target ?? '');
    } catch {
      // The connection drops while the device reboots; that's the expected outcome.
    }
    await this.adb.close().catch(() => undefined);
  }

  close(): Promise<void> {
    return this.adb.close();
  }
}
