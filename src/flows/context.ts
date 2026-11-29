import type { Clock } from '../core/clock.ts';
import type { DeviceGateway } from '../device/gateway.ts';
import type { Host, ImageVerifier } from '../host/host.ts';

export type StepId = 'detect' | 'backup' | 'flash' | 'verify' | 'boot' | 'setup';
export type TaskStatus = 'pending' | 'active' | 'done' | 'failed' | 'skipped';

export interface Task {
  id: string;
  label: string;
  detail: string;
  status: TaskStatus;
  bytesDone?: number;
  bytesTotal?: number;
  /** bytes per second, smoothed */
  rateBps?: number;
  etaS?: number;
  tag?: string;
}

/** Something the person has to do with the device. The UI shows an amber card for it. */
export type Attention = 'enter-edl' | 'edl-slow' | 'enable-usb-debugging' | 'allow-usb-debugging' | null;

export type DeviceTone = 'ok' | 'busy' | 'none';

export type FlowEvent =
  | { type: 'task'; step: StepId; task: Task }
  | { type: 'log'; text: string }
  | { type: 'attention'; attention: Attention }
  | { type: 'device'; label: string; tone: DeviceTone }
  | { type: 'writing'; active: boolean };

export interface FlowContext {
  gateway: DeviceGateway;
  host: Host;
  verifier: ImageVerifier;
  clock: Clock;
  emit(e: FlowEvent): void;
  signal?: AbortSignal;
}

/** Keeps one task's state and turns byte progress into speed and time left. */
export class TaskTracker {
  private task: Task;
  private lastT = 0;
  private lastBytes = 0;

  constructor(private readonly ctx: FlowContext, private readonly step: StepId, id: string, label: string, detail = '', tag?: string) {
    this.task = { id, label, detail, status: 'pending', tag };
    this.push();
  }

  private push() {
    this.ctx.emit({ type: 'task', step: this.step, task: { ...this.task } });
  }

  start(detail?: string) {
    this.task = { ...this.task, status: 'active', detail: detail ?? this.task.detail };
    this.lastT = this.ctx.clock.now();
    this.lastBytes = 0;
    this.push();
  }

  /** `detail` names the phase (e.g. downloading, installing); a new phase starts a fresh speed estimate. */
  progress(bytesDone: number, bytesTotal: number, detail?: string) {
    if (detail !== undefined && detail !== this.task.detail) {
      this.task = { ...this.task, detail, rateBps: undefined };
      this.lastT = this.ctx.clock.now();
      this.lastBytes = bytesDone;
    }
    const t = this.ctx.clock.now();
    const dt = (t - this.lastT) / 1000;
    let rate = this.task.rateBps;
    if (dt >= 0.2) {
      const inst = (bytesDone - this.lastBytes) / dt;
      rate = rate === undefined ? inst : rate * 0.7 + inst * 0.3;
      this.lastT = t;
      this.lastBytes = bytesDone;
    }
    const etaS = rate && rate > 0 ? (bytesTotal - bytesDone) / rate : undefined;
    this.task = { ...this.task, status: 'active', bytesDone, bytesTotal, rateBps: rate, etaS };
    this.push();
  }

  done(detail?: string) {
    this.task = { ...this.task, status: 'done', detail: detail ?? this.task.detail, etaS: 0 };
    if (this.task.bytesTotal !== undefined) this.task.bytesDone = this.task.bytesTotal;
    this.push();
  }

  fail(detail?: string) {
    this.task = { ...this.task, status: 'failed', detail: detail ?? this.task.detail };
    this.push();
  }

  skip(detail?: string) {
    this.task = { ...this.task, status: 'skipped', detail: detail ?? this.task.detail };
    this.push();
  }

  /** Runs fn as this task: active → done, or failed with the error re-thrown. */
  async run<T>(fn: () => Promise<T>, doneDetail?: (r: T) => string): Promise<T> {
    this.start();
    try {
      const r = await fn();
      this.done(doneDetail?.(r));
      return r;
    } catch (e) {
      this.fail();
      throw e;
    }
  }
}

export function log(ctx: FlowContext, text: string) {
  const d = new Date();
  const ts = [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
  ctx.emit({ type: 'log', text: `${ts}  ${text}` });
}
