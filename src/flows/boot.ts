import { KIOSK_SATELLITE, SHIZUKU } from '../core/device-profile.ts';
import { FlashError } from '../core/errors.ts';
import type { AndroidInfo, InstallMode } from '../core/types.ts';
import type { AdbSession, EdlSession } from '../device/gateway.ts';
import { log, TaskTracker, type FlowContext } from './context.ts';
import { KS_IS_DEVICE_OWNER, shizukuStartCommand } from './setup.ts';

export interface BootResult {
  adb: AdbSession;
  android: AndroidInfo;
  bootSeconds: number;
  /** App and native crashes in the first minute after boot (logcat crash buffer); null = not checked. */
  crashes: { count: number; processes: string[] } | null;
}

/** The test pipeline (build-test.sh) fails a build at more than 3 app crashes; the tool is stricter: any crash. */
export const STABILITY_WAIT_MS = 60_000;

/** Counts Java (FATAL EXCEPTION) and native (>>> name <<<) crashes in `logcat -b crash -d` output. */
export function parseCrashBuffer(text: string): { count: number; processes: string[] } {
  const processes: string[] = [];
  let count = 0;
  const lines = text.split('\n');
  for (const [i, line] of lines.entries()) {
    if (/FATAL EXCEPTION/.test(line)) {
      count++;
      const p = lines.slice(i + 1, i + 4).map((l) => l.match(/Process: ([^,\s]+)/)?.[1]).find(Boolean);
      if (p) processes.push(p);
    } else {
      const n = line.match(/>>> (\S+) <<</);
      if (n) { count++; processes.push(n[1]!); }
    }
  }
  return { count, processes: [...new Set(processes)] };
}

const UPDATE_BOOT_TIMEOUT = 6 * 60_000; // build-test.sh
const CLEAN_BOOT_TIMEOUT = 20 * 60_000; // first boot + the person enabling USB debugging

/** Reset → wait for ADB → sys.boot_completed → build check → (update) what the update must have kept. */
export async function bootAndCheck(ctx: FlowContext, edl: EdlSession, mode: InstallMode, expectedCommit: string | null, readBack: string | null = null): Promise<BootResult> {
  const t = {
    reset: new TaskTracker(ctx, 'boot', 'reset', 'Reset', 'Firehose power reset'),
    usb: new TaskTracker(ctx, 'boot', 'usb', mode === 'clean' ? 'USB debugging allowed' : 'USB reconnect', mode === 'clean' ? 'Waiting for you on the device' : 'ADB device'),
    booted: new TaskTracker(ctx, 'boot', 'booted', 'Android booted', 'sys.boot_completed'),
    build: new TaskTracker(ctx, 'boot', 'build', 'Build check', readBack ? 'readback hashes' : 'ro.tsv.device_commit'),
    stable: new TaskTracker(ctx, 'boot', 'stable', 'First minute', 'no app or native crashes'),
  };
  const kept = mode === 'update'
    ? {
        ks: new TaskTracker(ctx, 'boot', 'ks', 'Kiosk Satellite', 'still installed, permissions kept'),
        shizuku: new TaskTracker(ctx, 'boot', 'shizuku', 'Shizuku', 'restart after reboot'),
        anim: new TaskTracker(ctx, 'boot', 'anim', 'Animations', 'scale kept'),
      }
    : null;

  const start = ctx.clock.now();
  const timeout = mode === 'clean' ? CLEAN_BOOT_TIMEOUT : UPDATE_BOOT_TIMEOUT;
  await t.reset.run(() => edl.reset());
  ctx.emit({ type: 'device', label: 'Rebooting…', tone: 'busy' });
  log(ctx, 'firehose power reset');

  if (mode === 'clean') ctx.emit({ type: 'attention', attention: 'enable-usb-debugging' });
  let adb: AdbSession;
  t.usb.start();
  try {
    adb = await ctx.gateway.waitFor('adb', timeout, ctx.signal);
  } catch (e) {
    t.usb.fail('No ADB device');
    throw bootTimeout(e, Math.round((ctx.clock.now() - start) / 1000));
  }
  ctx.emit({ type: 'attention', attention: null });
  t.usb.done();

  await t.booted.run(async () => {
    while ((await adb.getprop('sys.boot_completed')) !== '1') {
      if (ctx.clock.now() - start > timeout) throw bootTimeout(null, Math.round(timeout / 1000));
      await ctx.clock.sleep(2000, ctx.signal);
    }
  });
  const bootSeconds = Math.round((ctx.clock.now() - start) / 1000);
  t.booted.done(`sys.boot_completed = 1 · ${bootSeconds} s`);
  const android = await adb.info();
  ctx.emit({ type: 'device', label: `ADB · ${android.serial} · ${android.deviceCommit ?? 'LineageOS 24'}`, tone: 'ok' });
  log(ctx, `sys.boot_completed=1 after ${bootSeconds} s`);

  if (expectedCommit && android.deviceCommit && android.deviceCommit !== expectedCommit) {
    t.build.fail(`Running ${android.deviceCommit}, expected ${expectedCommit}`);
  } else {
    // Builds don't set ro.tsv.device_commit; the readback is the proof of what's on the unit: every written
    // partition, boot included, read back with the set's hashes before this reboot.
    t.build.done(android.deviceCommit ? `ro.tsv.device_commit = ${android.deviceCommit}`
      : readBack ? `${readBack.replace(/^flash-images-/, '')} · every written partition read back with the set’s hashes`
      : `Build ${android.lineageVersion}`);
  }

  if (kept) {
    await kept.ks.run(async () => {
      const path = await adb.shell(`pm path ${KIOSK_SATELLITE.pkg}`);
      if (path.exitCode !== 0) return 'not installed';
      const missing = await adb.shell(`dumpsys package ${KIOSK_SATELLITE.pkg} | grep granted=false`);
      const owner = await adb.shell(KS_IS_DEVICE_OWNER);
      const n = missing.stdout.trim() ? missing.stdout.trim().split('\n').length : 0;
      return `still installed${owner.exitCode === 0 ? ' · device owner' : ''} · ${n} permissions missing`;
    }, (d) => d);
    await kept.shizuku.run(async () => {
      const path = await adb.shell(`pm path ${SHIZUKU.pkg}`);
      if (path.exitCode !== 0) return 'not installed';
      const r = await adb.shell(shizukuStartCommand(path.stdout));
      // The starter forks the server and returns; give it a moment to show up.
      let pid = await adb.shell('pidof shizuku_server');
      for (let i = 0; i < 10 && pid.exitCode !== 0; i++) {
        await ctx.clock.sleep(500, ctx.signal);
        pid = await adb.shell('pidof shizuku_server');
      }
      if (r.exitCode !== 0 || pid.exitCode !== 0) throw new FlashError('setup-failed', 'Shizuku did not start.', 'written-verified', { stdout: r.stdout });
      return 'restarted after reboot';
    }, (d) => d);
    await kept.anim.run(async () => {
      const v = (await adb.shell('settings get global window_animation_scale')).stdout.trim();
      return v === 'null' || v === '' ? 'build default (0.5×)' : `${v}× kept`;
    }, (d) => d);
  }

  // Like the test pipeline: let the system settle, then look at the crash buffer. A build that boots but keeps
  // crashing (b46: 62 app crashes, a SystemUI loop) must not count as a good install.
  let crashes: BootResult['crashes'] = null;
  await t.stable.run(async () => {
    const left = STABILITY_WAIT_MS - (ctx.clock.now() - start - bootSeconds * 1000);
    if (left > 0) {
      t.stable.start(`Watching for ${Math.ceil(left / 1000)} s…`);
      await ctx.clock.sleep(left, ctx.signal);
    }
    const r = await adb.shell('logcat -b crash -d');
    crashes = parseCrashBuffer(r.stdout);
    log(ctx, `crash buffer after the first minute: ${crashes.count} crash${crashes.count === 1 ? '' : 'es'}${crashes.processes.length ? ` (${crashes.processes.slice(0, 5).join(', ')})` : ''}`);
    if (crashes.count > 0) throw new Error(`${crashes.count} crash${crashes.count === 1 ? '' : 'es'}: ${crashes.processes.slice(0, 4).join(', ') || 'see logcat -b crash'}`);
    return 'no crashes';
  }, (d) => d).catch((e) => {
    if (ctx.signal?.aborted) throw e;
    // Not fatal for the wizard (the unit works and can be set up), but the install isn't recorded as good.
    t.stable.fail(e instanceof Error ? e.message : String(e));
  });

  return { adb, android, bootSeconds, crashes };
}

function bootTimeout(cause: unknown, seconds: number): FlashError {
  return new FlashError('boot-timeout', `Android didn’t finish starting within ${Math.round(seconds / 60)} minutes.`, 'written-verified', {
    cause: cause instanceof Error ? cause.message : null,
  });
}
