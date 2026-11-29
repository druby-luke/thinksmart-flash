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
}

const UPDATE_BOOT_TIMEOUT = 6 * 60_000; // build-test.sh
const CLEAN_BOOT_TIMEOUT = 20 * 60_000; // first boot + the person enabling USB debugging

/** Reset → wait for ADB → sys.boot_completed → build check → (update) what the update must have kept. */
export async function bootAndCheck(ctx: FlowContext, edl: EdlSession, mode: InstallMode, expectedCommit: string | null): Promise<BootResult> {
  const t = {
    reset: new TaskTracker(ctx, 'boot', 'reset', 'Reset', 'Firehose power reset'),
    usb: new TaskTracker(ctx, 'boot', 'usb', mode === 'clean' ? 'USB debugging allowed' : 'USB reconnect', mode === 'clean' ? 'Waiting for you on the device' : 'ADB device'),
    booted: new TaskTracker(ctx, 'boot', 'booted', 'Android booted', 'sys.boot_completed'),
    build: new TaskTracker(ctx, 'boot', 'build', 'Build check', 'ro.tsv.device_commit'),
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
    t.build.done(android.deviceCommit ? `ro.tsv.device_commit = ${android.deviceCommit}` : `Build ${android.lineageVersion} · no ro.tsv.device_commit in this build; the readback verified the images`);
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

  return { adb, android, bootSeconds };
}

function bootTimeout(cause: unknown, seconds: number): FlashError {
  return new FlashError('boot-timeout', `Android didn’t finish starting within ${Math.round(seconds / 60)} minutes.`, 'written-verified', {
    cause: cause instanceof Error ? cause.message : null,
  });
}
