import { DEVICE } from '../core/device-profile.ts';
import { FlashError } from '../core/errors.ts';
import { checkLoader, type LoaderVerdict } from '../core/loader-checks.ts';
import { checkGpt } from '../core/plan.ts';
import type { AndroidInfo, LoaderInfo, SaharaInfo, StorageInfo } from '../core/types.ts';
import type { EdlSession, Session } from '../device/gateway.ts';
import { log, TaskTracker, type FlowContext } from './context.ts';

export interface DetectResult {
  edl: EdlSession;
  sahara: SaharaInfo;
  storage: StorageInfo;
  loader: LoaderInfo;
  loaderVerdict: LoaderVerdict;
  /** What ran before we switched to EDL (null when it was already in EDL or not on LineageOS 24). */
  android: AndroidInfo | null;
}

export interface DetectOptions {
  /** The person typed the confirmation for a Lenovo-signed loader that is not on the known-good list. */
  allowUnknownLoader?: boolean;
  /**
   * An EDL session from the previous attempt that stopped after the identity check and before the loader
   * went up (loader missing / unknown). Sahara's hello is already used up on it: a new session on the same
   * device would hear nothing and end in a reset, so the retry continues on this one.
   */
  reuse?: { edl: EdlSession; sahara: SaharaInfo };
  /** Gets the EDL session once identified (to keep for a retry), and null once the loader upload starts. */
  onIdentified?: (held: { edl: EdlSession; sahara: SaharaInfo } | null) => void;
}

const short = (h: string) => `${h.slice(0, 8)}…${h.slice(-4)}`;

/**
 * Detect → EDL → identity → loader → storage + GPT. Mirrors build-test.sh: adb reboot bootloader,
 * wait for exactly one lk2nd fastboot (90 s), fastboot oem reboot-edl, wait for 05c6:9008 (60 s).
 * Nothing is written in this step.
 */
export async function detect(ctx: FlowContext, opts: DetectOptions = {}): Promise<DetectResult> {
  const t = {
    adb: new TaskTracker(ctx, 'detect', 'adb', 'Connected over ADB', 'Looking for the device…'),
    bootloader: new TaskTracker(ctx, 'detect', 'bootloader', 'Reboot to bootloader', 'adb reboot bootloader'),
    fastboot: new TaskTracker(ctx, 'detect', 'fastboot', 'lk2nd fastboot found', '18d1:d00d · exactly one device'),
    toEdl: new TaskTracker(ctx, 'detect', 'to-edl', 'Switch to EDL', 'fastboot oem reboot-edl'),
    edl: new TaskTracker(ctx, 'detect', 'edl', 'EDL device found', '05c6:9008 · QUSB__BULK'),
    identity: new TaskTracker(ctx, 'detect', 'identity', 'Device identity', 'HWID + PK_HASH'),
    loader: new TaskTracker(ctx, 'detect', 'loader', 'Loader', 'Lenovo-signed Firehose programmer'),
    storage: new TaskTracker(ctx, 'detect', 'storage', 'Storage and partition table', 'eMMC + both GPT copies'),
  };

  let android: AndroidInfo | null = null;
  let edl: EdlSession;
  let first: Session | null = null;

  if (opts.reuse) {
    t.adb.skip('Still in EDL from the last attempt');
    t.bootloader.skip('');
    t.fastboot.skip('');
    t.toEdl.skip('');
    t.edl.done('Same session as before');
  } else {
    ctx.emit({ type: 'device', label: 'Looking for a ThinkSmart…', tone: 'busy' });
    t.adb.start();
    try {
      first = await ctx.gateway.connect();
    } catch (e) {
      if (!(e instanceof FlashError) || e.code !== 'device-timeout') {
        t.adb.fail();
        throw e;
      }
    }
  }

  if (opts.reuse) {
    edl = opts.reuse.edl;
  } else if (first?.mode === 'adb') {
    android = await first.info();
    t.adb.done(`LineageOS ${android.lineageVersion} · ${android.deviceCommit ?? 'commit unknown'} · ${android.abi}`);
    ctx.emit({ type: 'device', label: `ADB · ${android.serial}`, tone: 'ok' });
    log(ctx, `adb ${android.serial} ${android.fingerprint}`);
    await t.bootloader.run(() => first.reboot('bootloader'));
    ctx.emit({ type: 'device', label: 'Switching: ADB → lk2nd fastboot', tone: 'busy' });
    const fb = await t.fastboot.run(async () => {
      const s = await ctx.gateway.waitFor('fastboot', 90_000, ctx.signal);
      const n = await ctx.gateway.count('fastboot');
      if (n !== 1) throw new FlashError('multiple-devices', `${n} fastboot devices are connected. Unplug the others.`, 'untouched', { count: n });
      log(ctx, `fastboot product ${await s.getvar('product')}`);
      return s;
    });
    edl = await switchToEdl(ctx, t, () => fb.oem('reboot-edl'));
  } else if (first?.mode === 'fastboot') {
    t.adb.skip('Device was already in lk2nd fastboot');
    t.bootloader.skip('');
    t.fastboot.done();
    const fb = first;
    edl = await switchToEdl(ctx, t, () => fb.oem('reboot-edl'));
  } else if (first?.mode === 'edl') {
    t.adb.skip('Device was already in EDL');
    t.bootloader.skip('');
    t.fastboot.skip('');
    t.toEdl.skip('');
    edl = first;
    t.edl.done();
  } else {
    // Nothing usable on USB: LineageOS 15.1, stock, or debugging off. The person enters EDL by hand.
    t.adb.skip('Not on LineageOS 24 (or USB debugging is off)');
    t.bootloader.skip('');
    t.fastboot.skip('');
    t.toEdl.skip('Buttons: Vol+ and Vol− while plugging in power');
    ctx.emit({ type: 'attention', attention: 'enter-edl' });
    ctx.emit({ type: 'device', label: 'Waiting for EDL (05c6:9008)…', tone: 'busy' });
    t.edl.start('Looking for 05c6:9008…');
    const slowTimer = new AbortController();
    ctx.clock.sleep(20_000, slowTimer.signal).then(() => ctx.emit({ type: 'attention', attention: 'edl-slow' }), () => undefined);
    try {
      edl = await ctx.gateway.waitFor('edl', 300_000, ctx.signal);
    } catch (e) {
      t.edl.fail('No EDL device appeared');
      throw e;
    } finally {
      slowTimer.abort();
    }
    ctx.emit({ type: 'attention', attention: null });
    t.edl.done();
  }

  ctx.emit({ type: 'device', label: 'EDL · 05c6:9008', tone: 'ok' });

  const sahara = opts.reuse ? opts.reuse.sahara : await t.identity.run(async () => {
    const s = await edl.identify();
    log(ctx, `sahara HWID ${s.hwid} PK_HASH ${short(s.pkHash)} serial ${s.serial}`);
    if (s.hwid !== DEVICE.hwid || s.pkHash !== DEVICE.pkHash) {
      throw new FlashError('wrong-device', 'This isn’t a ThinkSmart View CD-18781Y.', 'untouched', { hwid: s.hwid, pkHash: s.pkHash });
    }
    return s;
  }, (s) => `HWID ${s.hwid} · PK_HASH ${short(s.pkHash)} · match`);
  if (opts.reuse) t.identity.done(`HWID ${sahara.hwid} · PK_HASH ${short(sahara.pkHash)} · match (checked before)`);
  opts.onIdentified?.({ edl, sahara });
  ctx.emit({ type: 'device', label: `EDL · 05c6:9008 · …${sahara.serial.slice(-4)}`, tone: 'ok' });

  const { loader, verdict } = await t.loader.run(async () => {
    const loader = await ctx.host.getLoader();
    if (!loader) throw new FlashError('loader-missing', 'No Firehose loader found.', 'untouched');
    const verdict = checkLoader(loader, sahara.pkHash);
    if (!verdict.ok) {
      throw new FlashError(verdict.reason === 'wrong-device' ? 'loader-wrong-device' : 'loader-missing', verdict.note, 'untouched', {
        rootCert: loader.rootCertSha256, pkHash: sahara.pkHash, sha256: loader.sha256,
      });
    }
    if (!verdict.knownGood && !opts.allowUnknownLoader) {
      throw new FlashError('loader-unknown', verdict.note, 'untouched', { sha256: loader.sha256 });
    }
    opts.onIdentified?.(null); // from here on a retry needs a fresh EDL start
    await edl.uploadLoader(loader);
    log(ctx, `loader ${short(loader.sha256)} uploaded (${verdict.knownGood ? 'known-good' : 'untested, confirmed'})`);
    return { loader, verdict };
  }, (r) => `Lenovo-signed · matches this device · ${r.verdict.ok && r.verdict.knownGood ? 'known-good' : 'untested (confirmed)'} ${short(r.loader.sha256)}`);

  const storage = await t.storage.run(async () => {
    const st = await edl.storage();
    if (st.sectorBytes !== DEVICE.sectorBytes || st.totalSectors !== DEVICE.totalSectors) {
      throw new FlashError('gpt-mismatch', 'The eMMC size differs from the stock CD-18781Y.', 'untouched', { ...st });
    }
    const gpt = await edl.readGpt();
    const g = checkGpt(gpt.primary, gpt.backup);
    if (!g.ok) throw new FlashError('gpt-mismatch', 'The partition table differs from the stock layout.', 'untouched', { problems: g.problems });
    log(ctx, `firehose eMMC ${st.totalSectors} × ${st.sectorBytes} B · GPT primary = backup = stock`);
    return st;
  }, (st) => `eMMC ${((st.totalSectors * st.sectorBytes) / 1e9).toFixed(1)} GB · ${st.sectorBytes} B sectors · both GPT copies = stock layout`);

  return { edl, sahara, storage, loader, loaderVerdict: verdict, android };
}

async function switchToEdl(ctx: FlowContext, t: Record<'toEdl' | 'edl', TaskTracker>, rebootEdl: () => Promise<void>): Promise<EdlSession> {
  await t.toEdl.run(rebootEdl);
  ctx.emit({ type: 'device', label: 'Switching: lk2nd → EDL', tone: 'busy' });
  return t.edl.run(() => ctx.gateway.waitFor('edl', 60_000, ctx.signal));
}
