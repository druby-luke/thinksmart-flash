// The wizard controller. No React in here: it runs the flows, folds their events into one
// immutable snapshot, and the UI subscribes to it (useSyncExternalStore). The same class
// drives the simulator, the tests and (from P1) the real device.

import type { Clock } from '../core/clock.ts';
import { asFlashError, FlashError, type DeviceSafety, type FlashErrorCode } from '../core/errors.ts';
import { planWrites } from '../core/plan.ts';
import { loaderFromFile } from '../core/loader-file.ts';
import type { AndroidInfo, ImageSet, InstallMode, LoaderInfo, SaharaInfo, WritePlanItem } from '../core/types.ts';
import { fileAccess } from '../core/zip.ts';
import type { AdbSession, DeviceGateway, DeviceMode, EdlSession } from '../device/gateway.ts';
import type { BackupSummary, Host, ImageVerifier } from '../host/host.ts';
import { findBackup, makeBackup } from './backup.ts';
import { bootAndCheck } from './boot.ts';
import type { Attention, DeviceTone, FlowContext, FlowEvent, StepId, Task } from './context.ts';
import { detect, type DetectOptions } from './detect.ts';
import { checkImages, writePlan } from './flash.ts';
import { applySetup, type SetupItemResult, type SetupOptions } from './setup.ts';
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
    screen: 'home', mode: 'update', path: 'flash', sets: [], setsError: null, selectedTag: null,
    device: { label: 'No device connected', tone: 'none' }, tasks: emptyTasks(), steps: pendingSteps(),
    attention: null, writing: false, busy: false, logs: [], error: null, sahara: null, androidBefore: null,
    androidAfter: null, backup: null, plan: null, verifyRows: null, bootSeconds: null, setupResults: null, reportPath: null,
    usbPermissionNeeded: null, loader: null, loaderError: null,
  };
}

export class FlashSession {
  private state: SessionState = initialState();
  private readonly listeners = new Set<() => void>();
  private abort = new AbortController();
  private edl: EdlSession | null = null;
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
      const f = asFlashError(e);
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
      const latest = sets.find((s) => s.verifiedOnTestUnit) ?? sets[0] ?? null;
      this.set({ sets, setsError: null, selectedTag: this.state.selectedTag ?? latest?.tag ?? null });
    } catch (e) {
      this.set({ setsError: e instanceof Error ? e.message : String(e) });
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
    this.set({ selectedTag: tag, mode: set?.kind === 'update' ? 'update' : this.state.mode });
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
    } catch (e) {
      const f = asFlashError(e);
      this.set({ busy: false, error: { code: f.code, message: f.message, safety: f.safety, details: f.details, step: 'setup' } });
    }
  }

  runDetect(opts: DetectOptions = {}) {
    return this.run('detect', 'detect', async (ctx) => {
      const r = await detect(ctx, opts);
      this.edl = r.edl;
      this.set({ sahara: r.sahara, androidBefore: r.android });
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
      const b = await makeBackup(ctx, this.edl, this.state.sahara, label);
      this.set({ backup: b });
    });
  }

  flash() {
    return this.run('flash', 'flash', async (ctx) => {
      const set = this.selectedSet();
      if (!set) throw new Error('No image set selected');
      if (!this.edl) throw new Error('Not connected in EDL');
      if (!this.state.backup) throw new FlashError('backup-required', 'Flashing stays locked until this unit has a verified backup.', 'untouched');
      const plan = planWrites(set, this.state.mode);
      this.set({ plan });
      await checkImages(ctx, set, plan);
      await writePlan(ctx, this.edl, plan, set);
    }).then(() => {
      if (!this.state.error) return this.verify();
    });
  }

  verify() {
    return this.run('verify', 'verify', async (ctx) => {
      if (!this.edl || !this.state.plan) throw new Error('Nothing to verify');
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
      const r = await bootAndCheck(ctx, this.edl, this.state.mode, this.selectedSet()?.commit?.sha ?? null);
      this.edl = null;
      this.adb = r.adb;
      this.set({ androidAfter: r.android, bootSeconds: r.bootSeconds });
    });
  }

  toSetup() {
    this.set((s) => ({ screen: 'setup', error: null, steps: { ...s.steps, setup: 'active' } }));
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
    this.edl = null;
    this.adb = null;
    const keep = { sets: this.state.sets, selectedTag: this.state.selectedTag, setsError: this.state.setsError, logs: this.state.logs, loader: this.state.loader };
    this.state = { ...initialState(), ...keep, mode: this.state.mode, ...patch };
    this.listeners.forEach((l) => l());
  }
}
