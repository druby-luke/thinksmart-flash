// The device boundary. Flows only talk to these interfaces; the simulator (src/sim) implements
// them now, the real WebUSB/node-usb protocol code (Sahara, Firehose, fastboot, adb) implements them in P1-P4.

import type { WritablePartition } from '../core/device-profile.ts';
import type { AndroidInfo, GptEntry, LoaderInfo, SaharaInfo, StorageInfo } from '../core/types.ts';

export type DeviceMode = 'adb' | 'fastboot' | 'edl';

export interface Progress {
  bytesDone: number;
  bytesTotal: number;
}
export type OnProgress = (p: Progress) => void;

export interface AdbSession {
  readonly mode: 'adb';
  info(): Promise<AndroidInfo>;
  getprop(key: string): Promise<string>;
  /** Runs a shell command, resolves with stdout + exit code. */
  shell(command: string): Promise<{ stdout: string; exitCode: number }>;
  /** Installs (or updates, keeping data) an APK. `data` holds the verified bytes; the simulator needs none. */
  install(apk: { name: string; bytes: number; sha256: string; data?: Uint8Array }, onProgress?: OnProgress): Promise<void>;
  reboot(target?: 'bootloader'): Promise<void>;
}

export interface FastbootSession {
  readonly mode: 'fastboot';
  getvar(name: string): Promise<string>;
  oem(command: string): Promise<void>;
}

/** A source of bytes to write. The real implementation streams (and expands sparse images). */
export interface WriteSource {
  name: string;
  /** Bytes that end up on the eMMC. */
  bytes: number;
  /** sha256 of those bytes. */
  sha256: string;
  /** The bytes themselves (expanded if sparse). Real devices need it; the simulator doesn't. */
  open?: () => Promise<AsyncIterable<Uint8Array>>;
}

export interface EdlSession {
  readonly mode: 'edl';
  /** Sahara hello: hardware identity, before any upload. */
  identify(): Promise<SaharaInfo>;
  uploadLoader(loader: LoaderInfo): Promise<void>;
  storage(): Promise<StorageInfo>;
  /** Primary and backup GPT entries (read only, there is no GPT write). */
  readGpt(): Promise<{ primary: GptEntry[]; backup: GptEntry[] }>;
  write(partition: WritablePartition, source: WriteSource, onProgress: OnProgress, signal?: AbortSignal): Promise<void>;
  /** Reads the first `bytes` of a partition and returns their sha256. */
  readHash(partition: string, bytes: number, onProgress: OnProgress, signal?: AbortSignal): Promise<string>;
  /**
   * Reads a whole partition (or 'gpt' / 'gpt-backup', or 'emmc' for the full 7.3 GB disk) for a backup; returns its size and sha256.
   * With a sink, the bytes are handed over in order (awaited, so a slow disk slows the read).
   */
  readForBackup(partition: string, onProgress: OnProgress, signal?: AbortSignal, sink?: (chunk: Uint8Array) => void | Promise<void>): Promise<{ bytes: number; sha256: string }>;
  reset(): Promise<void>;
  /** Releases the USB interface (the device stays in EDL). */
  close?(): Promise<void>;
}

export type Session = AdbSession | FastbootSession | EdlSession;

export interface DeviceGateway {
  readonly kind: 'simulated' | 'usb';
  /** False while the real transport is read-only (P1/P2): the flash step stays locked. */
  readonly canWrite: boolean;
  /**
   * Browser only: opens the WebUSB chooser. Must run inside a click handler. Devices without a USB
   * serial (EDL) lose their permission when they re-enumerate, so each new EDL entry needs one pick.
   */
  requestPermission?(): Promise<boolean>;
  /** True while waitFor() is waiting for a device it may not see without a new permission. */
  readonly needsPermission?: boolean;
  /** Asks the user to pick a device (WebUSB chooser) or returns the one that is already there. */
  connect(): Promise<Session>;
  /** Waits for the device to show up in a mode (after a reboot / re-enumeration). */
  waitFor<M extends DeviceMode>(mode: M, timeoutMs: number, signal?: AbortSignal): Promise<Extract<Session, { mode: M }>>;
  /** How many devices in that mode are attached right now. */
  count(mode: DeviceMode): Promise<number>;
  /** Fires when the device disappears (unplug, reboot). */
  onDisconnect(listener: () => void): () => void;
}
