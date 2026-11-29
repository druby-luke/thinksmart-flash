import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { STEPS, type FlashSession, type Screen, type SessionState } from '../flows/session.ts';
import type { StepId } from '../flows/context.ts';
import { SCENARIOS } from '../sim/scenarios.ts';
import { ErrorCard } from './ErrorCard.tsx';
import { Check, Chevron, Logo, Warn } from './icons.tsx';
import { Backup, Boot, Detect, Done, Flash, Home, SettingsScreen, Setup, Verify } from './screens.tsx';

const STEP_META: Record<StepId, { title: string; sub: (s: SessionState) => string }> = {
  detect: { title: 'Detect', sub: () => 'Find the device, switch to EDL' },
  backup: { title: 'Backup', sub: () => 'Unit data saved and verified' },
  flash: { title: 'Flash', sub: (s) => (s.mode === 'clean' ? '6 partitions · data erased' : 'system · vendor · boot') },
  verify: { title: 'Verify', sub: () => 'Read back and compare hashes' },
  boot: { title: 'Boot', sub: () => 'Wait for Android' },
  setup: { title: 'Setup', sub: () => 'Kiosk Satellite and options' },
};

export interface SimControls {
  scenario: string;
  speed: number;
  restart(scenario: string, speed: number): void;
}

export function App({ session, sim }: { session: FlashSession; sim: SimControls | null }) {
  const s = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const [logOpen, setLogOpen] = useState(false);
  useBusyGuards(s);
  useEffect(() => {
    void session.loadSets();
  }, [session]);

  const dot = s.device.tone === 'ok' ? 'var(--ok)' : s.device.tone === 'busy' ? 'var(--warn)' : 'var(--muted)';
  const set = session.selectedSet();
  const reviewJump = sim !== null && !s.busy;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <Logo />
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            <span className="brand-name">ThinkSmart Flash</span>
            <span className="tiny muted">LineageOS 24 for the ThinkSmart View</span>
          </div>
        </div>
        <span className="pill" aria-live="polite"><span className="pill-dot" style={{ background: dot }} aria-hidden="true" />{s.device.label}</span>
        {set && <span className="pill pill-outline">Target <strong style={{ color: 'var(--text)' }}>{set.build !== null ? `b${set.build}` : set.tag}</strong><span className="mono tiny">{set.commit?.sha}</span></span>}
        {sim && <span className="sim-banner" title={SCENARIOS.find((x) => x.id === sim.scenario)?.label}>Simulated device</span>}
        {!sim && !session.canWrite && <span className="sim-banner" title="Detect, loader, partition table and backup work on a real device. Writing arrives in P3.">Real device · read-only preview</span>}
        <span className="grow" />
        {s.writing && <span role="status" className="busy-banner"><Warn />Writing to the device – do not unplug</span>}
        {sim && <SimPanel sim={sim} busy={s.busy} />}
        {!sim && !s.busy && <a className="btn btn-ghost" href="?sim=1">Simulator</a>}
        {!sim && !s.busy && <button type="button" className="btn btn-ghost" onClick={() => session.openSettings()}>Settings</button>}
      </header>

      <div className="body">
        <nav aria-label="Steps" className="stepper">
          <button type="button" className="step" data-clickable={!s.busy} onClick={() => !s.busy && session.goHome()} style={{ marginBottom: 10, alignItems: 'center' }}>
            <svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true"><path d="M6 13l8-7 8 7v9H6z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" /></svg>
            <span style={{ fontWeight: 600 }}>Start</span>
          </button>
          <ol>
            {STEPS.map((id, i) => {
              const st = s.steps[id];
              const current = s.screen === id;
              const dotState = st === 'done' ? 'done' : st === 'failed' ? 'failed' : current ? 'current' : st === 'skipped' ? 'skipped' : 'pending';
              return (
                <li key={id}>
                  <button type="button" className="step" data-clickable={reviewJump} aria-current={current ? 'step' : undefined} onClick={() => reviewJump && session.jump(id as Screen)}>
                    <span className="step-dot" data-state={dotState}>{st === 'done' ? <Check /> : i + 1}</span>
                    <span style={{ display: 'flex', flexDirection: 'column' }}>
                      <span className="step-title" style={{ color: current ? 'var(--accent)' : st === 'pending' || st === 'skipped' ? 'var(--muted)' : undefined }}>{STEP_META[id].title}</span>
                      <span className="tiny muted">{st === 'skipped' ? 'Skipped' : STEP_META[id].sub(s)}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
          {sim && <p className="tiny muted" style={{ margin: '18px 8px 0' }}>Simulator: steps are clickable when nothing is running, for reviewing screens.</p>}
        </nav>

        <main className="main">
          {s.error && <div style={{ marginBottom: 20 }}><ErrorCard key={`${s.error.code}-${s.error.message}`} error={s.error} session={session} /></div>}
          {s.screen === 'home' && <Home s={s} session={session} />}
          {s.screen === 'detect' && <Detect s={s} session={session} />}
          {s.screen === 'backup' && <Backup s={s} session={session} />}
          {s.screen === 'flash' && <Flash s={s} session={session} />}
          {s.screen === 'verify' && <Verify s={s} session={session} />}
          {s.screen === 'boot' && <Boot s={s} session={session} />}
          {s.screen === 'setup' && <Setup s={s} session={session} />}
          {s.screen === 'done' && <Done s={s} session={session} />}
          {s.screen === 'settings' && <SettingsScreen s={s} session={session} />}
        </main>
      </div>

      <footer className="logbar">
        <button type="button" className="btn logbar-btn" aria-expanded={logOpen} onClick={() => setLogOpen(!logOpen)}>
          <Chevron open={logOpen} /> Technical log
          <span className="mono tiny" style={{ fontWeight: 400, marginLeft: 8, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.logs.at(-1) ?? ''}</span>
        </button>
        {logOpen && <LogLines lines={s.logs} />}
      </footer>
    </div>
  );
}

function LogLines({ lines }: { lines: string[] }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.scrollTo({ top: ref.current.scrollHeight });
  }, [lines.length]);
  return (
    <div ref={ref} className="loglines mono" role="log" aria-label="Technical log">
      {lines.length ? lines.map((l, i) => <div key={i}>{l}</div>) : <div>Nothing yet.</div>}
    </div>
  );
}

function SimPanel({ sim, busy }: { sim: SimControls; busy: boolean }) {
  const [open, setOpen] = useState(false);
  const [scenario, setScenario] = useState(sim.scenario);
  const [speed, setSpeed] = useState(sim.speed);
  const desc = SCENARIOS.find((x) => x.id === scenario)?.description;
  const toggle = <button type="button" className="btn btn-ghost" aria-expanded={open} onClick={() => setOpen(!open)}>Simulator</button>;
  if (!open) return toggle;
  return (
    <>{toggle}
    <aside className="simpanel" aria-label="Simulator">
      <div className="row"><strong className="grow">Simulator</strong><button type="button" className="btn btn-ghost" style={{ minHeight: 32, padding: '0 10px' }} onClick={() => setOpen(false)}>Close</button></div>
      <label className="small" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>Scenario
        <select className="text-input" value={scenario} onChange={(e) => setScenario(e.target.value)}>
          {SCENARIOS.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
        </select>
      </label>
      <p className="tiny muted">{desc}</p>
      <label className="small" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>Speed
        <select className="text-input" value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
          {[1, 5, 10, 30].map((x) => <option key={x} value={x}>{x === 1 ? 'Real time' : `${x}× faster`}</option>)}
        </select>
      </label>
      <button type="button" className="btn btn-primary" onClick={() => { if (!busy || confirm('A step is running. Restart the simulator anyway?')) sim.restart(scenario, speed); }}>Restart with this scenario</button>
    </aside></>
  );
}

/** Wake lock + close warning while busy, a notification when a long step ends in the background. */
function useBusyGuards(s: SessionState) {
  const wasBusy = useRef(false);
  useEffect(() => {
    if (!s.busy) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', onBeforeUnload);
    let lock: WakeLockSentinel | null = null;
    navigator.wakeLock?.request('screen').then((l) => { lock = l; }, () => undefined);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      void lock?.release();
    };
  }, [s.busy]);
  useEffect(() => {
    if (wasBusy.current && !s.busy && document.hidden && 'Notification' in window && Notification.permission === 'granted') {
      new Notification('ThinkSmart Flash', { body: s.error ? `Stopped: ${s.error.message}` : 'Step finished. Come back to continue.' });
    }
    if (!wasBusy.current && s.busy && 'Notification' in window && Notification.permission === 'default') void Notification.requestPermission();
    wasBusy.current = s.busy;
  }, [s.busy, s.error]);
}
