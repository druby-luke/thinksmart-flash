// Simulated host parts: a loader and image verifier for the simulator, and an in-memory
// host for tests and for machines without a flash/ folder.

import type { Clock } from '../core/clock.ts';
import { DEVICE, KNOWN_GOOD_LOADERS, SHIZUKU_APK } from '../core/device-profile.ts';
import type { ImageFile, ImageSet, LoaderInfo } from '../core/types.ts';
import type { Installed, Unit } from '../core/units.ts';
import type { ApkKey, ApkRelease, BackupSummary, BackupWriter, Host, ImageVerifier } from '../host/host.ts';
import type { SimScenario } from './scenarios.ts';

export function simLoader(kind: SimScenario['loader'] = 'known-good'): LoaderInfo | null {
  if (kind === 'missing') return null;
  const knownSha = Object.keys(KNOWN_GOOD_LOADERS)[0]!;
  return {
    fileName: 'prog_emmc_firehose_8953_ddr.mbn',
    bytes: 377196,
    sha256: kind === 'unknown' ? '04e7f2f9495a2e7c70848a3587ee6336c9ab58e27f3153c1513a83d79133f5c6' : knownSha,
    rootCertSha256: kind === 'wrong-device' ? '7d1e5c0a9b3f4e21d8c6a7b5e4f3d2c1b0a9f8e7d6c5b4a3928170f6e5d409a2' : DEVICE.pkHash,
    isArmElf32: true,
    segments: 9,
    certificates: 3,
    source: 'simulated',
  };
}

/** Pretends to hash the file at disk speed and returns the catalog hash (or a wrong one for the corrupt scenario). */
export class SimVerifier implements ImageVerifier {
  constructor(private readonly clock: Clock, private readonly corruptFile?: string) {}

  async verify(_set: ImageSet, file: ImageFile, onProgress: (done: number, total: number) => void, signal?: AbortSignal): Promise<string> {
    const bps = 400 * 1024 * 1024;
    let done = 0;
    while (done < file.bytes) {
      await this.clock.sleep(250, signal);
      done = Math.min(file.bytes, done + bps / 4);
      onProgress(done, file.bytes);
    }
    return file.name === this.corruptFile ? '0c91e2d4' + file.sha256.slice(8, 58) + '77b0a1' : file.sha256;
  }
}

/** Sample sets that mirror flash/flash-images-build33 and build15-clean, for tests and empty machines. */
export const SAMPLE_SETS: ImageSet[] = [
  {
    tag: 'flash-images-build33', build: 33, kind: 'update', verifiedOnTestUnit: true, modified: '2026-11-29T14:09:00Z',
    commit: { sha: '8dde5d4', subject: 'b33: kernel 0059 drm/msm/dpu QSEED2 scaler (msm8953 VIG pipe)' },
    files: [
      { name: 'boot.img', bytes: 33554432, sha256: '561af4f1df26e28c82eb8294997a9a7044e92aba97351f75de61dd3a2af2783a' },
      { name: 'system.img', bytes: 1194074112, sha256: 'b37f1af6a8032e1f60c22a66ddd1d9965a163dba709061e2d80e94b2582a7146' },
      { name: 'vendor.img', bytes: 402653184, sha256: '2de66cfc57a5bffc6947ed6626d2f2ccac14a488c600bd3eefcd448aafb5a03b' },
    ],
  },
  {
    tag: 'flash-images-build15-clean', build: 15, kind: 'clean', verifiedOnTestUnit: true, modified: '2026-11-24T16:51:00Z',
    commit: { sha: 'd82a4cd', subject: 'b15: CPU idle via PM QoS hint + LAUNCH' },
    files: [
      { name: 'boot.img', bytes: 33554432, sha256: 'a1'.repeat(32) },
      { name: 'system.img', bytes: 1180000256, sha256: 'b2'.repeat(32) },
      { name: 'vendor.img', bytes: 402653184, sha256: 'c3'.repeat(32) },
      { name: 'userdata-wipe.img', bytes: 9437184, sha256: 'd4'.repeat(32), expanded: { bytes: 4290220032, sha256: '6baca20289c907680478f4f0f6a3211f35611b43994fce0bcef127b54967fb41' } },
      { name: 'cache-wipe.img', bytes: 2195456, sha256: 'e5'.repeat(32), expanded: { bytes: 132120576, sha256: '922f451f275637d556410094a5f1706da7add2471197085a85b6339a4029c16c' } },
      { name: 'metadata-wipe.img', bytes: 1105920, sha256: 'f6'.repeat(32), expanded: { bytes: 104857600, sha256: '6ab768235fbec35b1363fbcf75d0ec48b2ebfc7d783b1c7f67baa04b204a720b' } },
    ],
  },
];

export class MemoryHost implements Host {
  readonly backups = new Map<string, BackupSummary>();
  readonly reports: unknown[] = [];

  readonly units: Unit[];

  constructor(private readonly opts: { sets?: ImageSet[]; loader?: LoaderInfo | null; units?: Unit[] } = {}) {
    this.units = structuredClone(opts.units ?? []);
  }

  // The same rules as server/units.ts, in memory.
  async listUnits() { return structuredClone(this.units); }
  async updateUnit(serial: string, patch: { name?: string; role?: 'test' | 'normal' }) {
    const u = this.units.find((x) => x.serial === serial);
    if (!u) throw new Error('unknown unit');
    if (patch.name) u.name = patch.name;
    if (patch.role === 'test') for (const x of this.units) x.role = x === u ? 'test' : 'normal';
    else if (patch.role) u.role = patch.role;
    return structuredClone(u);
  }
  async recordInstall(serial: string, run: Installed & { adbSerial?: string }) {
    let u = this.units.find((x) => x.serial === serial);
    if (!u) {
      u = { serial, name: `Unit ${this.units.length + 1}`, role: this.units.length === 0 ? 'test' : 'normal', history: [] };
      this.units.push(u);
    }
    const { adbSerial, ...inst } = run;
    if (adbSerial) u.adbSerial = adbSerial;
    u.history.push(inst);
    if (inst.verified && inst.bootSeconds !== null) u.installed = inst;
    return structuredClone(u);
  }

  async listSets() { return this.opts.sets ?? SAMPLE_SETS; }
  async getLoader() { return this.opts.loader === undefined ? simLoader() : this.opts.loader; }
  async getLoaderBytes() { return new Uint8Array(0); }
  async findBackup(serial: string) { return [...this.backups.values()].find((b) => b.serial === serial && b.complete) ?? null; }

  async createBackup(serial: string, label: string): Promise<BackupWriter> {
    const dir = `mem/${serial}-${label}`;
    const files: BackupSummary['files'] = [];
    return {
      dir,
      addFile: async (name, bytes, sha256) => { files.push({ name, bytes, sha256 }); },
      finish: async () => {
        const s: BackupSummary = { dir, serial, created: new Date().toISOString(), complete: true, files };
        this.backups.set(dir, s);
        return s;
      },
    };
  }

  async apkRelease(key: ApkKey): Promise<ApkRelease> {
    return key === 'shizuku'
      ? { ...SHIZUKU_APK }
      : { version: '2026.11.37', name: 'kiosk-satellite-2026.11.37.arm64-v8a.apk', bytes: 117967869, sha256: 'e8d1c5c97ed711c57b85fd561a3bc536e3eac76325526560c73988be99b3ac7d', url: 'sim://kiosk-satellite' };
  }

  async saveReport(tag: string, report: unknown) {
    this.reports.push(report);
    return `mem/${tag}/flash-summary.json`;
  }
}
