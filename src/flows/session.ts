// The wizard controller. No React in here: it runs the flows, folds their events into one
// immutable snapshot, and the UI subscribes to it (useSyncExternalStore). The same class
// drives the simulator, the tests and (from P1) the real device.

import type { Clock } from '../core/clock.ts';
import { asFlashError, FlashError, type DeviceSafety, type FlashErrorCode } from '../core/errors.ts';
import { planWrites } from '../core/plan.ts';
import { loaderFromFile } from '../core/loader-file.ts';
import { buildLabel, gateFor, previousGood, type Gate, type Unit } from '../core/units.ts';
import type { AndroidInfo, ImageSet, InstallMode, LoaderInfo, SaharaInfo, WritePlanItem } from '../core/types.ts';
import { fileAccess } from '../core/zip.ts';
import type { AdbSession, DeviceGateway, DeviceMode, EdlSession } from '../device/gateway.ts';
import type { BackupSummary, Host, ImageVerifier } from '../host/host.ts';
import { findBackup, makeBackup } from './backup.ts';
import { bootAndCheck } from './boot.ts';
import { log, type Attention, type DeviceTone, type FlowContext, type FlowEvent, type StepId, type Task } from './context.ts';
import { detect, type DetectOptions } from './detect.ts';
import { checkImages, writePlan } from './flash.ts';
import { identifyInstalled, type OnDevice } from './installed.ts';
import { applySetup, readDeviceSetup, type DeviceSetup, type SetupItemResult, type SetupOptions } from './setup.ts';
import { verifyPlan, type VerifyRow } from './verify.ts';

export type Screen = 'home' | StepId | 'done' | 'settings';
export type StepState = 'pending' | 'active' | 'done' | 'failed' | 'skipped';
export const STEPS: StepId[] = ['detect', 'backup', 'flash', 'verify', 'boot', 'setup'];

export interface UiError {
  code: FlashErrorCode;
  message: string;
  safety: DeviceSafety;
  details: Record<string, unknown>;
  step: Screen;
}

export interface SessionState {
  screen: Screen;
  mode: InstallMode;
  /** 'flash' = the normal path; 'setup-only' skips flashing. */
  path: 'flash' | 'setup-only';
  sets: ImageSet[];
  setsError: string | null;
  selectedTag: string | null;
  /** The image-set list has been read at least once (so an empty list means "none", not "still loading"). */
  setsLoaded: boolean;
  device: { label: string; tone: DeviceTone };
  tasks: Record<StepId, Task[]>;
  steps: Record<StepId, StepState>;
  attention: Attention;
  writing: boolean;
  busy: boolean;
  logs: string[];
  error: UiError | null;
  sahara: SaharaInfo | null;
  androidBefore: AndroidInfo | null;
  androidAfter: AndroidInfo | null;
  backup: BackupSummary | null;
  plan: WritePlanItem[] | null;
  verifyRows: VerifyRow[] | null;
  bootSeconds: number | null;
  setupResults: SetupItemResult[] | null;
  reportPath: string | null;
  /** Units registry: all units, and the one connected now (by Sahara serial). */
  units: Unit[];
  unit: Unit | null;
  /** The build on the unit, from its boot partition (null = not checked or no local set matches). */
  onDevice: OnDevice | null;
  /** The unit's current animation scale, KS version and ROM renderer flag, read when the setup screen opens. */
  deviceSetup: DeviceSetup | null;
  /** Typed confirmations for the gate (PLAN.md §11): an untested build on a normal unit, a downgrade. */
  gateAck: { untested: boolean; downgrade: boolean };
  /** The Firehose programmer that will be used (configured path or a picked file). */
  loader: LoaderInfo | null;
  loaderError: string | null;
  /** Real USB: waiting for a device the browser may need a (new) permission for; the mode to ask for. */
  usbPermissionNeeded: DeviceMode | null;
}

export interface SessionDeps {
  gateway: DeviceGateway;
  host: Host;
  verifier: ImageVerifier;
  clock: Clock;
}

const emptyTasks = (): Record<StepId, Task[]> => ({ detect: [], backup: [], flash: [], verify: [], boot: [], setup: [] });
const pendingSteps = (): Record<StepId, StepState> => ({ detect: 'pending', backup: 'pending', flash: 'pending', verify: 'pending', boot: 'pending', setup: 'pending' });

export function initialState(): SessionState {
  return {
    screen: 'home', mode: 'update', path: 'flash', sets: [], setsError: null, selectedTag: null, setsLoaded: false,
    device: { label: 'No device connected', tone: 'none' }, tasks: emptyTasks(), steps: pendingSteps(),
    attention: null, writing: false, busy: false, logs: [], error: null, sahara: null, androidBefore: null, onDevice: null, deviceSetup: null,
    androidAfter: null, backup: null, plan: null, verifyRows: null, bootSeconds: null, setupResults: null, reportPath: null,
    usbPermissionNeeded: null, loader: null, loaderError: null,
    units: [], unit: null, gateAck: { untested: false, downgrade: false },
  };
}

export class FlashSession {
  private state: SessionState = initialState();
  private readonly listeners = new Set<() => void>();
  private abort = new AbortController();
  private edl: EdlSession | null = null;
  /** Identified in an attempt that stopped at the loader check; a retry continues on it (see DetectOptions.reuse). */
  private heldEdl: { edl: EdlSession; sahara: SaharaInfo } | null = null;
  private adb: AdbSession | null = null;
  private lastAction: (() => Promise<void>) | null = null;

  constructor(private readonly deps: SessionDeps) {}

  // ---- store ---------------------------------------------------------------------------------

  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
  getSnapshot = () => this.state;

  private set(patch: Partial<SessionState> | ((s: SessionState) => Partial<SessionState>)) {
    const p = typeof patch === 'function' ? patch(this.state) : patch;
    this.state = { ...this.state, ...p };
    this.listeners.forEach((l) => l());
  }

  private onEvent = (e: FlowEvent) => {
    switch (e.type) {
      case 'task':
        this.set((s) => {
          const list = s.tasks[e.step];
          const i = list.findIndex((t) => t.id === e.task.id);
          const next = i < 0 ? [...list, e.task] : list.map((t, j) => (j === i ? e.task : t));
          return { tasks: { ...s.tasks, [e.step]: next } };
        });
        break;
      case 'log':
        this.set((s) => ({ logs: [...s.logs.slice(-499), e.text] }));
        break;
      case 'attention':
        this.set({ attention: e.attention });
        break;
      case 'device':
        this.set({ device: { label: e.label, tone: e.tone } });
        break;
      case 'writing':
        this.set({ writing: e.active });
        break;
    }
  };

  private ctx(): FlowContext {
    return { ...this.deps, emit: this.onEvent, signal: this.abort.signal };
  }

  /** Runs one wizard step with uniform busy/error/step-state handling. */
  private async run(step: StepId, screen: Screen, fn: (ctx: FlowContext) => Promise<void>) {
    const action = () => this.run(step, screen, fn);
    this.lastAction = action;
    if (this.abort.signal.aborted) this.abort = new AbortController();
    this.set((s) => ({
      screen, busy: true, error: null, attention: null,
      tasks: { ...s.tasks, [step]: [] }, steps: { ...s.steps, [step]: 'active' },
    }));
    try {
      await fn(this.ctx());
      this.set((s) => ({ busy: false, steps: { ...s.steps, [step]: 'done' } }));
    } catch (e) {
      let f = asFlashError(e);
      // Errors from the protocol layer default to 'untouched'. After a complete write that's wrong: in verify
      // the partitions are written but not (yet) verified; in boot they were written and verified.
      if (f.safety === 'untouched' && (step === 'verify' || step === 'boot')) {
        f = new FlashError(f.code, f.message, step === 'verify' ? 'written-unverified' : 'written-verified', f.details);
      }
      const gone = f.code === 'disconnected-during-write' || f.code === 'boot-timeout';
      this.set((s) => ({
        busy: false, writing: false, attention: null,
        device: gone ? { label: f.code === 'boot-timeout' ? 'No ADB device' : 'Disconnected', tone: 'none' } : s.device,
        error: { code: f.code, message: f.message, safety: f.safety, details: f.details, step: screen },
        steps: { ...s.steps, [step]: 'failed' },
      }));
    }
  }

  // ---- actions -------------------------------------------------------------------------------

  async loadSets() {
    this.deps.host.getLoader().then((loader) => this.set({ loader }), () => this.set({ loader: null }));
    try {
      const sets = await this.deps.host.listSets();
      const latest = sets.find((s) => s.verifiedOnTestUnit && !s.experiment) ?? sets.find((s) => !s.experiment) ?? sets[0] ?? null;
      this.set({ sets, setsError: null, setsLoaded: true, selectedTag: this.state.selectedTag ?? latest?.tag ?? null });
    } catch (e) {
      this.set({ setsError: e instanceof Error ? e.message : String(e), setsLoaded: true });
    }
  }

  /** Loader option B: the programmer itself or the Lenovo stock zip. Checks run in detect (and on Home against the pinned key). */
  async useLoaderFile(file: Blob, name: string) {
    try {
      const picked = await loaderFromFile(fileAccess(file), name);
      if (!this.deps.host.setLoaderOverride) throw new Error('This host can’t use a picked loader.');
      // No loader configured yet (typical first run of the app): keep this one, so it's asked for only once.
      this.deps.host.setLoaderOverride(null); // ask for the configured one, not an earlier pick
      const configured = await this.deps.host.getLoader().catch(() => null);
      if (!configured && this.deps.host.rememberLoader) {
        await this.deps.host.rememberLoader(picked.bytes);
        this.deps.host.setLoaderOverride(null);
        const saved = await this.deps.host.getLoader();
        this.set({ loader: saved, loaderError: null });
        this.log(`loader: saved ${picked.info.sha256.slice(0, 16)}… at the configured path`);
        return;
      }
      this.deps.host.setLoaderOverride(picked);
      this.set({ loader: picked.info, loaderError: null });
      this.log(`loader: ${picked.info.fileName} sha256 ${picked.info.sha256.slice(0, 16)}… (picked)`);
    } catch (e) {
      this.set({ loaderError: e instanceof Error ? e.message : String(e) });
    }
  }

  resetLoader() {
    this.deps.host.setLoaderOverride?.(null);
    this.set({ loaderError: null });
    this.deps.host.getLoader().then((loader) => this.set({ loader }), () => this.set({ loader: null }));
  }

  selectSet(tag: string) {
    const set = this.state.sets.find((s) => s.tag === tag);
    this.set({ selectedTag: tag, mode: set?.kind === 'update' ? 'update' : this.state.mode, gateAck: { untested: false, downgrade: false } });
  }

  setMode(mode: InstallMode) {
    this.set({ mode });
  }

  selectedSet(): ImageSet | null {
    return this.state.sets.find((s) => s.tag === this.state.selectedTag) ?? null;
  }

  start(mode: InstallMode) {
    this.resetRun({ mode, path: 'flash' });
    return this.runDetect();
  }

  async startSetupOnly() {
    this.resetRun({ path: 'setup-only' });
    const skipped: Record<StepId, StepState> = { detect: 'skipped', backup: 'skipped', flash: 'skipped', verify: 'skipped', boot: 'skipped', setup: 'active' };
    this.set({ screen: 'setup', busy: true, steps: skipped });
    try {
      const s = await this.deps.gateway.connect();
      if (s.mode !== 'adb') {
        throw new FlashError('device-timeout', 'Setup needs the device running LineageOS 24 with USB debugging on.', 'untouched', { waitingFor: 'adb' });
      }
      this.adb = s;
      const info = await s.info();
      this.set({ androidAfter: info, busy: false, device: { label: `ADB · ${info.serial} · ${info.deviceCommit ?? 'LineageOS 24'}`, tone: 'ok' } });
      await this.loadDeviceSetup();
    } catch (e) {
      const f = asFlashError(e);
      this.set({ busy: false, error: { code: f.code, message: f.message, safety: f.safety, details: f.details, step: 'setup' } });
    }
  }

  runDetect(opts: DetectOptions = {}) {
    return this.run('detect', 'detect', async (ctx) => {
      const r = await detect(ctx, { ...opts, reuse: this.heldEdl ?? undefined, onIdentified: (h) => { this.heldEdl = h; } });
      this.heldEdl = null;
      this.edl = r.edl;
      // Another unit than before (after a reconnect): confirmations given for the old one don't carry over.
      if (this.state.sahara && this.state.sahara.serial !== r.sahara.serial) this.set({ gateAck: { untested: false, downgrade: false } });
      this.set({ sahara: r.sahara, androidBefore: r.android });
      await this.loadUnits();
      const u = this.state.unit;
      if (u) {
        ctx.emit({ type: 'device', label: `EDL · ${u.name}${u.role === 'test' ? ' (test unit)' : ''} · …${r.sahara.serial.slice(-4)}`, tone: 'ok' });
        log(ctx, `unit: ${u.name} (${u.role}), installed ${u.installed ? buildLabel(u.installed.tag) : 'unknown'}`);
      } else log(ctx, `unit ${r.sahara.serial} is new to the units registry`);
      this.set({ onDevice: null });
      if (r.edl) {
        const onDevice = await identifyInstalled(ctx, r.edl, this.state.sets);
        this.set({ onDevice });
        if (onDevice && u?.installed && u.installed.tag !== onDevice.tag) log(ctx, `units registry said ${buildLabel(u.installed.tag)}; the device runs ${buildLabel(onDevice.tag)}`);
      }
      const b = await findBackup(ctx, r.sahara);
      this.set({ backup: b });
    });
  }

  confirmUnknownLoader() {
    return this.runDetect({ allowUnknownLoader: true });
  }

  toBackup() {
    this.set((s) => ({ screen: 'backup', steps: { ...s.steps, backup: 'active' } }));
  }

  useExistingBackup() {
    if (!this.state.backup) return;
    this.set((s) => ({ screen: 'flash', steps: { ...s.steps, backup: 'done' } }));
  }

  makeBackup(fullDump: boolean) {
    return this.run('backup', 'backup', async (ctx) => {
      if (!this.edl || !this.state.sahara) throw new Error('Not connected in EDL');
      const before = this.state.androidBefore;
      const label = `edl${before ? `-los${before.lineageVersion.split('.')[0]}-${before.deviceCommit ?? 'unknown'}` : ''}${fullDump ? '-full' : ''}`;
      const b = await makeBackup(ctx, this.edl, this.state.sahara, label, fullDump);
      this.set({ backup: b });
    });
  }

  flash() {
    return this.run('flash', 'flash', async (ctx) => {
      const set = this.selectedSet();
      if (!set) throw new Error('No image set selected');
      if (!this.edl) throw new Error('Not connected in EDL');
      if (!this.state.backup) throw new FlashError('backup-required', 'Flashing stays locked until this unit has a verified backup.', 'untouched');
      const g = this.gate();
      if ((g?.untested && !this.state.gateAck.untested) || (g?.downgrade && !this.state.gateAck.downgrade)) {
        throw new FlashError('gate', g.downgrade ? `This unit runs ${buildLabel(g.downgrade.from)}, newer than ${buildLabel(g.downgrade.to)}.` : g.rejected ? `The test pipeline rejected this build (${g.rejected.join(', ') || 'FAIL'}).` : 'This build hasn’t run on the test unit yet.', 'untouched');
      }
      const plan = planWrites(set, this.state.mode);
      // A new write makes any earlier readback result meaningless (reflash, rollback).
      this.set((s) => ({ plan, verifyRows: null, steps: { ...s.steps, verify: 'pending' } }));
      await checkImages(ctx, set, plan);
      await writePlan(ctx, this.edl, plan, set);
    }).then(() => {
      if (!this.state.error) return this.verify();
    });
  }

  verify() {
    return this.run('verify', 'verify', async (ctx) => {
      if (!this.edl || !this.state.plan) throw new Error('Nothing to verify');
      this.set({ verifyRows: null });
      const rows = await verifyPlan(ctx, this.edl, this.state.plan);
      this.set({ verifyRows: rows });
    });
  }

  /** After a readback mismatch: write only the bad partitions again, then verify everything. */
  rewrite(partitions: string[]) {
    return this.run('flash', 'flash', async (ctx) => {
      const set = this.selectedSet();
      if (!this.edl || !this.state.plan || !set) throw new Error('Nothing to rewrite');
      await writePlan(ctx, this.edl, this.state.plan.filter((p) => partitions.includes(p.partition)), set);
    }).then(() => {
      if (!this.state.error) return this.verify();
    });
  }

  /** After a disconnect: back to EDL (re-detect), then flash the same plan again. */
  reconnectAndFlash() {
    return this.runDetect().then(() => {
      if (!this.state.error) return this.flash();
    });
  }

  reboot() {
    return this.run('boot', 'boot', async (ctx) => {
      if (!this.edl) throw new Error('Not connected in EDL');
      // Not only the UI: the session itself never reboots after a write that didn't fully read back OK.
      const rows = this.state.verifyRows;
      if (this.state.plan?.length && !(rows?.length && rows.every((r) => r.ok))) {
        throw new FlashError('readback-mismatch', 'Reboot stays locked until every written partition read back OK.', 'written-unverified', { rows: rows ?? [] });
      }
      let r;
      try {
        const readBack = this.state.verifyRows?.length && this.state.verifyRows.every((v) => v.ok) ? this.selectedSet()?.tag ?? null : null;
        r = await bootAndCheck(ctx, this.edl, this.state.mode, this.selectedSet()?.commit?.sha ?? null, readBack);
      } catch (e) {
        if (e instanceof FlashError && e.code === 'boot-timeout') await this.recordInstall(null);
        throw e;
      }
      this.edl = null;
      this.adb = r.adb;
      this.set({ androidAfter: r.android, bootSeconds: r.bootSeconds });
      await this.recordInstall(r.bootSeconds, r.android.serial, r.crashes?.count ?? null);
    });
  }

  /** Reads what the setup screen starts from; failures only cost the hints. */
  private async loadDeviceSetup() {
    if (!this.adb) return;
    try {
      this.set({ deviceSetup: await readDeviceSetup(this.adb) });
    } catch (e) {
      this.log(`reading the current setup: ${e instanceof Error ? e.message : e}`);
    }
  }

  toSetup() {
    this.set((s) => ({ screen: 'setup', error: null, deviceSetup: null, steps: { ...s.steps, setup: 'active' } }));
    void this.loadDeviceSetup();
  }

  applySetup(opts: SetupOptions) {
    return this.run('setup', 'setup', async (ctx) => {
      if (!this.adb) throw new Error('Not connected over ADB');
      const results = await applySetup(ctx, this.adb, opts);
      this.set({ setupResults: results });
    });
  }

  async finish() {
    this.set((s) => ({ screen: 'done', steps: { ...s.steps, setup: s.steps.setup === 'pending' ? 'skipped' : s.steps.setup } }));
    const s = this.state;
    const report = {
      when: new Date().toISOString(), simulated: this.deps.gateway.kind === 'simulated', mode: s.mode, path: s.path,
      set: this.selectedSet()?.tag ?? null, serial: s.sahara?.serial ?? s.androidAfter?.serial ?? null,
      before: s.androidBefore, after: s.androidAfter, plan: s.plan?.map((p) => ({ partition: p.partition, bytes: p.writtenBytes, sha256: p.expectedSha256 })),
      verify: s.verifyRows, bootSeconds: s.bootSeconds, setup: s.setupResults, backup: s.backup?.dir ?? null,
    };
    try {
      const path = await this.deps.host.saveReport(this.selectedSet()?.tag ?? 'setup-only', report);
      this.set({ reportPath: path });
    } catch (e) {
      this.onEvent({ type: 'log', text: `report not saved: ${e instanceof Error ? e.message : e}` });
    }
  }

  retry() {
    return this.lastAction?.();
  }

  /** A line for the technical log from outside the flows (USB layer). */
  log(text: string) {
    this.onEvent({ type: 'log', text });
  }

  /** Real USB only. Call from a click handler (the browser shows its device chooser). */
  requestUsb() {
    return this.deps.gateway.requestPermission?.() ?? Promise.resolve(false);
  }

  setUsbPermissionNeeded(mode: DeviceMode | null) {
    this.set({ usbPermissionNeeded: mode });
  }

  /** The device shows "Allow USB debugging?" (a new browser key). */
  setAdbAuthWaiting(waiting: boolean) {
    if (waiting) this.set({ attention: 'allow-usb-debugging' });
    else if (this.state.attention === 'allow-usb-debugging') this.set({ attention: null });
  }

  get canWrite() {
    return this.deps.gateway.canWrite;
  }

  get isSimulated() {
    return this.deps.gateway.kind === 'simulated';
  }

  /** Leaves EDL without writing anything: the device reboots into whatever it had. */
  async restartDevice() {
    const edl = this.edl;
    this.edl = null;
    if (edl) {
      try {
        await edl.reset();
        this.onEvent({ type: 'log', text: 'edl: reset sent, the device restarts' });
      } catch (e) {
        this.onEvent({ type: 'log', text: `edl reset: ${e instanceof Error ? e.message : e}` });
      }
    }
    this.set({ device: { label: 'Restarting – no device', tone: 'none' } });
    this.goHome();
  }

  stop() {
    this.abort.abort();
  }

  dismissError() {
    this.set({ error: null });
  }

  // ---- units, gate, rollback (PLAN.md §11) ------------------------------------------------------

  async loadUnits() {
    if (!this.deps.host.listUnits) return;
    try {
      const units = await this.deps.host.listUnits();
      const serial = this.state.sahara?.serial;
      this.set({ units, unit: units.find((u) => u.serial === serial) ?? null });
    } catch (e) {
      this.log(`units registry: ${e instanceof Error ? e.message : e}`);
    }
  }

  /** What has to be confirmed before flashing the selected set onto the connected unit (null before detect). */
  gate(): Gate | null {
    const set = this.selectedSet();
    if (!set || !this.state.sahara) return null;
    return gateFor(this.state.unit, set, this.state.units, this.state.onDevice);
  }

  ackGate(kind: 'untested' | 'downgrade', ok: boolean) {
    this.set((s) => ({ gateAck: { ...s.gateAck, [kind]: ok } }));
  }

  async renameUnit(serial: string, patch: { name?: string; role?: 'test' | 'normal' }) {
    await this.deps.host.updateUnit?.(serial, patch);
    await this.loadUnits();
  }

  /** After a boot (or a boot that never came): the unit's history in units.json. */
  private async recordInstall(bootSeconds: number | null, adbSerial?: string, crashes: number | null = null) {
    const serial = this.state.sahara?.serial;
    const set = this.selectedSet();
    if (!serial || !set || !this.deps.host.recordInstall) return;
    const verified = !!this.state.verifyRows?.length && this.state.verifyRows.every((v) => v.ok);
    try {
      await this.deps.host.recordInstall(serial, {
        tag: set.tag, build: set.build, commit: set.commit?.sha ?? null, at: new Date().toISOString(), verified, bootSeconds, crashes, adbSerial,
      });
      await this.loadUnits();
    } catch (e) {
      this.log(`units registry: ${e instanceof Error ? e.message : e}`);
    }
  }

  /** The build to go back to when the new one doesn't boot. */
  previousGood() {
    return previousGood(this.state.unit, this.selectedSet()?.tag ?? '', this.state.sets);
  }

  /** Flash the previous good build (update set, data kept): back to EDL, the same checks and readback. */
  rollback() {
    const prev = this.previousGood();
    if (!prev) return;
    this.log(`rollback to ${prev.tag}`);
    this.selectSet(prev.tag);
    // Going back is a downgrade by definition; "Flash previous build" is the confirmation.
    this.set({ mode: 'update', gateAck: { untested: false, downgrade: true } });
    return this.reconnectAndFlash();
  }

  /** The host, for parts of the UI that talk to it directly (update card). */
  get host(): Host {
    return this.deps.host;
  }

  getSettings() {
    if (!this.deps.host.getSettings) return Promise.reject(new Error('Settings are not available here.'));
    return this.deps.host.getSettings();
  }

  async saveSettings(patch: Parameters<NonNullable<Host['saveSettings']>>[0]) {
    if (!this.deps.host.saveSettings) throw new Error('Settings are not available here.');
    await this.deps.host.saveSettings(patch);
    this.set({ selectedTag: null });
    await this.loadSets();
  }

  openSettings() {
    if (!this.state.busy) this.set({ screen: 'settings', error: null });
  }

  goHome() {
    this.stop();
    this.resetRun({});
    this.set({ screen: 'home' });
  }

  /** Mockup-style jumping between screens (only for the simulator's review mode). */
  jump(screen: Screen) {
    this.set({ screen, error: null });
  }

  private resetRun(patch: Partial<SessionState>) {
    this.abort = new AbortController();
    // Let go of the USB interface (the device stays where it is), so other tools can use it.
    for (const e of new Set([this.edl, this.heldEdl?.edl])) void e?.close?.().catch(() => undefined);
    this.heldEdl = null;
    this.edl = null;
    this.adb = null;
    const keep = { sets: this.state.sets, selectedTag: this.state.selectedTag, setsError: this.state.setsError, setsLoaded: this.state.setsLoaded, logs: this.state.logs, loader: this.state.loader };
    this.state = { ...initialState(), ...keep, mode: this.state.mode, ...patch };
    this.listeners.forEach((l) => l());
  }
}
