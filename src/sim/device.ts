// A simulated ThinkSmart View behind the DeviceGateway interface. It keeps enough state
// (mode, written partitions, Android packages and settings) to run every flow end to end,
// and its scenario knobs reproduce each failure from the error board.

import type { Clock } from '../core/clock.ts';
import { DEVICE, KIOSK_SATELLITE, SHIZUKU, WRITABLE, type WritablePartition } from '../core/device-profile.ts';
import { KS_IS_DEVICE_OWNER } from '../flows/setup.ts';
import { FlashError } from '../core/errors.ts';
import type { AndroidInfo, GptEntry, LoaderInfo, SaharaInfo, StorageInfo } from '../core/types.ts';
import type {
  AdbSession, DeviceGateway, DeviceMode, EdlSession, FastbootSession, OnProgress, Session, WriteSource,
} from '../device/gateway.ts';
import type { SimScenario } from './scenarios.ts';

type SimMode = DeviceMode | 'off' | 'booting' | 'unplugged';

const MB = 1024 * 1024;
const WRITE_BPS = 34 * MB; // measured with bkerler/edl on build33
const READ_BPS = 38 * MB;
const TICK_MS = 250;

const BACKUP_SIZES: Record<string, number> = {
  gpt: 15 * 512, 'gpt-backup': 14 * 512, emmc: 64 * MB, persist: 32 * MB, modemst1: 1.5 * MB, modemst2: 1.5 * MB, fsg: 1.5 * MB, fsc: 1024,
  devinfo: MB, config: 32 * 1024, oem: WRITABLE.oem.bytes, boot: WRITABLE.boot.bytes,
  vendor: WRITABLE.vendor.bytes, system: WRITABLE.system.bytes,
};

interface AppState {
  granted: Set<string>;
  appops: Set<string>;
}

export interface SimOptions {
  /** Maps the sha256 of a written system image to its device-tree commit (ro.tsv.device_commit after boot). */
  commitForSystemSha?: (sha: string) => string | null;
}

function fakeSha(label: string): string {
  let h = 0x811c9dc5;
  let out = '';
  for (let round = 0; round < 8; round++) {
    for (const ch of label + round) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
    out += h.toString(16).padStart(8, '0');
  }
  return out;
}

export class SimGateway implements DeviceGateway {
  readonly kind = 'simulated' as const;
  readonly canWrite = true;
  mode: SimMode;
  private claimFailedOnce = false;
  private disconnectFired = false;
  private sahara = false;
  private loaderUp = false;
  private readonly disconnectListeners = new Set<() => void>();
  private readonly partitions = new Map<string, { sha: string; bytes: number }>();
  private readonly apps = new Map<string, AppState>();
  private readonly settings = new Map<string, string>();
  private deviceOwner: string | null = null;
  private lockDisabled = false;
  private shizukuRunning = false;
  private whitelist = new Set<string>();
  private commit: string | null;
  private usbDebugging: boolean;
  readonly serial = '0x0c1e4f21';
  readonly adbSerial = 'HUA0SIM4F21';

  constructor(public scenario: SimScenario, private readonly clock: Clock, private readonly opts: SimOptions = {}) {
    this.mode = scenario.start === 'none' ? 'unplugged' : scenario.start;
    this.commit = scenario.installed?.commit ?? null;
    this.usbDebugging = scenario.installed !== null;
    for (const p of Object.keys(WRITABLE)) this.partitions.set(p, { sha: fakeSha(`old-${p}`), bytes: WRITABLE[p as WritablePartition].bytes });
    if (scenario.kioskSatelliteInstalled) {
      this.apps.set(KIOSK_SATELLITE.pkg, {
        granted: new Set(KIOSK_SATELLITE.runtimePermissions.filter((p) => !scenario.notRequested?.includes(p))),
        appops: new Set(KIOSK_SATELLITE.appOps),
      });
      this.apps.set(SHIZUKU.pkg, { granted: new Set(), appops: new Set() });
      this.deviceOwner = KIOSK_SATELLITE.pkg;
      this.shizukuRunning = true;
      for (const k of ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale']) this.settings.set(`global/${k}`, '0.5');
    }
  }

  // ---- gateway ---------------------------------------------------------------------------

  async connect(): Promise<Session> {
    await this.clock.sleep(400);
    if (this.scenario.claimFails && !this.claimFailedOnce) {
      this.claimFailedOnce = true;
      throw new FlashError('usb-claimed', 'Another program is using the device.', 'untouched', {
        raw: "NetworkError: Failed to execute 'claimInterface' on 'USBDevice': Unable to claim interface.",
      });
    }
    if (this.mode === 'unplugged' || this.mode === 'off' || this.mode === 'booting') {
      throw new FlashError('device-timeout', 'No ThinkSmart found on USB.', 'untouched', { waitingFor: 'any' });
    }
    if (this.mode === 'adb' && !this.usbDebugging) {
      throw new FlashError('device-timeout', 'USB debugging is off.', 'untouched', { waitingFor: 'adb' });
    }
    return this.session(this.mode);
  }

  /** The person enters EDL with the button combination (simulated: it just happens after a moment). */
  async waitFor<M extends DeviceMode>(mode: M, timeoutMs: number, signal?: AbortSignal): Promise<Extract<Session, { mode: M }>> {
    if (mode === 'edl' && this.mode === 'unplugged' && !this.scenario.edlNeverAppears) {
      void this.clock.sleep(8000, signal).then(() => { if (this.mode === 'unplugged') this.enterEdl(); }, () => undefined);
    }
    const start = this.clock.now();
    while (this.clock.now() - start < timeoutMs) {
      if (this.mode === mode && (mode !== 'adb' || this.usbDebugging)) return this.session(mode) as Extract<Session, { mode: M }>;
      await this.clock.sleep(TICK_MS, signal);
    }
    throw new FlashError('device-timeout', `No ${mode} device after ${Math.round(timeoutMs / 1000)} s.`, 'untouched', { waitingFor: mode });
  }

  async count(mode: DeviceMode): Promise<number> {
    if (mode === 'fastboot' && this.scenario.twoFastbootDevices) return this.mode === 'fastboot' ? 2 : 1;
    return this.mode === mode ? 1 : 0;
  }

  onDisconnect(listener: () => void): () => void {
    this.disconnectListeners.add(listener);
    return () => this.disconnectListeners.delete(listener);
  }

  // ---- simulation controls -----------------------------------------------------------------

  private enterEdl() {
    this.mode = 'edl';
    this.sahara = false;
    this.loaderUp = false;
  }

  private transition(to: SimMode, afterMs: number) {
    this.mode = 'off';
    void this.clock.sleep(afterMs).then(() => {
      if (to === 'edl') this.enterEdl();
      else this.mode = to;
    });
  }

  private requireMode(mode: SimMode) {
    if (this.mode !== mode) throw new FlashError('disconnected-during-write', `The device is no longer in ${mode} mode.`, 'untouched');
  }

  private session(mode: DeviceMode): Session {
    if (mode === 'adb') return this.adb;
    if (mode === 'fastboot') return this.fastboot;
    return this.edl;
  }

  private async stream(bytes: number, bps: number, onProgress: OnProgress, signal?: AbortSignal, failAt?: number) {
    let done = 0;
    const step = bps * (TICK_MS / 1000);
    onProgress({ bytesDone: 0, bytesTotal: bytes });
    while (done < bytes) {
      await this.clock.sleep(TICK_MS, signal);
      if (this.mode !== 'edl') throw new FlashError('disconnected-during-write', 'The device disconnected.', 'partial-write');
      done = Math.min(bytes, done + step);
      if (failAt !== undefined && done / bytes >= failAt) {
        this.mode = 'unplugged';
        this.disconnectListeners.forEach((l) => l());
        throw new FlashError('disconnected-during-write', 'The device disconnected while writing.', 'partial-write', { fraction: done / bytes });
      }
      onProgress({ bytesDone: done, bytesTotal: bytes });
    }
  }

  // ---- adb ---------------------------------------------------------------------------------

  private readonly adb: AdbSession = {
    mode: 'adb',
    info: async (): Promise<AndroidInfo> => {
      this.requireMode('adb');
      await this.clock.sleep(150);
      return {
        release: '17',
        lineageVersion: this.scenario.installed?.lineage ?? '24.0-sim',
        abi: 'arm64-v8a',
        deviceCommit: this.commit,
        fingerprint: `lineage/lineage_thinksmart/thinksmart:17/${this.commit ?? 'unknown'}:userdebug/test-keys`,
        serial: this.adbSerial,
      };
    },
    getprop: async (key) => {
      this.requireMode('adb');
      await this.clock.sleep(60);
      const props: Record<string, string> = {
        'sys.boot_completed': '1', 'ro.product.cpu.abi': 'arm64-v8a', 'ro.build.version.release': '17',
        'ro.tsv.device_commit': this.commit ?? '', 'ro.kiosk_satellite.legacy_renderer': '1',
      };
      return props[key] ?? '';
    },
    shell: async (command) => {
      this.requireMode('adb');
      await this.clock.sleep(120);
      return this.runShell(command);
    },
    install: async (apk, onProgress) => {
      this.requireMode('adb');
      let done = 0;
      while (done < apk.bytes) {
        await this.clock.sleep(TICK_MS);
        done = Math.min(apk.bytes, done + 30 * MB * (TICK_MS / 1000));
        onProgress?.({ bytesDone: done, bytesTotal: apk.bytes });
      }
      await this.clock.sleep(2500); // package manager
      const pkg = /shizuku/i.test(apk.name) ? SHIZUKU.pkg : KIOSK_SATELLITE.pkg;
      if (!this.apps.has(pkg)) this.apps.set(pkg, { granted: new Set(), appops: new Set() });
    },
    reboot: async (target) => {
      this.requireMode('adb');
      this.shizukuRunning = false;
      if (target === 'bootloader') this.transition('fastboot', 4000);
      else this.transition('adb', 29000);
    },
  };

  private runShell(command: string): { stdout: string; exitCode: number } {
    const ok = (stdout = '') => ({ stdout, exitCode: 0 });
    const fail = (stdout: string, exitCode = 1) => ({ stdout, exitCode });
    let m: RegExpMatchArray | null;
    if ((m = command.match(/^pm grant (\S+) android\.permission\.(\S+)$/))) {
      const app = this.apps.get(m[1]!);
      if (!app) return fail(`Exception occurred while executing 'grant': Unknown package: ${m[1]}`, 255);
      if (this.scenario.notRequested?.includes(m[2]!)) return fail(`Exception occurred while executing 'grant': Package ${m[1]} has not requested permission android.permission.${m[2]}`, 255);
      app.granted.add(m[2]!);
      return ok();
    }
    if ((m = command.match(/^cmd appops set (\S+) (\S+) allow$/))) {
      this.apps.get(m[1]!)?.appops.add(m[2]!);
      return ok();
    }
    if ((m = command.match(/^dumpsys deviceidle whitelist \+(\S+)$/))) {
      this.whitelist.add(m[1]!);
      return ok(`Added: ${m[1]}`);
    }
    if ((m = command.match(/^settings put (global|secure|system) (\S+) (\S+)$/))) {
      this.settings.set(`${m[1]}/${m[2]}`, m[3]!);
      return ok();
    }
    if ((m = command.match(/^settings get (global|secure|system) (\S+)$/))) return ok(this.settings.get(`${m[1]}/${m[2]}`) ?? 'null');
    if ((m = command.match(/^cmd notification allow_listener (\S+)$/))) {
      this.settings.set('listener', m[1]!);
      return ok();
    }
    if ((m = command.match(/^dpm set-device-owner (\S+)$/))) {
      if (this.deviceOwner) return fail('java.lang.IllegalStateException: Trying to set the device owner, but device owner is already set.');
      this.deviceOwner = m[1]!.split('/')[0]!;
      return ok(`Success: Device owner set to package ${m[1]}`);
    }
    if (command === 'locksettings set-disabled true') {
      this.lockDisabled = true;
      return ok('Lock screen disabled set to true');
    }
    if ((m = command.match(/^dumpsys package (\S+) \| sed -n 's\/\^ \*versionName=\/\/p'$/))) {
      // Pre-installed KS is an older build, so the simulated setup updates it; Shizuku is the pinned one.
      if (!this.apps.has(m[1]!)) return ok('');
      return ok(m[1] === SHIZUKU.pkg ? '13.6.0.r1086.2650830c' : '2026.11.30');
    }
    if ((m = command.match(/^cmd appops get (\S+) (\S+)$/))) {
      return ok(`${m[2]}: ${this.apps.get(m[1]!)?.appops.has(m[2]!) ? 'allow' : 'default'}`);
    }
    if ((m = command.match(/^dumpsys package (\S+) \| grep 'android\.permission\.'$/))) {
      // Every special-access permission is requested in the simulator.
      return this.apps.has(m[1]!) ? ok(['SYSTEM_ALERT_WINDOW', 'WRITE_SETTINGS', 'PACKAGE_USAGE_STATS', 'REQUEST_INSTALL_PACKAGES', 'MANAGE_EXTERNAL_STORAGE', 'SCHEDULE_EXACT_ALARM'].map((p) => `      android.permission.${p}`).join('\n')) : fail('');
    }
    if ((m = command.match(/^dumpsys package (\S+) \| grep '?granted=false'?$/))) {
      const app = this.apps.get(m[1]!);
      if (!app) return fail('');
      const missing = KIOSK_SATELLITE.runtimePermissions.filter((p) => !app.granted.has(p) && !this.scenario.notRequested?.includes(p));
      return missing.length ? ok(missing.map((p) => `      android.permission.${p}: granted=false`).join('\n')) : fail('');
    }
    if ((m = command.match(/^pm path (\S+)$/))) {
      return this.apps.has(m[1]!) ? ok(`package:/data/app/~~sim==/${m[1]}-sim==/base.apk`) : fail('');
    }
    if (/libshizuku\.so$/.test(command)) {
      if (!this.apps.has(SHIZUKU.pkg)) return fail('not found', 127);
      this.shizukuRunning = true;
      return ok('info: shizuku_starter exit with 0');
    }
    if (command === 'logcat -b crash -d') {
      const n = this.scenario.appCrashes ?? 0;
      return ok(n ? ['--------- beginning of crash', ...Array.from({ length: n }, (_, i) => `12-01 10:0${i}:00.000  1234  1234 E AndroidRuntime: FATAL EXCEPTION: main\n12-01 10:0${i}:00.000  1234  1234 E AndroidRuntime: Process: com.android.systemui, PID: 1234`)].join('\n') : '');
    }
    if (command === 'pidof shizuku_server') return this.shizukuRunning ? ok('4711') : fail('');
    if (command === KS_IS_DEVICE_OWNER) return this.deviceOwner === KIOSK_SATELLITE.pkg ? ok('') : fail('');
    if (command === 'dumpsys notification') {
      const l = this.settings.get('listener');
      return ok(l ? `  Notification listeners:\n    ComponentInfo{${l.replace('/.', `/${l.split('/')[0]}.`)}}` : '  Notification listeners:');
    }
    if (command === 'locksettings get-disabled') return ok(String(this.lockDisabled));
    if (command === 'dumpsys deviceidle whitelist') return ok([...this.whitelist].map((p) => `user,${p},10123`).join('\n'));
    return fail(`/system/bin/sh: ${command.split(' ')[0]}: inaccessible or not found`, 127);
  }

  // ---- fastboot (lk2nd) ------------------------------------------------------------------------

  private readonly fastboot: FastbootSession = {
    mode: 'fastboot',
    getvar: async (name) => {
      this.requireMode('fastboot');
      await this.clock.sleep(80);
      return ({ product: 'lk2nd-msm8953', 'lk2nd:version': '20.0' } as Record<string, string>)[name] ?? '';
    },
    oem: async (command) => {
      this.requireMode('fastboot');
      if (command !== 'reboot-edl') throw new Error(`unsupported fastboot oem ${command}`);
      await this.clock.sleep(200);
      if (this.scenario.edlNeverAppears) this.mode = 'off';
      else this.transition('edl', 5000);
    },
  };

  // ---- edl (Sahara + Firehose) -----------------------------------------------------------------

  private readonly edl: EdlSession = {
    mode: 'edl',
    identify: async (): Promise<SaharaInfo> => {
      this.requireMode('edl');
      await this.clock.sleep(300);
      this.sahara = true;
      return { hwid: DEVICE.hwid, pkHash: DEVICE.pkHash, serial: this.serial };
    },
    uploadLoader: async (loader: LoaderInfo) => {
      this.requireMode('edl');
      if (!this.sahara) throw new Error('Sahara hello first');
      await this.clock.sleep((loader.bytes / (2 * MB)) * 1000 + 600);
      this.loaderUp = true;
    },
    storage: async (): Promise<StorageInfo> => {
      this.requireLoader();
      await this.clock.sleep(200);
      return { totalSectors: DEVICE.totalSectors, sectorBytes: DEVICE.sectorBytes, memory: 'eMMC' };
    },
    readGpt: async () => {
      this.requireLoader();
      await this.clock.sleep(400);
      const entries: GptEntry[] = Object.values(WRITABLE).map((s) => ({ name: s.name, firstLba: s.firstLba, sectors: s.bytes / 512 }));
      entries.push({ name: 'persist', firstLba: 393216, sectors: 65536 }, { name: 'aboot', firstLba: 262144, sectors: 2048 });
      const primary = this.scenario.gptMismatch
        ? entries.map((e) => (e.name === 'vendor' ? { ...e, firstLba: 4071424 } : e))
        : entries;
      return { primary, backup: primary.map((e) => ({ ...e })) };
    },
    write: async (partition: WritablePartition, source: WriteSource, onProgress, signal) => {
      this.requireLoader();
      const d = this.scenario.disconnectDuring;
      const failAt = d && d.partition === partition && !this.disconnectFired ? d.at : undefined;
      if (failAt !== undefined) this.disconnectFired = true;
      try {
        await this.stream(source.bytes, WRITE_BPS, onProgress, signal, failAt);
      } catch (e) {
        this.partitions.set(partition, { sha: fakeSha(`partial-${partition}`), bytes: source.bytes });
        throw e;
      }
      const corrupt = this.scenario.readbackMismatch === partition && !this.partitions.get(partition)?.sha.startsWith('rewritten');
      this.partitions.set(partition, { sha: corrupt ? fakeSha(`bad-${partition}`) : source.sha256, bytes: source.bytes });
      if (corrupt) this.scenario = { ...this.scenario, readbackMismatch: undefined }; // a rewrite fixes it
      if (partition === 'system') this.pendingSystemSha = source.sha256;
      if (partition === 'userdata') this.wipeAndroid();
    },
    readHash: async (partition, bytes, onProgress, signal) => {
      this.requireLoader();
      await this.stream(bytes, READ_BPS, onProgress, signal);
      const p = this.partitions.get(partition);
      return p && p.bytes === bytes ? p.sha : fakeSha(`range-${partition}-${bytes}`);
    },
    readForBackup: async (partition, onProgress, signal) => {
      this.requireLoader();
      const bytes = BACKUP_SIZES[partition] ?? MB;
      await this.stream(bytes, READ_BPS, onProgress, signal);
      return { bytes, sha256: fakeSha(`backup-${this.serial}-${partition}`) };
    },
    reset: async () => {
      this.requireLoader();
      await this.clock.sleep(300);
      this.mode = 'booting';
      if (this.pendingSystemSha) this.commit = this.opts.commitForSystemSha?.(this.pendingSystemSha) ?? this.commit;
      this.shizukuRunning = false;
      if (this.scenario.bootTimeout) return;
      const firstBoot = !this.usbDebugging;
      void this.clock.sleep(firstBoot ? 70000 : 29000).then(() => {
        this.mode = 'adb';
        // After a clean install the person enables USB debugging by hand (simulated: 20 s later).
        if (firstBoot) void this.clock.sleep(20000).then(() => { this.usbDebugging = true; });
      });
    },
  };

  private pendingSystemSha: string | null = null;

  private requireLoader() {
    this.requireMode('edl');
    if (!this.loaderUp) throw new Error('Firehose loader not running');
  }

  private wipeAndroid() {
    this.apps.clear();
    this.settings.clear();
    this.whitelist.clear();
    this.deviceOwner = null;
    this.lockDisabled = false;
    this.shizukuRunning = false;
    this.usbDebugging = false;
  }
}
