import { KIOSK_SATELLITE as KS, SHIZUKU } from '../core/device-profile.ts';
import { FlashError } from '../core/errors.ts';
import type { AdbSession } from '../device/gateway.ts';
import type { ApkKey } from '../host/host.ts';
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

/** What the unit has now, read before the setup screen offers its choices (nothing is changed). */
export interface DeviceSetup {
  /** window_animation_scale as one of the offered values; null = not set (the build default, 0.5×) or another value. */
  anim: AnimationScale | null;
  animRaw: string;
  /** Installed Kiosk Satellite versionName, null = not installed. */
  ksVersion: string | null;
  /** The ROM sets ro.kiosk_satellite.legacy_renderer=1 (b31+); KS 2026.11.38+ reads it, so the app setting isn't needed. */
  legacyRendererByRom: boolean;
}

export async function readDeviceSetup(adb: AdbSession): Promise<DeviceSetup> {
  const animRaw = (await adb.shell('settings get global window_animation_scale')).stdout.trim();
  const n = Number(animRaw);
  const anim: AnimationScale | null = animRaw === '' || animRaw === 'null' || Number.isNaN(n) ? null : n === 0 ? '0' : n === 0.5 ? '0.5' : n === 1 ? '1' : null;
  const ks = (await adb.shell(`dumpsys package ${KS.pkg} | sed -n 's/^ *versionName=//p'`)).stdout.trim().split('\n')[0]!.trim();
  const legacy = (await adb.getprop('ro.kiosk_satellite.legacy_renderer')).trim() === '1';
  return { anim, animRaw, ksVersion: ks || null, legacyRendererByRom: legacy };
}

export interface SetupItemResult {
  id: string;
  status: 'done' | 'skipped' | 'failed';
  detail: string;
}


/** `pm path` gives …/base.apk; the starter is lib/arm64/libshizuku.so next to it. */
/**
 * Exit 0 when Kiosk Satellite is the device owner. `dumpsys device_policy` prints "Device Owner:" even
 * when there is none, so look for KS's own admin component.
 */
export const KS_IS_DEVICE_OWNER = `dumpsys device_policy | grep -q "admin=ComponentInfo{${KS.pkg}/"`;

export function shizukuStartCommand(pmPathOutput: string): string {
  // `pm path` can print several lines (split APKs): base.apk is the one we want.
  const lines = pmPathOutput.trim().split('\n').map((l) => l.trim().replace(/^package:/, ''));
  const base = lines.find((l) => l.endsWith('/base.apk')) ?? lines[0] ?? '';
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

  /** Installs an APK unless that exact version is already there. Returns the item's result text. */
  const installApk = async (key: ApkKey, pkg: string, id: string, label: string) => {
    const rel = await ctx.host.apkRelease(key);
    if (!rel) throw new Error(`Could not reach the ${label} release on GitHub.`);
    // No grep -m1/head: closing the pipe early makes dumpsys print "Broken pipe" into the output.
    const have = (await sh(`dumpsys package ${pkg} | sed -n 's/^ *versionName=//p'`)).stdout.trim().split('\n')[0]!.trim();
    if (have && (have === rel.version || `v${have}`.startsWith(rel.version) || rel.version.replace(/^v/, '') === have.split('.r')[0])) {
      return `${rel.version} already installed`;
    }
    const t = new TaskTracker(ctx, 'setup', id, `${have ? `Update ${have} →` : 'Install'} ${rel.name}`, 'Downloading…');
    t.start('Downloading from GitHub…');
    let data: Uint8Array | undefined;
    if (ctx.host.fetchApk) {
      data = (await ctx.host.fetchApk(key, (d, n, phase) => t.progress(d, n, phase === 'download' ? 'Downloading from GitHub…' : 'Checking sha256…'), ctx.signal)).data;
    }
    t.start('Installing…');
    await adb.install({ name: rel.name, bytes: rel.bytes, sha256: rel.sha256 ?? '', data }, (p) => t.progress(p.bytesDone, p.bytesTotal, 'Installing…'));
    t.done('sha256 matches the release · installed');
    return `${rel.version} ${have ? `installed (was ${have})` : 'installed'}`;
  };

  if (o.ks) await item('ks', 'Kiosk Satellite', 'arm64-v8a APK', () => installApk('kiosk-satellite', P, 'ks-download', 'Kiosk Satellite'));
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
  /** App-ops that belong to a permission only stick when the app requests that permission. */
  const OP_PERMISSION: Record<string, string> = {
    SYSTEM_ALERT_WINDOW: 'SYSTEM_ALERT_WINDOW', WRITE_SETTINGS: 'WRITE_SETTINGS', GET_USAGE_STATS: 'PACKAGE_USAGE_STATS',
    REQUEST_INSTALL_PACKAGES: 'REQUEST_INSTALL_PACKAGES', MANAGE_EXTERNAL_STORAGE: 'MANAGE_EXTERNAL_STORAGE', SCHEDULE_EXACT_ALARM: 'SCHEDULE_EXACT_ALARM',
  };
  const notRequestedOps: string[] = [];
  if (o.appops) {
    await item('appops', 'Special access', `${KS.appOps.length} app-ops`, async () => {
      const requested = (await sh(`dumpsys package ${P} | grep 'android.permission.'`)).stdout;
      let allowed = 0;
      for (const op of KS.appOps) {
        const r = await sh(`cmd appops set ${P} ${op} allow`);
        if (r.exitCode !== 0) throw new Error(`appops ${op}: ${r.stdout}`);
        if (/:\s*allow\b/.test((await sh(`cmd appops get ${P} ${op}`)).stdout)) allowed++;
        else if (OP_PERMISSION[op] && !requested.includes(`android.permission.${OP_PERMISSION[op]}`)) notRequestedOps.push(op);
        else throw new Error(`${op} did not stay allowed`);
      }
      return `${allowed} allowed${notRequestedOps.length ? ` · ${notRequestedOps.join(', ')} not requested by the app (no effect)` : ''}`;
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
      const inst = await installApk('shizuku', SHIZUKU.pkg, 'shizuku-download', 'Shizuku');
      const path = await sh(`pm path ${SHIZUKU.pkg}`);
      const r = await sh(shizukuStartCommand(path.stdout));
      let pid = await sh('pidof shizuku_server');
      for (let i = 0; i < 10 && pid.exitCode !== 0; i++) {
        await ctx.clock.sleep(500, ctx.signal);
        pid = await sh('pidof shizuku_server');
      }
      if (r.exitCode !== 0 || pid.exitCode !== 0) throw new Error(`Shizuku did not start: ${r.stdout}`);
      return `${inst} · running · tap Allow when Kiosk Satellite asks · stops after a reboot`;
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
    if (o.perms) {
      // Only the runtime permissions we grant. App-op permissions such as MANAGE_EXTERNAL_STORAGE stay
      // "granted=false" in dumpsys even when their app-op is allowed; they are checked below.
      const denied = (await sh(`dumpsys package ${P} | grep 'granted=false'`)).stdout;
      const missing = KS.runtimePermissions.filter((p) => denied.includes(`android.permission.${p}: granted=false`));
      if (missing.length) problems.push(`permissions missing: ${missing.join(', ')}`);
    }
    if (o.appops) {
      const off: string[] = [];
      for (const op of KS.appOps) {
        if (notRequestedOps.includes(op)) continue;
        if (!/:\s*allow\b/.test((await sh(`cmd appops get ${P} ${op}`)).stdout)) off.push(op);
      }
      if (off.length) problems.push(`special access off: ${off.join(', ')}`);
    }
    if (o.a11y && !(await sh('settings get secure enabled_accessibility_services')).stdout.includes(KS.accessibilityService)) problems.push('accessibility off');
    if (o.shizuku && (await sh('pidof shizuku_server')).exitCode !== 0) problems.push('Shizuku not running');
    if (o.notif && !(await sh('dumpsys notification')).stdout.includes(`${P}/${P}${KS.notificationListener}`)) problems.push('notification listener not allowed');
    if (o.lock && (await sh('locksettings get-disabled')).stdout.trim() !== 'true') problems.push('lock screen still on');
    if (o.owner && (await sh(KS_IS_DEVICE_OWNER)).exitCode !== 0) problems.push('not device owner');
    if (o.battery && !(await sh('dumpsys deviceidle whitelist')).stdout.includes(P)) problems.push('not on the battery whitelist');
    if (o.anim !== null) {
      // Android stores "0.0" for 0; compare as numbers.
      for (const k of ANIM_KEYS) {
        if (Number((await sh(`settings get global ${k}`)).stdout.trim()) !== Number(o.anim)) problems.push(`${k} is not ${o.anim}`);
      }
    }
    if (problems.length) throw new Error(problems.join(', '));
    return 'everything checks out';
  });
  return results;
}
