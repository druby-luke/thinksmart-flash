import { KIOSK_SATELLITE as KS, SHIZUKU } from '../core/device-profile.ts';
import { FlashError } from '../core/errors.ts';
import type { AdbSession } from '../device/gateway.ts';
import { log, TaskTracker, type FlowContext } from './context.ts';

export type AnimationScale = '0' | '0.5' | '1';

export interface SetupOptions {
  ks: boolean;
  perms: boolean;
  appops: boolean;
  battery: boolean;
  a11y: boolean;
  notif: boolean;
  shizuku: boolean;
  owner: boolean;
  lock: boolean;
  /** null = leave as is */
  anim: AnimationScale | null;
}

export const PRESETS: Record<'kiosk' | 'minimal', Omit<SetupOptions, 'owner' | 'lock' | 'anim'>> = {
  kiosk: { ks: true, perms: true, appops: true, battery: true, a11y: true, notif: true, shizuku: true },
  minimal: { ks: true, perms: true, appops: false, battery: false, a11y: false, notif: false, shizuku: false },
};

export interface SetupItemResult {
  id: string;
  status: 'done' | 'skipped' | 'failed';
  detail: string;
}

/** Pinned Shizuku build (v13.6.0 publishes no digest, so we pin the hash after the first download). */
export const SHIZUKU_APK = { name: 'shizuku-v13.6.0.r1086.2650830c-release.apk', bytes: 2571773, sha256: 'pinned-after-first-download' };

/** `pm path` gives …/base.apk; the starter is lib/arm64/libshizuku.so next to it. */
/**
 * Exit 0 when Kiosk Satellite is the device owner. `dumpsys device_policy` prints "Device Owner:" even
 * when there is none, so look for KS's own admin component.
 */
export const KS_IS_DEVICE_OWNER = `dumpsys device_policy | grep -q "admin=ComponentInfo{${KS.pkg}/"`;

export function shizukuStartCommand(pmPathOutput: string): string {
  const base = pmPathOutput.trim().replace(/^package:/, '');
  return base.replace(/base\.apk$/, 'lib/arm64/libshizuku.so');
}

const ANIM_KEYS = ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale'];

/** Applies the chosen Kiosk Satellite setup over ADB, then verifies it (skill thinksmart-lineage-flash §8). */
export async function applySetup(ctx: FlowContext, adb: AdbSession, o: SetupOptions): Promise<SetupItemResult[]> {
  const results: SetupItemResult[] = [];
  const P = KS.pkg;
  const sh = async (cmd: string) => {
    const r = await adb.shell(cmd);
    log(ctx, `adb shell ${cmd}${r.exitCode ? `  → exit ${r.exitCode}` : ''}`);
    return r;
  };
  const item = async (id: string, label: string, detail: string, fn: () => Promise<string | { skipped: string }>) => {
    const t = new TaskTracker(ctx, 'setup', id, label, detail);
    t.start();
    try {
      const r = await fn();
      if (typeof r === 'string') {
        t.done(r);
        results.push({ id, status: 'done', detail: r });
      } else {
        t.skip(r.skipped);
        results.push({ id, status: 'skipped', detail: r.skipped });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      t.fail(msg);
      results.push({ id, status: 'failed', detail: msg });
    }
  };

  const abi = await adb.getprop('ro.product.cpu.abi');
  if (o.ks && abi !== 'arm64-v8a') throw new FlashError('setup-failed', `This device reports ${abi}; the minimal Kiosk Satellite APK is arm64-v8a.`, 'written-verified');

  if (o.ks) {
    await item('ks', 'Kiosk Satellite', 'arm64-v8a APK', async () => {
      const rel = await ctx.host.kioskSatelliteRelease();
      if (!rel) throw new Error('Could not reach the Kiosk Satellite releases on GitHub.');
      const t = new TaskTracker(ctx, 'setup', 'ks-download', `Install ${rel.name}`, '');
      t.start();
      await adb.install({ name: rel.name, bytes: rel.bytes, sha256: rel.sha256 ?? '' }, (p) => t.progress(p.bytesDone, p.bytesTotal));
      t.done(rel.sha256 ? 'sha256 matches the GitHub release' : 'installed');
      return `${rel.version} installed`;
    });
  }
  if (o.perms) {
    await item('perms', 'Runtime permissions', `${KS.runtimePermissions.length} permissions`, async () => {
      let granted = 0;
      const skipped: string[] = [];
      for (const p of KS.runtimePermissions) {
        const r = await sh(`pm grant ${P} android.permission.${p}`);
        if (r.exitCode === 0) granted++;
        else if (/has not requested permission|not a changeable permission/.test(r.stdout)) skipped.push(p);
        else throw new Error(`pm grant ${p}: ${r.stdout}`);
      }
      return `${granted} granted${skipped.length ? ` · ${skipped.length} skipped (not requested by app: ${skipped.join(', ')})` : ''}`;
    });
  }
  if (o.appops) {
    await item('appops', 'Special access', `${KS.appOps.length} app-ops`, async () => {
      for (const op of KS.appOps) {
        const r = await sh(`cmd appops set ${P} ${op} allow`);
        if (r.exitCode !== 0) throw new Error(`appops ${op}: ${r.stdout}`);
      }
      return `${KS.appOps.length} allowed`;
    });
  }
  if (o.battery) await item('battery', 'Battery whitelist', 'deviceidle', async () => { await sh(`dumpsys deviceidle whitelist +${P}`); return 'whitelisted'; });
  if (o.a11y) {
    await item('a11y', 'Accessibility service', KS.accessibilityService, async () => {
      await sh(`settings put secure enabled_accessibility_services ${P}/${KS.accessibilityService}`);
      await sh('settings put secure accessibility_enabled 1');
      return 'enabled';
    });
  }
  if (o.notif) await item('notif', 'Notification listener', KS.notificationListener, async () => { await sh(`cmd notification allow_listener ${P}/${KS.notificationListener}`); return 'allowed'; });
  if (o.shizuku) {
    await item('shizuku', 'Shizuku for Kiosk Satellite', 'install + start', async () => {
      if ((await sh(`pm path ${SHIZUKU.pkg}`)).exitCode !== 0) await adb.install(SHIZUKU_APK);
      const path = await sh(`pm path ${SHIZUKU.pkg}`);
      const r = await sh(shizukuStartCommand(path.stdout));
      if (r.exitCode !== 0 || (await sh('pidof shizuku_server')).exitCode !== 0) throw new Error(`Shizuku did not start: ${r.stdout}`);
      return 'running · tap Allow when Kiosk Satellite asks · stops after a reboot';
    });
  }
  if (o.owner) {
    await item('owner', 'Device owner', KS.adminReceiver, async () => {
      if ((await sh(KS_IS_DEVICE_OWNER)).exitCode === 0) return 'already device owner';
      const r = await sh(`dpm set-device-owner ${P}/${KS.adminReceiver}`);
      if (r.exitCode !== 0) throw new Error(r.stdout);
      return 'set';
    });
  }
  if (o.lock) await item('lock', 'No lock screen', 'locksettings', async () => { await sh('locksettings set-disabled true'); return 'lock screen off'; });
  if (o.anim !== null) {
    const v = o.anim;
    await item('anim', 'Animations', `${v}×`, async () => {
      for (const k of ANIM_KEYS) await sh(`settings put global ${k} ${v}`);
      return v === '0' ? 'off' : `${v}×`;
    });
  }

  await item('verify', 'Verification', 'reading everything back', async () => {
    const problems: string[] = [];
    if (o.perms && (await sh(`dumpsys package ${P} | grep granted=false`)).stdout.trim()) problems.push('permissions still missing');
    if (o.a11y && !(await sh('settings get secure enabled_accessibility_services')).stdout.includes(KS.accessibilityService)) problems.push('accessibility off');
    if (o.shizuku && (await sh('pidof shizuku_server')).exitCode !== 0) problems.push('Shizuku not running');
    if (o.anim !== null && (await sh('settings get global window_animation_scale')).stdout.trim() !== o.anim) problems.push('animation scale differs');
    if (problems.length) throw new Error(problems.join(', '));
    return 'everything checks out';
  });
  return results;
}
