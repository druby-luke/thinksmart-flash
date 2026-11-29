import { useRef, type ReactNode } from 'react';
import { DEVICE } from '../core/device-profile.ts';
import { checkLoader } from '../core/loader-checks.ts';
import type { Task } from '../flows/context.ts';
import type { FlashSession, SessionState } from '../flows/session.ts';
import { bytes, eta, pct, rate } from './format.ts';
import { CheckCircle, EdlIllustration, FailCircle, SkipCircle } from './icons.tsx';

export function TaskIcon({ status }: { status: Task['status'] }) {
  return (
    <span className="task-icon">
      {status === 'done' && <CheckCircle label="Done" />}
      {status === 'failed' && <FailCircle label="Failed" />}
      {status === 'skipped' && <SkipCircle />}
      {status === 'active' && <span className="spin" role="img" aria-label="In progress" />}
      {status === 'pending' && <span className="task-pending" aria-hidden="true" />}
    </span>
  );
}

/** A checklist of steps (detect, boot). */
export function TaskList({ tasks, placeholder }: { tasks: Task[]; placeholder?: string[] }) {
  const shown: Task[] = tasks.length
    ? tasks
    : (placeholder ?? []).map((label, i) => ({ id: `p${i}`, label, detail: '', status: 'pending' }));
  return (
    <section className="card card-tight">
      <ol className="tasks">
        {shown.map((t) => (
          <li key={t.id} className="task" data-status={t.status}>
            <TaskIcon status={t.status} />
            <span className="grow" style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
              <span className="task-label" style={{ fontWeight: 600 }}>{t.label}</span>
              {t.detail && <span className="mono tiny muted" style={{ overflowWrap: 'anywhere' }}>{t.detail}</span>}
            </span>
            {t.status === 'active' && t.bytesTotal ? <span className="small status-active">{Math.round(pct(t.bytesDone, t.bytesTotal))} %</span> : null}
          </li>
        ))}
      </ol>
    </section>
  );
}

export function Bar({ value, done, failed, thin }: { value: number; done?: boolean; failed?: boolean; thin?: boolean }) {
  return (
    <div className={`bar${thin ? ' bar-thin' : ''}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(value)}>
      <span style={{ width: `${value}%` }} data-done={done} data-failed={failed} />
    </div>
  );
}

/** One partition row with progress, speed and time left (flash + verify screens). */
export function PartitionRow(props: { name: string; file?: string; meta: string; task?: Task; idleText: string; doneText: string; failedText?: string }) {
  const t = props.task;
  const status = t?.status ?? 'pending';
  const value = status === 'done' ? 100 : pct(t?.bytesDone, t?.bytesTotal);
  let text = props.idleText;
  let cls = 'muted';
  if (status === 'active') {
    text = [t?.detail?.replace('…', ''), rate(t?.rateBps), eta(t?.etaS)].filter(Boolean).join(' · ');
    cls = 'status-active';
  } else if (status === 'done') {
    text = props.doneText;
    cls = 'status-ok';
  } else if (status === 'failed') {
    text = props.failedText ?? t?.detail ?? 'Failed';
    cls = 'status-bad';
  }
  return (
    <div className="part-row">
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        <span style={{ fontWeight: 600 }}>{props.name}</span>
        {props.file && <span className="mono tiny muted">{props.file}</span>}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
        <Bar value={value} done={status === 'done'} failed={status === 'failed'} thin />
        <span className="mono tiny muted" style={{ overflowWrap: 'anywhere' }}>{props.meta}</span>
      </div>
      <span className={`small ${cls}`} style={{ textAlign: 'right' }}>{text}</span>
    </div>
  );
}

export function totals(tasks: Task[]) {
  const total = tasks.reduce((a, t) => a + (t.bytesTotal ?? 0), 0);
  const done = tasks.reduce((a, t) => a + (t.status === 'done' ? t.bytesTotal ?? 0 : t.bytesDone ?? 0), 0);
  const active = tasks.find((t) => t.status === 'active');
  const remaining = total - done;
  const r = active?.rateBps;
  return { total, done, value: pct(done, total), etaS: r ? remaining / r : undefined, totalText: bytes(total) };
}

export function ScreenHeader({ title, sub, right }: { title: string; sub?: ReactNode; right?: ReactNode }) {
  return (
    <div className="row" style={{ alignItems: 'flex-end' }}>
      <div style={{ flex: '1 1 360px' }}>
        <h1>{title}</h1>
        {sub && <p className="muted">{sub}</p>}
      </div>
      {right}
    </div>
  );
}

export function EnterEdlCard({ slow, onChoose }: { slow: boolean; onChoose?: () => void }) {
  return (
    <section aria-labelledby="man" className="card card-warn row" style={{ gap: 24 }}>
      <EdlIllustration />
      <div style={{ flex: '1 1 280px', display: 'flex', flexDirection: 'column', gap: 10 }}>
        <h2 id="man" style={{ color: 'var(--warn)' }}>Put the device in EDL by hand</h2>
        <ol style={{ margin: 0, paddingLeft: 20, display: 'flex', flexDirection: 'column', gap: 4 }}>
          <li>Unplug the power cable.</li>
          <li>Hold <strong>Vol+</strong> and <strong>Vol−</strong> on the top edge.</li>
          <li>Plug the power back in while you keep holding.</li>
          <li>Release after about 5 seconds. The screen stays black; that is correct.</li>
        </ol>
        <div aria-live="polite" className="row" style={{ gap: 10, fontWeight: 600 }}><span className="spin" aria-hidden="true" />Looking for the EDL device (05c6:9008)…</div>
        {onChoose && (
          <div className="row" style={{ gap: 10 }}>
            <button type="button" className="btn btn-primary" onClick={onChoose}>Choose the device</button>
            <span className="small muted">Once the screen is black, pick <strong>QUSB__BULK</strong> in the browser's list. The browser asks again each time the device enters EDL.</span>
          </div>
        )}
        {slow ? (
          <div role="status" style={{ background: 'var(--surface)', borderRadius: 10, padding: '10px 12px' }}>
            <strong>Still nothing after 20 s.</strong>
            <ul style={{ margin: '4px 0 0', paddingLeft: 20 }}>
              <li>Use a black USB 2.0 port; USB 3 ports often fail in EDL.</li>
              <li>Try another cable: some only charge.</li>
              <li>Only one ThinkSmart on USB; unplug other phones.</li>
              <li>Try the button combination again.</li>
            </ul>
          </div>
        ) : (
          <p className="small muted">Nothing after 20 s? Use a black USB 2.0 port or another cable, unplug other phones, and close other adb programs.</p>
        )}
      </div>
    </section>
  );
}

export function UsbDebuggingCard() {
  return (
    <section className="card card-warn stack" style={{ gap: 8 }}>
      <h2 style={{ color: 'var(--warn)' }}>On the device: turn on USB debugging</h2>
      <ol style={{ margin: 0, paddingLeft: 20, display: 'flex', flexDirection: 'column', gap: 3 }}>
        <li>Finish or skip the setup wizard.</li>
        <li>Settings → About tablet → tap <strong>Build number</strong> 7 times.</li>
        <li>Settings → System → Developer options → <strong>Android debugging</strong> on.</li>
        <li>Tap <strong>Always allow</strong> on the prompt that appears.</li>
      </ol>
      <div className="row" style={{ gap: 10, fontWeight: 600 }}><span className="spin" aria-hidden="true" />Waiting for the device to allow this computer…</div>
    </section>
  );
}

/** Check 4 of PLAN.md §10: one line that says which loader will be used and whether it passed. */
export function LoaderLine({ s, session }: { s: SessionState; session: FlashSession }) {
  const input = useRef<HTMLInputElement>(null);
  const l = s.loader;
  const verdict = l ? checkLoader(l, DEVICE.pkHash) : null;
  const from = l?.source === 'configured-path' ? 'configured path' : l?.source === 'stock-zip' ? 'from the stock zip' : l?.source === 'dropped-file' ? 'picked file' : 'simulated';
  const pick = (
    <>
      <input ref={input} type="file" accept=".mbn,.zip,.elf,application/zip" className="sr-only" tabIndex={-1} aria-hidden="true"
        onChange={(e) => { const f = e.target.files?.[0]; if (f) void session.useLoaderFile(f, f.name); e.target.value = ''; }} />
      <button type="button" className="btn btn-ghost" style={{ minHeight: 32, padding: '0 12px', fontSize: 13 }} onClick={() => input.current?.click()}>
        {l ? 'Use another file…' : 'Choose the stock zip or .mbn…'}
      </button>
      {l && l.source !== 'configured-path' && l.source !== 'simulated' && (
        <button type="button" className="btn btn-ghost" style={{ minHeight: 32, padding: '0 12px', fontSize: 13 }} onClick={() => session.resetLoader()}>Back to the configured one</button>
      )}
    </>
  );
  return (
    <div className="row small" style={{ gap: 10 }}>
      <span className="muted">Loader</span>
      {!l && <span className="status-bad">None found. Choose <span className="mono">CD-18781Y.*.zip</span> (Lenovo stock package) or <span className="mono">{'prog_emmc_firehose_8953_ddr.mbn'}</span>.</span>}
      {l && verdict && (
        verdict.ok ? (
          <span>
            <span className={verdict.knownGood ? 'status-ok' : ''} style={verdict.knownGood ? undefined : { color: 'var(--warn)', fontWeight: 600 }}>
              Lenovo-signed · matches this model · {verdict.knownGood ? 'known-good ✓' : 'not tested with the tool'}
            </span>
            <span className="mono tiny muted" style={{ marginLeft: 8 }}>{l.sha256.slice(0, 8)}… · {from}</span>
          </span>
        ) : (
          <span className="status-bad">{verdict.note} <span className="mono tiny">{l.fileName}</span></span>
        )
      )}
      {pick}
      {s.loaderError && <span className="status-bad" role="alert">{s.loaderError}</span>}
    </div>
  );
}

const MODE_NAME = { edl: 'QUSB__BULK (EDL)', fastboot: 'the lk2nd fastboot device', adb: 'ThinkView Smart' } as const;

/** The browser can only see a device after a pick in its chooser (EDL: after every new EDL entry). */
export function UsbPermissionCard({ mode, onChoose }: { mode: 'edl' | 'fastboot' | 'adb'; onChoose: () => void }) {
  return (
    <section className="card card-warn row" style={{ gap: 16 }} aria-live="polite">
      <div style={{ flex: '1 1 320px', display: 'flex', flexDirection: 'column', gap: 6 }}>
        <h2 style={{ color: 'var(--warn)' }}>Allow the browser to use the device</h2>
        <p className="small">The device switched to {mode === 'edl' ? 'EDL' : mode === 'fastboot' ? 'lk2nd fastboot' : 'Android'}. Pick <strong>{MODE_NAME[mode]}</strong> in the browser’s list.{mode === 'edl' ? ' The browser asks again each time the device enters EDL.' : ' The browser remembers this one.'}</p>
      </div>
      <button type="button" className="btn btn-primary" onClick={onChoose}>Choose the device</button>
    </section>
  );
}

export function AllowUsbDebuggingCard() {
  return (
    <section className="card card-warn" style={{ display: 'flex', flexDirection: 'column', gap: 6 }} role="status">
      <h2 style={{ color: 'var(--warn)' }}>Allow USB debugging on the ThinkSmart</h2>
      <p className="small">The device shows <strong>“Allow USB debugging?”</strong> for this browser. Tick <strong>Always allow from this computer</strong> and tap <strong>Allow</strong>. This is asked once per browser.</p>
    </section>
  );
}
