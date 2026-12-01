import { describe, expect, it } from 'vitest';
import { ScaledClock } from '../src/core/clock.ts';
import { DEVICE, UPDATE_ORDER } from '../src/core/device-profile.ts';
import { checkLoader } from '../src/core/loader-checks.ts';
import { checkGpt, planWrites } from '../src/core/plan.ts';
import type { LoaderInfo } from '../src/core/types.ts';
import { parseCrashBuffer } from '../src/flows/boot.ts';
import { FlashSession } from '../src/flows/session.ts';
import { PRESETS } from '../src/flows/setup.ts';
import { SimGateway } from '../src/sim/device.ts';
import { MemoryHost, SAMPLE_SETS, SimVerifier, simLoader } from '../src/sim/host.ts';
import { scenarioById } from '../src/sim/scenarios.ts';

const FAST = 20000; // a 2-minute flash takes a few milliseconds

function make(scenarioId: string, hostOpts: ConstructorParameters<typeof MemoryHost>[0] = {}) {
  const clock = new ScaledClock(FAST);
  const scenario = scenarioById(scenarioId);
  const sets = SAMPLE_SETS;
  const gateway = new SimGateway(scenario, clock, {
    commitForSystemSha: (sha) => sets.find((s) => s.files.some((f) => f.sha256 === sha))?.commit?.sha ?? null,
  });
  const host = new MemoryHost({ loader: simLoader(scenario.loader), ...hostOpts });
  const session = new FlashSession({ gateway, host, verifier: new SimVerifier(clock, scenario.imageCorrupt), clock });
  return { session, host, gateway };
}

async function toFlash(session: FlashSession, tag: string, mode: 'update' | 'clean') {
  await session.loadSets();
  session.selectSet(tag);
  session.setMode(mode);
  await session.start(mode);
  if (session.getSnapshot().error) return;
  if (!session.getSnapshot().backup) await session.makeBackup(false);
  session.useExistingBackup();
  await session.flash();
}

describe('pure checks', () => {
  it('counts Java and native crashes in the crash buffer', () => {
    const buf = [
      '--------- beginning of crash',
      '12-01 10:00:00.000  1234  1234 E AndroidRuntime: FATAL EXCEPTION: main',
      '12-01 10:00:00.000  1234  1234 E AndroidRuntime: Process: com.android.systemui, PID: 1234',
      '12-01 10:00:01.000  2222  2222 F DEBUG   : pid: 2222, tid: 2222, name: surfaceflinger  >>> /system/bin/surfaceflinger <<<',
    ].join('\n');
    expect(parseCrashBuffer(buf)).toEqual({ count: 2, processes: ['com.android.systemui', '/system/bin/surfaceflinger'] });
    expect(parseCrashBuffer('')).toEqual({ count: 0, processes: [] });
  });

  it('update plan writes only system, vendor, boot; boot last', () => {
    const plan = planWrites(SAMPLE_SETS[0]!, 'update');
    expect(plan.map((p) => p.partition)).toEqual(UPDATE_ORDER);
  });
  it('clean plan uses expanded sizes and hashes for wipe images', () => {
    const plan = planWrites(SAMPLE_SETS[1]!, 'clean');
    expect(plan.map((p) => p.partition)).toEqual(['system', 'vendor', 'userdata', 'cache', 'oem', 'boot']);
    const ud = plan.find((p) => p.partition === 'userdata')!;
    expect(ud.writtenBytes).toBe(4290220032);
    expect(ud.expectedSha256).toBe('6baca20289c907680478f4f0f6a3211f35611b43994fce0bcef127b54967fb41');
  });
  it('an update set cannot do a clean install', () => {
    expect(() => planWrites(SAMPLE_SETS[0]!, 'clean')).toThrow(/update set/);
  });
  it('loader checks: root cert must equal PK_HASH, unknown hash needs confirmation', () => {
    const good = simLoader('known-good')!;
    expect(checkLoader(good, DEVICE.pkHash)).toMatchObject({ ok: true, knownGood: true });
    expect(checkLoader(simLoader('unknown')!, DEVICE.pkHash)).toMatchObject({ ok: true, knownGood: false });
    expect(checkLoader(simLoader('wrong-device')!, DEVICE.pkHash)).toMatchObject({ ok: false, reason: 'wrong-device' });
    const notElf: LoaderInfo = { ...good, isArmElf32: false };
    expect(checkLoader(notElf, DEVICE.pkHash)).toMatchObject({ ok: false, reason: 'not-a-loader' });
  });
  it('GPT check catches a moved partition and differing copies', () => {
    const ok = [{ name: 'boot', firstLba: 790528, sectors: 65536 }, { name: 'system', firstLba: 923648, sectors: 3145728 },
      { name: 'vendor', firstLba: 4069376, sectors: 786432 }, { name: 'cache', firstLba: 4980736, sectors: 258048 },
      { name: 'oem', firstLba: 5307456, sectors: 204800 }, { name: 'userdata', firstLba: 6890512, sectors: 8379343 }];
    expect(checkGpt(ok, ok)).toEqual({ ok: true });
    const moved = ok.map((e) => (e.name === 'vendor' ? { ...e, firstLba: 4071424 } : e));
    expect(checkGpt(moved, moved).ok).toBe(false);
    expect(checkGpt(ok, moved).ok).toBe(false);
  });
});

describe('simulated device, end to end', () => {
  it('update from b32: detect → backup → flash → VERIFY OK → boot → setup', async () => {
    const { session, host } = make('update');
    await toFlash(session, 'flash-images-build33', 'update');
    let s = session.getSnapshot();
    expect(s.error).toBeNull();
    expect(s.verifyRows?.every((r) => r.ok)).toBe(true);
    expect(s.tasks.flash.filter((t) => t.id.startsWith('write-')).map((t) => t.id)).toEqual(['write-system', 'write-vendor', 'write-boot']);
    await session.reboot();
    s = session.getSnapshot();
    expect(s.error).toBeNull();
    expect(s.androidAfter?.deviceCommit).toBe('8dde5d4');
    expect(s.tasks.boot.find((t) => t.id === 'shizuku')?.detail).toBe('restarted after reboot');
    session.toSetup();
    await session.applySetup({ ...PRESETS.kiosk, owner: true, lock: true, anim: '0' });
    s = session.getSnapshot();
    expect(s.error).toBeNull();
    expect(s.setupResults?.find((r) => r.id === 'verify')?.status).toBe('done');
    expect(s.setupResults?.find((r) => r.id === 'owner')?.detail).toBe('already device owner');
    expect(s.setupResults?.find((r) => r.id === 'perms')?.detail).toMatch(/1 skipped/);
    await session.finish();
    expect(host.reports).toHaveLength(1);
  });

  it('clean install from 15.1: manual EDL, fresh backup, 6 partitions, USB debugging after first boot', async () => {
    const { session, host } = make('clean-from-151');
    await toFlash(session, 'flash-images-build15-clean', 'clean');
    let s = session.getSnapshot();
    expect(s.error).toBeNull();
    expect(host.backups.size).toBe(1);
    expect(s.tasks.backup.filter((t) => t.tag === 'unit-only').map((t) => t.id)).toContain('persist');
    expect(s.verifyRows).toHaveLength(6);
    await session.reboot();
    s = session.getSnapshot();
    expect(s.error).toBeNull();
    session.toSetup();
    await session.applySetup({ ...PRESETS.kiosk, owner: true, lock: false, anim: null });
    expect(session.getSnapshot().setupResults?.find((r) => r.id === 'owner')?.detail).toBe('set');
  });

  it('the full-dump checkbox really adds the whole eMMC to the backup', async () => {
    const { session, host } = make('clean-from-151');
    await session.loadSets();
    await session.start('clean');
    await session.makeBackup(true);
    const s = session.getSnapshot();
    expect(s.error).toBeNull();
    expect(s.tasks.backup.find((t) => t.id === 'emmc')).toMatchObject({ status: 'done', label: 'full eMMC' });
    const files = [...host.backups.values()][0]!.files.map((f: { name: string }) => f.name);
    expect(files).toContain('full-emmc.bin');
    expect(s.backup?.dir).toMatch(/-full$/);
  });

  it('after "unknown loader", confirming continues on the same EDL session (Sahara\'s hello is used up)', async () => {
    const { session } = make('loader-unknown');
    await session.loadSets();
    await session.start('update');
    expect(session.getSnapshot().error?.code).toBe('loader-unknown');
    await session.confirmUnknownLoader();
    const s = session.getSnapshot();
    expect(s.error).toBeNull();
    expect(s.tasks.detect.find((t) => t.id === 'identity')?.detail).toMatch(/checked before/);
    expect(s.tasks.detect.find((t) => t.id === 'adb')?.detail).toMatch(/Still in EDL from the last attempt/);
  });

  it('flashing is locked without a backup', async () => {
    const { session } = make('update');
    await session.loadSets();
    await session.start('update');
    session.useExistingBackup(); // there is none
    await session.flash();
    expect(session.getSnapshot().error?.code).toBe('backup-required');
  });

  const failures: [string, string, string][] = [
    ['usb-claimed', 'usb-claimed', 'untouched'],
    ['gpt-mismatch', 'gpt-mismatch', 'untouched'],
    ['loader-wrong', 'loader-wrong-device', 'untouched'],
    ['loader-unknown', 'loader-unknown', 'untouched'],
    ['two-fastboot', 'multiple-devices', 'untouched'],
    ['image-corrupt', 'image-corrupt', 'untouched'],
    ['readback-mismatch', 'readback-mismatch', 'written-unverified'],
    ['disconnect', 'disconnected-during-write', 'partial-write'],
  ];
  for (const [scenario, code, safety] of failures) {
    it(`${scenario} → ${code} (${safety})`, async () => {
      const { session } = make(scenario);
      await toFlash(session, 'flash-images-build33', 'update');
      const e = session.getSnapshot().error;
      expect(e?.code).toBe(code);
      expect(e?.safety).toBe(safety);
    });
  }

  it('readback mismatch: rewriting the bad partition gives VERIFY OK', async () => {
    const { session } = make('readback-mismatch');
    await toFlash(session, 'flash-images-build33', 'update');
    expect(session.getSnapshot().error?.details.rows).toBeDefined();
    await session.rewrite(['vendor']);
    expect(session.getSnapshot().error).toBeNull();
    expect(session.getSnapshot().verifyRows?.every((r) => r.ok)).toBe(true);
  });

  it('disconnect reports written / partial / not started, and reconnecting recovers', async () => {
    const { session } = make('disconnect');
    await toFlash(session, 'flash-images-build33', 'update');
    const d = session.getSnapshot().error!.details;
    expect(d.written).toEqual(['system']);
    expect(d.partial).toBe('vendor');
    expect(d.notStarted).toEqual(['boot']);
    await session.reconnectAndFlash();
    expect(session.getSnapshot().error).toBeNull();
    expect(session.getSnapshot().verifyRows?.every((r) => r.ok)).toBe(true);
  });

  it('unknown loader works after the typed confirmation', async () => {
    const { session } = make('loader-unknown');
    await session.loadSets();
    await session.start('update');
    expect(session.getSnapshot().error?.code).toBe('loader-unknown');
    await session.confirmUnknownLoader();
    expect(session.getSnapshot().error).toBeNull();
  });

  it('usb-claimed: retry works once the other program lets go', async () => {
    const { session } = make('usb-claimed');
    await session.loadSets();
    await session.start('update');
    expect(session.getSnapshot().error?.code).toBe('usb-claimed');
    await session.retry();
    expect(session.getSnapshot().error).toBeNull();
  });

  it('boot timeout after a verified write', async () => {
    const { session } = make('boot-timeout');
    await toFlash(session, 'flash-images-build33', 'update');
    await session.reboot();
    expect(session.getSnapshot().error).toMatchObject({ code: 'boot-timeout', safety: 'written-verified' });
  });

  it('edl never appears → device-timeout', async () => {
    const { session } = make('edl-timeout');
    await session.loadSets();
    await session.start('clean');
    expect(session.getSnapshot().error?.code).toBe('device-timeout');
  });
});

describe('setup screen starts from the device', () => {
  it('reads the animation scale, the KS version and the ROM renderer flag, and changes nothing', async () => {
    const { session } = make('update');
    await session.startSetupOnly();
    const ds = session.getSnapshot().deviceSetup;
    expect(ds).toMatchObject({ anim: '0.5', animRaw: '0.5', ksVersion: '2026.11.30', legacyRendererByRom: true });
  });
});

describe('units registry, gate and rollback (P7 part B)', () => {
  const SIM_SERIAL = '0x0c1e4f21';
  const untested34 = { ...SAMPLE_SETS[0]!, tag: 'flash-images-build34', build: 34, verifiedOnTestUnit: false };
  const good = (tag: string, build: number) => ({ tag, build, commit: null, at: '2026-11-29T10:00:00Z', verified: true, bootSeconds: 30 });
  const writes = (session: FlashSession) => session.getSnapshot().tasks.flash.filter((t) => t.id.startsWith('write-') && t.status !== 'pending');

  it('the first unit becomes the test unit, and the install is recorded after the boot', async () => {
    const { session, host } = make('update');
    await toFlash(session, 'flash-images-build33', 'update');
    await session.reboot();
    expect(session.getSnapshot().error).toBeNull();
    expect(host.units).toHaveLength(1);
    expect(host.units[0]).toMatchObject({ serial: SIM_SERIAL, role: 'test', installed: { tag: 'flash-images-build33', verified: true } });
    expect(session.getSnapshot().unit?.name).toBe('Unit 1');
  });

  it('an untested build on a normal unit needs the typed confirmation; nothing is written before', async () => {
    const units = [{ serial: '0xaaaaaaaa', name: 'Bench unit', role: 'test' as const, history: [] }];
    const { session } = make('update', { sets: [untested34, ...SAMPLE_SETS], units });
    await toFlash(session, 'flash-images-build34', 'update');
    expect(session.gate()).toMatchObject({ untested: true, downgrade: null });
    expect(session.getSnapshot().error?.code).toBe('gate');
    expect(writes(session)).toHaveLength(0);
    session.ackGate('untested', true);
    await session.flash();
    expect(session.getSnapshot().error).toBeNull();
    expect(session.getSnapshot().verifyRows?.every((r) => r.ok)).toBe(true);
  });

  it('a build the test unit already ran passes the gate', async () => {
    const units = [{ serial: '0xaaaaaaaa', name: 'Bench unit', role: 'test' as const, history: [good('flash-images-build34', 34)] }];
    const { session } = make('update', { sets: [untested34, ...SAMPLE_SETS], units });
    await toFlash(session, 'flash-images-build34', 'update');
    expect(session.gate()).toMatchObject({ untested: false, downgrade: null });
    expect(session.getSnapshot().error).toBeNull();
  });

  it('a downgrade needs the typed confirmation', async () => {
    const newer = good('flash-images-build40', 40);
    const units = [{ serial: SIM_SERIAL, name: 'Unit 1', role: 'test' as const, installed: newer, history: [newer] }];
    const { session } = make('update', { units });
    await toFlash(session, 'flash-images-build33', 'update');
    expect(session.gate()?.downgrade).toEqual({ from: 'flash-images-build40', to: 'flash-images-build33' });
    expect(session.getSnapshot().error?.code).toBe('gate');
    session.ackGate('downgrade', true);
    await session.flash();
    expect(session.getSnapshot().error).toBeNull();
  });

  it('a build that boots but crashes in the first minute is not recorded as a good install', async () => {
    const { session, host } = make('crashes');
    await toFlash(session, 'flash-images-build33', 'update');
    await session.reboot();
    const snap = session.getSnapshot();
    expect(snap.error).toBeNull(); // the unit works: setup can still go on
    expect(snap.tasks.boot.find((t) => t.id === 'stable')).toMatchObject({ status: 'failed' });
    expect(snap.tasks.boot.find((t) => t.id === 'stable')!.detail).toMatch(/5 crashes: com\.android\.systemui/);
    expect(host.units[0]!.history.at(-1)).toMatchObject({ tag: 'flash-images-build33', crashes: 5 });
    expect(host.units[0]!.installed).toBeUndefined();
  });

  it('a set rejected by the test pipeline is untested, also on the test unit\'s record', async () => {
    const rejected = { ...SAMPLE_SETS[0]!, tag: 'flash-images-build46', build: 46, verifiedOnTestUnit: false, verdict: { result: 'FAIL' as const, run: '2026-12-01_1013-build46', problems: ['app_crashes 62 (limit 3)'] } };
    const ran = good('flash-images-build46', 46); // the test unit even booted it
    const units = [{ serial: '0xaaaaaaaa', name: 'Bench unit', role: 'test' as const, history: [ran] }];
    const { session } = make('update', { sets: [rejected, ...SAMPLE_SETS], units });
    await toFlash(session, 'flash-images-build46', 'update');
    expect(session.gate()).toMatchObject({ untested: true, rejected: ['app_crashes 62 (limit 3)'] });
    expect(session.getSnapshot().error?.message).toMatch(/test pipeline rejected this build \(app_crashes 62/);
  });

  it('the downgrade guard reads the build from the boot partition when the registry is stale', async () => {
    // The registry says b15, but the unit runs b33 (flashed by the shell tools, say): picking b15 is a downgrade.
    const old = good('flash-images-build15-clean', 15);
    const units = [{ serial: SIM_SERIAL, name: 'Unit 1', role: 'test' as const, installed: old, history: [old] }];
    const { session } = make('update', { units });
    await toFlash(session, 'flash-images-build33', 'update'); // writes b33 (no reboot: the registry isn't told)
    expect(session.getSnapshot().error).toBeNull();
    await session.runDetect();
    expect(session.getSnapshot().onDevice?.tag).toBe('flash-images-build33');
    session.selectSet('flash-images-build15-clean');
    expect(session.gate()?.downgrade).toEqual({ from: 'flash-images-build33', to: 'flash-images-build15-clean' });
  });

  it('no boot: the failure is recorded and "flash previous build" flashes the last good one', async () => {
    const prev = good('flash-images-build15-clean', 15);
    const units = [{ serial: SIM_SERIAL, name: 'Unit 1', role: 'test' as const, installed: prev, history: [prev] }];
    const { session, host, gateway } = make('boot-timeout', { units });
    await toFlash(session, 'flash-images-build33', 'update');
    await session.reboot();
    expect(session.getSnapshot().error?.code).toBe('boot-timeout');
    expect(host.units[0]!.history.at(-1)).toMatchObject({ tag: 'flash-images-build33', bootSeconds: null });
    expect(host.units[0]!.installed?.tag).toBe('flash-images-build15-clean'); // still the last good one
    expect(session.previousGood()?.tag).toBe('flash-images-build15-clean');
    // Stuck in a boot loop, there is no ADB: the person enters EDL with the buttons (simulated).
    gateway.mode = 'edl';
    await session.rollback();
    const s = session.getSnapshot();
    expect(s.selectedTag).toBe('flash-images-build15-clean');
    expect(s.mode).toBe('update');
    expect(s.error).toBeNull();
    expect(s.verifyRows?.every((r) => r.ok)).toBe(true);
  });
});
