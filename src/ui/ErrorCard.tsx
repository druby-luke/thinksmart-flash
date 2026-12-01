import { useState, type ReactNode } from 'react';
import { WRITABLE } from '../core/device-profile.ts';
import type { FlashSession, UiError } from '../flows/session.ts';
import type { VerifyRow } from '../flows/verify.ts';
import { shortHash } from './format.ts';
import { LoaderLine } from './parts.tsx';
import { buildLabel } from '../core/units.ts';

interface Action {
  label: string;
  kind?: 'primary' | 'danger' | 'ghost';
  onClick: () => void;
  disabled?: boolean;
}

interface Copy {
  title: string;
  body: ReactNode;
  tone: 'stop' | 'attention' | 'info' | 'blocking';
  actions: Action[];
}

const SAFETY_BADGE: Record<UiError['safety'], { text: string; cls: string } | null> = {
  untouched: { text: 'Nothing was written', cls: 'badge-ok' },
  'written-verified': { text: 'Written and verified', cls: 'badge-ok' },
  'written-unverified': { text: 'Reboot locked', cls: 'badge-bad' },
  'partial-write': { text: 'Partly written', cls: 'badge-bad' },
};

/** One line on what the failure left on the device, from its safety (never hard-coded per error code). */
function safetyLine(e: UiError): string {
  switch (e.safety) {
    case 'untouched': return 'Nothing was written.';
    case 'partial-write': return 'A partition was being written and may be incomplete: flash again before rebooting.';
    case 'written-unverified': return 'Everything was written, but not yet read back: don’t reboot; reconnect in EDL and verify.';
    case 'written-verified': return 'Everything was written and verified.';
  }
}

function copyFor(e: UiError, s: FlashSession, extra: { typed: string; setTyped: (v: string) => void }): Copy {
  const home: Action = { label: 'Back to start', kind: 'ghost', onClick: () => s.goHome() };
  const retry: Action = { label: 'Try again', kind: 'primary', onClick: () => void s.retry() };
  switch (e.code) {
    case 'usb-claimed':
      return { tone: 'attention', title: 'Another program is using the device', body: <p>Close other flash tools. On Linux, stop adb with <code className="mono">adb kill-server</code>.</p>, actions: [retry] };
    case 'edl-stale':
      return { tone: 'attention', title: 'The device was still in an earlier EDL session', body: <><p>Only a fresh EDL start can show who the device is, so it was restarted. Nothing was written.</p><p className="small muted">Put it in EDL again (unplug power, hold Vol+ and Vol−, plug in), then try again.</p></>, actions: [retry, home] };
    case 'usb-protocol':
      return { tone: 'attention', title: 'The USB connection broke off', body: <><p>{e.message}</p><p className="small muted">{safetyLine(e)} Power-cycle the device (unplug power, hold Vol+ and Vol−, plug in) and try again, preferably on another port or cable.</p></>, actions: [retry, home] };
    case 'device-timeout':
      return {
        tone: 'attention', title: e.details.waitingFor === 'adb' ? 'The device didn’t come back over ADB' : 'No device found',
        body: e.details.waitingFor === 'adb'
          ? <p>Check that the device runs LineageOS 24 and that <strong>Android debugging</strong> is on and allowed for this computer.</p>
          : <><p>Use a black USB 2.0 port or another cable, unplug other phones, then enter EDL again: unplug power, hold Vol+ and Vol−, plug in.</p>{e.safety !== 'untouched' && <p className="small muted">{safetyLine(e)}</p>}</>,
        actions: [retry, home],
      };
    case 'multiple-devices':
      return { tone: 'attention', title: 'More than one device is connected', body: <p>EDL can’t tell units apart. Unplug the other phones or ThinkSmarts, then try again.</p>, actions: [retry] };
    case 'wrong-device':
      return { tone: 'stop', title: 'This isn’t a ThinkSmart View CD-18781Y', body: <p>The hardware ID or signing key doesn’t match. The tool only writes to this one model.</p>, actions: [home] };
    case 'gpt-mismatch':
      return {
        tone: 'stop', title: 'This isn’t a stock-layout CD-18781Y',
        body: <><p>The partition table differs from the stock layout, so the tool won’t write.</p>
          <ul style={{ margin: '6px 0 0', paddingLeft: 20 }}>{((e.details.problems as string[]) ?? []).map((p) => <li key={p}>{p}</li>)}</ul></>,
        actions: [home],
      };
    case 'loader-missing':
      return { tone: 'attention', title: 'No Firehose loader', body: <><p>The tool needs <code className="mono">prog_emmc_firehose_8953_ddr.mbn</code> from the Lenovo stock package <code className="mono">CD-18781Y.200628.084.zip</code>. Choose the zip itself (only the loader is read from it) or the .mbn, then try again.</p><LoaderLine s={s.getSnapshot()} session={s} /></>, actions: [retry, home] };
    case 'loader-wrong-device':
      return { tone: 'stop', title: 'Loader doesn’t fit this device', body: <p>Its signing certificate isn’t Lenovo’s key for this model. The boot ROM would refuse it. Use the loader from the Lenovo stock package.</p>, actions: [home] };
    case 'loader-unknown':
      return {
        tone: 'attention', title: 'Unknown loader version',
        body: <>
          <p>It’s Lenovo-signed for this device, but this exact file hasn’t been tested with the tool. Tested write behaviour is only guaranteed with the known-good loader.</p>
          <label className="small" style={{ display: 'flex', flexDirection: 'column', gap: 4, fontWeight: 600, marginTop: 10 }}>
            Type USE UNTESTED to continue with this loader
            <input className="text-input" style={{ maxWidth: 260 }} value={extra.typed} onChange={(ev) => extra.setTyped(ev.target.value)} autoComplete="off" />
          </label>
        </>,
        actions: [{ label: 'Continue', kind: 'primary', disabled: extra.typed.trim().toUpperCase() !== 'USE UNTESTED', onClick: () => void s.confirmUnknownLoader() }, home],
      };
    case 'image-corrupt':
      return { tone: 'stop', title: 'Image file corrupted', body: <p><span className="mono">{String(e.details.file)}</span> doesn’t match its SHA256SUMS line. It was caught before any write.</p>, actions: [{ ...retry, label: 'Check again' }, home] };
    case 'image-set-invalid':
      return { tone: 'stop', title: 'This image set can’t be used', body: <p>{e.message}</p>, actions: [home] };
    case 'backup-required':
      return { tone: 'attention', title: 'Back up this unit first', body: <p>Flashing stays locked until a verified backup of this serial exists.</p>, actions: [{ label: 'Go to backup', kind: 'primary', onClick: () => s.toBackup() }] };
    case 'readback-mismatch': {
      const rows = (e.details.rows as VerifyRow[]) ?? [];
      const bad = rows.filter((r) => !r.ok).map((r) => r.partition);
      return {
        tone: 'blocking', title: 'Readback mismatch – do not reboot',
        body: <>
          <p>{bad.join(', ')} reads back differently from what was written. The device stays in EDL, so you can fix it right now.</p>
          <div className="grid-3" style={{ marginTop: 10 }}>
            {rows.map((r) => (
              <div key={r.partition} className="tile" style={{ background: 'var(--surface)', border: r.ok ? undefined : '1px solid var(--bad)' }}>
                <div style={{ fontWeight: 600 }}>{WRITABLE[r.partition as keyof typeof WRITABLE]?.label ?? r.partition}</div>
                <div className={r.ok ? 'status-ok small' : 'status-bad small'}>{r.ok ? 'match ✓' : `expected ${shortHash(r.expected)} got ${shortHash(r.got)}`}</div>
              </div>
            ))}
          </div>
        </>,
        actions: [{ label: `Rewrite ${bad.join(', ')} and verify again`, kind: 'danger', onClick: () => void s.rewrite(bad) }],
      };
    }
    case 'disconnected-during-write': {
      const written = (e.details.written as string[]) ?? [];
      const notStarted = (e.details.notStarted as string[]) ?? [];
      const fraction = e.details.fraction as number | undefined;
      const reason = e.details.reason as string | undefined;
      return {
        tone: 'blocking',
        title: reason === 'stopped' ? 'Stopped while writing' : reason === 'data-mismatch' ? 'The data sent didn’t match the image' : 'The device disconnected while writing',
        body: <>
          <p>{String(e.details.partial)} may be incomplete.{reason === 'data-mismatch' ? ' The image file changed or was read wrongly while it was sent; check the set (sha256sum -c SHA256SUMS) before flashing again.' : ''} The tool doesn’t retry by itself.</p>
          <div className="row" style={{ gap: 8, margin: '10px 0' }}>
            {written.map((p) => <span key={p} className="badge badge-ok">{p} written ✓</span>)}
            <span className="badge" style={{ background: 'var(--badSoft)', color: 'var(--bad)' }}>{String(e.details.partial)} partial{fraction !== undefined ? ` (${Math.round(fraction * 100)} %)` : ''}</span>
            {notStarted.map((p) => <span key={p} className="badge" style={{ background: 'var(--surface2)', color: 'var(--muted)' }}>{p} not started</span>)}
          </div>
          <p>EDL is in the boot ROM, so the device can always be recovered. If reconnecting fails: unplug power, hold Vol+ and Vol−, plug in, and flash again — or restore with native EDL from your backup.</p>
        </>,
        actions: [{ label: 'Reconnect in EDL and flash again', kind: 'primary', onClick: () => void s.reconnectAndFlash() }],
      };
    }
    case 'boot-timeout': {
      const prev = s.previousGood();
      return {
        tone: 'stop', title: 'No boot after 6 minutes',
        body: <><p>The build was written and verified, but Android didn’t finish starting. Your data is still there. Flashing the previous build keeps it.</p>
          {prev ? <p className="small muted">{buildLabel(prev.tag)} last ran fine on this unit. The tool goes back into EDL (from a stuck boot this may need the buttons: unplug power, hold Vol+ and Vol−, plug in).</p>
            : <p className="small muted">No earlier build of this unit is known to the tool. Pick a set on the start screen, or use the shell tools and the backup.</p>}</>,
        actions: prev ? [{ label: `Flash previous build (${buildLabel(prev.tag)})`, kind: 'primary', onClick: () => void s.rollback() }, home] : [home],
      };
    }
    case 'gate':
      return { tone: 'attention', title: 'Confirm first', body: <p>{e.message} Type the confirmation on the flash screen to continue.</p>, actions: [{ label: 'Back to the flash screen', kind: 'primary', onClick: () => s.dismissError() }] };
    case 'setup-failed':
      return { tone: 'stop', title: 'Setup couldn’t finish', body: <p>{e.message}</p>, actions: [retry] };
    case 'cancelled':
      return { tone: 'info', title: 'Stopped', body: <p>You stopped the step.</p>, actions: [retry, home] };
    default:
      return { tone: 'stop', title: 'Something went wrong', body: <p>{e.message}</p>, actions: [retry, home] };
  }
}

export function ErrorCard({ error, session }: { error: UiError; session: FlashSession }) {
  const [typed, setTyped] = useState('');
  const c = copyFor(error, session, { typed, setTyped });
  const badge = SAFETY_BADGE[error.safety];
  const border = c.tone === 'attention' ? 'var(--warnLine)' : c.tone === 'info' ? 'var(--border)' : 'var(--bad)';
  const bg = c.tone === 'blocking' ? 'var(--badSoft)' : 'var(--surface)';
  return (
    <section role="alert" className="card" style={{ border: `${c.tone === 'blocking' ? 2 : 1}px solid ${border}`, background: bg, display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div className="row" style={{ alignItems: 'flex-start' }}>
        <div className="grow" style={{ minWidth: 260 }}>
          <h2 style={{ fontSize: c.tone === 'blocking' ? 20 : 17, color: c.tone === 'attention' ? 'var(--warn)' : c.tone === 'info' ? 'var(--text)' : 'var(--bad)' }}>{c.title}</h2>
        </div>
        {badge && <span className={`badge ${badge.cls}`}>{badge.text}</span>}
      </div>
      <div>{c.body}</div>
      <div className="row">
        {c.actions.map((a) => (
          <button key={a.label} type="button" className={`btn btn-${a.kind ?? 'ghost'}`} onClick={a.onClick} disabled={a.disabled}>{a.label}</button>
        ))}
      </div>
      <details>
        <summary>Details</summary>
        <pre className="mono tiny muted" style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{error.code}: {error.message}{'\n'}{JSON.stringify(error.details, null, 2)}</pre>
      </details>
    </section>
  );
}
