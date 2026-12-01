import { useEffect, useMemo, useState } from 'react';
import { BACKUP_PARTITIONS, KIOSK_SATELLITE, WRITABLE } from '../core/device-profile.ts';
import { planWrites } from '../core/plan.ts';
import type { ImageSet, WritePlanItem } from '../core/types.ts';
import type { FlashSession, SessionState } from '../flows/session.ts';
import type { McpInfo, SettingKey, Settings } from '../host/host.ts';
import { buildLabel } from '../core/units.ts';
import { PRESETS, type AnimationScale, type SetupOptions } from '../flows/setup.ts';
import { bytes, eta, shortHash } from './format.ts';
import { CheckCircle, Lock, Shield } from './icons.tsx';
import { UpdateCard } from './UpdateCard.tsx';
import { AllowUsbDebuggingCard, Bar, EnterEdlCard, LoaderLine, PartitionRow, UsbPermissionCard, ScreenHeader, TaskIcon, TaskList, UsbDebuggingCard } from './parts.tsx';

interface P {
  s: SessionState;
  session: FlashSession;
}

const buildName = (set: ImageSet | null) => (set ? (set.build !== null ? `b${set.build}` : set.tag.replace('flash-images-', '')) : '—');

// ---- home ------------------------------------------------------------------------------------

export function Home({ s, session }: P) {
  const set = session.selectedSet();
  const cleanSets = s.sets.filter((x) => x.kind === 'clean');
  return (
    <div className="stack">
      <div>
        <h1>ThinkSmart Flash</h1>
        <p className="muted">Install or update LineageOS 24 on a Lenovo ThinkSmart View CD-18781Y, then set up Kiosk Satellite.</p>
      </div>
      {!session.isSimulated && <UpdateCard s={s} session={session} />}
      <section aria-labelledby="latest" className="card stack" style={{ gap: 18 }}>
        <div className="row">
          <h2 id="latest">Newest build</h2>
          {set?.verdict?.result === 'FAIL'
            ? <span className="badge badge-bad" title={set.verdict.problems.join(' · ')}>Rejected by the test pipeline</span>
            : set?.verifiedOnTestUnit && <span className="badge badge-ok">Flashed and verified on the test unit{set.verdict?.result === 'WARN' ? ' · pipeline: WARN' : ''}</span>}
          <div className="grow" />
          <label className="small row" style={{ gap: 8 }}>
            <span className="muted">Image set</span>
            <select className="text-input" value={s.selectedTag ?? ''} onChange={(e) => session.selectSet(e.target.value)}>
              {(() => {
                const label = (x: (typeof s.sets)[number]) => `${x.tag.replace('flash-images-', '')} · ${x.kind}${x.commit ? ` · ${x.commit.sha}` : ''}${x.verdict?.result === 'FAIL' ? ' · rejected' : ''}`;
                const plain = s.sets.filter((x) => !x.experiment);
                const exp = s.sets.filter((x) => x.experiment);
                return <>
                  {plain.map((x) => <option key={x.tag} value={x.tag}>{label(x)}</option>)}
                  {exp.length > 0 && <optgroup label="Experiments and variants">{exp.map((x) => <option key={x.tag} value={x.tag}>{label(x)}</option>)}</optgroup>}
                </>;
              })()}
            </select>
          </label>
        </div>
        {s.setsError && <p className="status-bad">Could not read the image sets: {s.setsError}</p>}
        {s.setsLoaded && !s.sets.length && !s.setsError && (
          <div className="row" style={{ gap: 12 }}>
            <p className="muted grow" style={{ minWidth: 280 }}>
              No image sets yet. Put a <span className="mono">flash-images-&lt;tag&gt;</span> folder (with its <span className="mono">SHA256SUMS</span>) in the image sets folder, or choose another folder in Settings.
            </p>
            <button type="button" className="btn btn-ghost" onClick={() => session.openSettings()}>Open settings</button>
          </div>
        )}
        {!set && <LoaderLine s={s} session={session} />}
        {set && (
          <>
            <div className="grid-3">
              <div className="tile tile-accent">
                <div className="tiny muted">Build</div>
                <div style={{ fontSize: 20, fontWeight: 700, color: 'var(--accent)' }}>{buildName(set)}</div>
                <div className="mono tiny muted">{set.commit?.sha ?? 'no DEVICE-COMMIT'}</div>
              </div>
              <div className="tile">
                <div className="tiny muted">Type</div>
                <div style={{ fontSize: 15, fontWeight: 600 }}>{set.kind === 'clean' ? 'Clean set (with wipe images)' : 'Update set (keeps data)'}</div>
                <div className="tiny muted">{set.files.length} files · {bytes(set.files.reduce((a, f) => a + f.bytes, 0))}</div>
              </div>
              <div className="tile">
                <div className="tiny muted">Built</div>
                <div style={{ fontSize: 15, fontWeight: 600 }}>{new Date(set.modified).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</div>
                <div className="mono tiny muted">{set.tag}</div>
              </div>
            </div>
            {set.commit && <p><span className="mono small" style={{ color: 'var(--accent)' }}>{set.commit.sha}</span> {set.commit.subject}</p>}
            {set.verdict?.result === 'FAIL' && (
              <p className="small status-bad">Test run {set.verdict.run} failed{set.verdict.problems.length ? `: ${set.verdict.problems.join(' · ')}` : ''}. Other units only get it after a typed confirmation.</p>
            )}
            <div className="row">
              <button type="button" className="btn btn-primary" onClick={() => void session.start('update')} disabled={!set}>Update a ThinkSmart to {buildName(set)}</button>
              <span className="small muted">Keeps all data · about 5 minutes including readback and boot</span>
            </div>
            <LoaderLine s={s} session={session} />
          </>
        )}
      </section>
      <div className="grid-2">
        <button type="button" className="card-btn" onClick={() => {
          const target = set?.kind === 'clean' ? set : cleanSets[0];
          if (target) session.selectSet(target.tag);
          session.setMode('clean');
          void session.start('clean');
        }} disabled={!cleanSets.length}>
          <span style={{ fontWeight: 700, fontSize: 15 }}>Clean install</span>
          <span className="muted">Fresh LineageOS 24 from 15.1, stock or any build{cleanSets[0] ? ` (${buildName(set?.kind === 'clean' ? set : cleanSets[0])})` : ''}. <strong style={{ color: 'var(--bad)' }}>Erases all data on the device.</strong></span>
        </button>
        <button type="button" className="card-btn" onClick={() => void session.startSetupOnly()}>
          <span style={{ fontWeight: 700, fontSize: 15 }}>Set up Kiosk Satellite only</span>
          <span className="muted">No flashing. Install or repair Kiosk Satellite, Shizuku, permissions and animations.</span>
        </button>
      </div>
    </div>
  );
}

// ---- detect ----------------------------------------------------------------------------------

export function Detect({ s, session }: P) {
  const set = session.selectedSet();
  const done = s.steps.detect === 'done';
  return (
    <div className="stack">
      <ScreenHeader title={done ? 'Device verified' : 'Connecting in EDL mode'} sub={session.isSimulated ? 'EDL is the boot-ROM mode the tool writes in. From LineageOS 24 the tool gets there on its own; no buttons needed.' : 'EDL is the boot-ROM mode the tool writes in. From LineageOS 24 with USB debugging on, the tool gets there on its own; otherwise use the buttons.'} />
      {s.attention === 'enter-edl' || s.attention === 'edl-slow' ? <EnterEdlCard slow={s.attention === 'edl-slow'} onChoose={s.usbPermissionNeeded === 'edl' ? () => void session.requestUsb() : undefined} /> : null}
      {s.attention === 'allow-usb-debugging' && <AllowUsbDebuggingCard />}
      {s.usbPermissionNeeded && s.attention !== 'enter-edl' && s.attention !== 'edl-slow' && <UsbPermissionCard mode={s.usbPermissionNeeded} onChoose={() => void session.requestUsb()} />}
      <TaskList tasks={s.tasks.detect} placeholder={['Connected over ADB', 'Reboot to bootloader', 'lk2nd fastboot found', 'Switch to EDL', 'EDL device found', 'Device identity', 'Loader', 'Storage and partition table']} />
      {done && (
        <div className="row">
          {s.androidBefore && <span className="small muted">Installed: LineageOS {s.androidBefore.lineageVersion} ({s.androidBefore.deviceCommit ?? 'commit unknown'}) → {buildName(set)} ({set?.commit?.sha ?? '?'})</span>}
        </div>
      )}
      <div className="row">
        <button type="button" className="btn btn-primary" disabled={!done} onClick={() => session.toBackup()}>Continue to backup</button>
        {s.busy && <button type="button" className="btn btn-ghost" onClick={() => session.stop()}>Stop</button>}
        <span aria-live="polite" className="small muted">{done ? 'Ready for backup. Nothing has been written.' : s.busy ? 'Working… usually under 15 s' : ''}</span>
      </div>
    </div>
  );
}

// ---- backup ----------------------------------------------------------------------------------

export function Backup({ s, session }: P) {
  const [full, setFull] = useState(true);
  const running = s.busy && s.screen === 'backup';
  const doneCount = s.tasks.backup.filter((x) => x.status === 'done').length;
  const active = s.tasks.backup.find((x) => x.status === 'active');
  // With the full dump there is one more item: the whole eMMC (full-emmc.bin, about 7.3 GB).
  const parts: string[] = [...BACKUP_PARTITIONS, ...(s.tasks.backup.some((x) => x.id === 'emmc') ? ['emmc'] : [])];
  const t = { value: (doneCount / parts.length) * 100 };
  const serial = s.sahara?.serial ?? '';
  const fresh = s.tasks.backup.length > 0;
  return (
    <div className="stack">
      <ScreenHeader title="Back up this unit" sub={<>Partitions such as persist hold this unit’s own calibration and Wi-Fi/Bluetooth addresses. They exist nowhere else, so flashing stays locked until a verified backup of <em>this</em> serial exists.</>} />
      {s.backup && !running ? (
        <section className="card row" style={{ gap: 16 }}>
          <Shield />
          <div style={{ flex: '1 1 300px' }}>
            <div style={{ fontWeight: 700 }}>Verified backup found for serial …{serial.slice(-4)}</div>
            <div className="mono tiny muted">{s.backup.dir} · {s.backup.complete ? 'complete' : 'incomplete'} · {s.backup.files.length} files</div>
          </div>
          <button type="button" className="btn btn-primary" onClick={() => session.useExistingBackup()}>Use this backup</button>
          {!fresh && <button type="button" className="btn btn-ghost" onClick={() => void session.makeBackup(full)}>Make a fresh backup</button>}
        </section>
      ) : !running && !fresh ? (
        <section className="card card-warn row" style={{ gap: 16 }}>
          <div style={{ flex: '1 1 300px' }}>
            <div style={{ fontWeight: 700, color: 'var(--warn)' }}>No backup of serial …{serial.slice(-4)} yet</div>
            <div className="small">The backup is read-only and takes a few minutes. It’s saved per unit, and each file is hash-checked.</div>
          </div>
          <button type="button" className="btn btn-primary" onClick={() => void session.makeBackup(full)}>Back up now</button>
        </section>
      ) : null}
      {(running || fresh) && (
        <section className="card stack" style={{ gap: 14 }}>
          <div className="row">
            <h2>{running ? 'Backing up' : 'Fresh backup'}</h2>
            <span className="grow" />
            <span aria-live="polite" className="small muted">{running ? `${doneCount} of ${parts.length} · ${active ? `${active.label} ${eta(active.etaS)}` : ''}` : 'Saved and verified'}</span>
          </div>
          <Bar value={running ? t.value : 100} done={!running} />
          <div className="grid-4">
            {parts.map((p) => {
              const task = s.tasks.backup.find((x) => x.id === p);
              return (
                <div key={p} className="chip">
                  <TaskIcon status={task?.status ?? 'pending'} />
                  <span className="mono tiny">{p === 'emmc' ? 'full eMMC' : p}</span>
                  {task?.tag === 'unit-only' && <span className="tiny" style={{ marginLeft: 'auto', fontWeight: 600, color: 'var(--warn)' }}>unit-only</span>}
                </div>
              );
            })}
          </div>
        </section>
      )}
      {!s.backup && !running && !fresh && (
        <label className="small row" style={{ gap: 8 }}><input type="checkbox" checked={full} onChange={(e) => setFull(e.target.checked)} />Also a full 7.3 GB eMMC dump, user data included (recommended for the first backup; about 5 more minutes)</label>
      )}
    </div>
  );
}

// ---- flash -----------------------------------------------------------------------------------

function usePlan(session: FlashSession, s: SessionState): { plan: WritePlanItem[] | null; problem: string | null } {
  return useMemo(() => {
    const set = session.selectedSet();
    if (!set) return { plan: null, problem: 'No image set selected.' };
    try {
      return { plan: planWrites(set, s.mode), problem: null };
    } catch (e) {
      return { plan: null, problem: e instanceof Error ? e.message : String(e) };
    }
  }, [session, s.selectedTag, s.mode, s.sets]);
}

export function Flash({ s, session }: P) {
  const [erase, setErase] = useState('');
  const set = session.selectedSet();
  const { plan, problem } = usePlan(session, s);
  const clean = s.mode === 'clean';
  const writes = s.tasks.flash.filter((t) => t.id.startsWith('write-'));
  const checks = s.tasks.flash.filter((t) => t.id.startsWith('check-'));
  const started = s.tasks.flash.length > 0;
  const running = s.busy && s.screen === 'flash';
  const total = plan?.reduce((a, p) => a + p.writtenBytes, 0) ?? 0;
  const written = (plan ?? []).reduce((a, p) => {
    const w = writes.find((x) => x.id === `write-${p.partition}`);
    return a + (w?.status === 'done' ? p.writtenBytes : w?.bytesDone ?? 0);
  }, 0);
  const activeRate = writes.find((w) => w.status === 'active')?.rateBps;
  const t = { done: written, total, value: total ? (written / total) * 100 : 0, etaS: activeRate ? (total - written) / activeRate : undefined };
  const failed = s.steps.flash === 'failed';
  const checking = checks.some((c) => c.status === 'active');
  const gate = session.gate();
  const gateOpen = (!gate?.untested || s.gateAck.untested) && (!gate?.downgrade || s.gateAck.downgrade);
  const blocked = !plan || (clean && erase.trim().toUpperCase() !== 'ERASE') || !s.backup || !session.canWrite || !gateOpen;
  const serial = s.sahara?.serial ?? '';
  return (
    <div className="stack">
      <ScreenHeader
        title={clean ? `Clean install of ${buildName(set)}` : `Update to ${buildName(set)}`}
        sub={clean ? 'Writes system, vendor and fresh userdata, cache and metadata. Boot is written last.' : 'Writes system, vendor and boot. Your data, Wi-Fi and Kiosk Satellite stay. Boot is written last.'}
        right={
          <div className="segs" role="group" aria-label="Install type">
            <button type="button" className="seg" aria-pressed={!clean} disabled={started} onClick={() => session.setMode('update')}>Update · keep data</button>
            <button type="button" className="seg" aria-pressed={clean} disabled={started || set?.kind !== 'clean'} onClick={() => session.setMode('clean')} title={set?.kind !== 'clean' ? 'This image set has no wipe images' : undefined}>Clean install</button>
          </div>
        }
      />
      {problem && <p className="status-bad">{problem}</p>}
      {plan && (
        <section className="card" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div className="row" style={{ alignItems: 'baseline', marginBottom: 8 }}>
            <h2>{plan.length} partitions · {bytes(total)}</h2>
            <span className="grow" />
            <span aria-live="polite" className="small muted">
              {checking ? 'Checking image hashes before writing…' : running ? `${bytes(t.done)} of ${bytes(total)} · ${eta(t.etaS)} · then readback` : failed ? 'Stopped – see the card above' : started && s.steps.flash === 'done' ? 'All partitions written' : `About ${Math.ceil(total / (34 * 1024 * 1024))} s to write, about the same again to verify`}
            </span>
          </div>
          <Bar value={t.value} failed={failed} />
          <div style={{ height: 6 }} />
          {plan.map((p) => (
            <PartitionRow
              key={p.partition}
              name={WRITABLE[p.partition].label}
              file={p.file.name}
              meta={`${bytes(p.writtenBytes)}${p.file.expanded ? ' expanded' : ''} · sector ${WRITABLE[p.partition].firstLba}`}
              task={writes.find((w) => w.id === `write-${p.partition}`)}
              idleText={checks.find((c) => c.id === `check-${p.partition}`)?.status === 'done' ? 'Hash verified · queued' : started ? 'Waiting' : 'Queued'}
              doneText="Written ✓"
            />
          ))}
          <div className="row small muted" style={{ gap: 8, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
            <Lock /> Never written: aboot, persist, modem, GPT, recovery. The tool has no way to write them.
          </div>
        </section>
      )}
      {clean && !started && (
        <section className="card-bad card row" style={{ gap: 14 }}>
          <div style={{ flex: '1 1 340px' }}>
            <div style={{ fontWeight: 700, color: 'var(--bad)' }}>This erases everything on the unit (…{serial.slice(-4)})</div>
            <div className="small">Wi-Fi, accounts, Home Assistant tokens and Kiosk Satellite settings are deleted. Your backup is not affected.</div>
          </div>
          <label className="small" style={{ display: 'flex', flexDirection: 'column', gap: 4, fontWeight: 600 }}>Type ERASE to confirm
            <input className="text-input" value={erase} onChange={(e) => setErase(e.target.value)} autoComplete="off" style={{ width: 180, letterSpacing: '.08em' }} />
          </label>
        </section>
      )}
      {!started && gate?.untested && (
        <GateConfirm word="UNTESTED" ok={s.gateAck.untested} onChange={(v) => session.ackGate('untested', v)}
          title={gate.rejected ? `${buildName(set)} was rejected by the test pipeline` : `${buildName(set)} hasn’t run on the test unit yet`}
          body={gate.rejected
            ? <>It flashed and read back fine on the test unit, but the test run failed{gate.rejected.length ? <>: <strong>{gate.rejected.join(', ')}</strong></> : ''} ({set?.verdict?.run}). Pick another build, or confirm if you need exactly this one.</>
            : <>{s.unit ? <><strong>{s.unit.name}</strong> isn’t the test unit. </> : 'This unit isn’t in the units registry yet. '}New builds go to the test unit first; this one has no VERIFY OK + boot there. Flash the test unit first, or confirm to use this unit as the test.</>} />
      )}
      {!started && gate?.downgrade && (
        <GateConfirm word="DOWNGRADE" ok={s.gateAck.downgrade} onChange={(v) => session.ackGate('downgrade', v)}
          title={`This is older than what ${s.unit?.name ?? 'the unit'} runs`}
          body={<>It runs <strong>{buildLabel(gate.downgrade.from)}</strong>; {buildLabel(gate.downgrade.to)} is older. Data stays, but older builds may not read data written by newer ones.</>} />
      )}
      <div className="row">
        {!started && <button type="button" className={`btn ${clean ? 'btn-danger' : 'btn-primary'}`} disabled={blocked} onClick={() => void session.flash()}>{clean ? 'Erase and flash' : 'Flash device'}</button>}
        {running && (
          <>
            <button type="button" className="btn btn-ghost" onClick={() => { if (confirm('Stopping now leaves the partition being written incomplete. Stop anyway?')) session.stop(); }}>Stop…</button>
            <span className="small muted">Stopping now leaves the partition being written incomplete.</span>
          </>
        )}
        {!s.backup && <span className="small status-bad">Flashing is locked until this unit has a backup.</span>}
        {!session.canWrite && !started && (
          <>
            <span className="small muted">Read-only preview: writing to a real device arrives in the next build (P3).</span>
            <button type="button" className="btn btn-ghost" onClick={() => void session.restartDevice()}>Restart the device</button>
          </>
        )}
      </div>
    </div>
  );
}

// ---- verify ----------------------------------------------------------------------------------

export function Verify({ s, session }: P) {
  const plan = s.plan ?? [];
  const ok = s.steps.verify === 'done';
  const total = plan.reduce((a, p) => a + p.writtenBytes, 0);
  return (
    <div className="stack">
      <ScreenHeader title={ok ? 'Everything matches' : 'Verifying what was written'} sub="Every written byte is read back from the eMMC and hashed. Rebooting only unlocks when everything matches." />
      <section className="card" style={{ paddingTop: 10, paddingBottom: 10 }}>
        {plan.map((p) => {
          const task = s.tasks.verify.find((t) => t.id === `read-${p.partition}`);
          return (
            <PartitionRow
              key={p.partition}
              name={WRITABLE[p.partition].label}
              meta={`expected ${shortHash(p.expectedSha256)}${task?.status === 'done' || task?.status === 'failed' ? ` · read back ${shortHash(task.detail)}` : ''}`}
              task={task}
              idleText="Waiting"
              doneText="Match ✓"
              failedText="Mismatch ✕"
            />
          );
        })}
      </section>
      {ok && (
        <section role="status" className="card card-ok row" style={{ gap: 16 }}>
          <CheckCircle size={40} />
          <div style={{ flex: '1 1 300px' }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: 'var(--ok)' }}>VERIFY OK</div>
            <div>{plan.length} partitions, {bytes(total)} read back. Every hash matches the image set.</div>
          </div>
          <button type="button" className="btn btn-primary" onClick={() => void session.reboot()}>Reboot the device</button>
        </section>
      )}
    </div>
  );
}

// ---- boot ------------------------------------------------------------------------------------

export function Boot({ s, session }: P) {
  const done = s.steps.boot === 'done';
  const clean = s.mode === 'clean';
  return (
    <div className="stack">
      <ScreenHeader title={done ? 'LineageOS 24 is running' : 'Starting LineageOS 24'} sub={clean ? 'The first boot takes 1–3 minutes. After that the tool needs USB debugging for the setup.' : 'Usually about 30 seconds. The tool then checks that the update kept everything.'} />
      {s.attention === 'enable-usb-debugging' && <UsbDebuggingCard />}
      {s.attention === 'allow-usb-debugging' && <AllowUsbDebuggingCard />}
      {s.usbPermissionNeeded && <UsbPermissionCard mode={s.usbPermissionNeeded} onChoose={() => void session.requestUsb()} />}
      <TaskList tasks={s.tasks.boot} />
      <div className="row">
        <button type="button" className="btn btn-primary" disabled={!done} onClick={() => session.toSetup()}>{clean ? 'Continue to setup' : 'Check setup items'}</button>
        <button type="button" className="btn btn-ghost" disabled={!done} onClick={() => void session.finish()}>Finish without setup</button>
        <span aria-live="polite" className="small muted">{done ? `Booted in ${s.bootSeconds} s.` : 'Waiting for Android… up to 6 minutes is normal'}</span>
      </div>
    </div>
  );
}

// ---- setup -----------------------------------------------------------------------------------

type OptKey = Exclude<keyof SetupOptions, 'anim'>;
const OPTIONS: { key: OptKey; title: string; desc: string; warn?: string }[] = [
  { key: 'ks', title: 'Kiosk Satellite', desc: 'Latest arm64-v8a APK from GitHub · sha256 checked against the release' },
  { key: 'perms', title: 'Runtime permissions', desc: `Microphone, camera, media, location, nearby devices, notifications, logs (${KIOSK_SATELLITE.runtimePermissions.length})` },
  { key: 'appops', title: 'Special access', desc: 'Draw over apps, modify settings, usage access, background running and more (8)' },
  { key: 'battery', title: 'Battery whitelist', desc: 'Android never puts Kiosk Satellite to sleep' },
  { key: 'a11y', title: 'Accessibility service', desc: 'Lets Kiosk Satellite handle the screen and buttons' },
  { key: 'notif', title: 'Notification listener', desc: 'Media control from Home Assistant' },
  { key: 'shizuku', title: 'Shizuku for Kiosk Satellite', desc: 'Gives Kiosk Satellite extra system access. Started over USB; this tool restarts it after every update', warn: 'Shizuku stops when the device reboots on its own. Open the tool or Kiosk Satellite to start it again.' },
  { key: 'owner', title: 'Device owner', desc: 'Kiosk Satellite may restart the device and update itself without a tap', warn: 'Can only be removed with a factory reset. Needs a device without accounts.' },
  { key: 'lock', title: 'No lock screen', desc: 'Kiosk Satellite comes straight back after a restart', warn: 'Anyone at the device can use it without a PIN.' },
];

export function Setup({ s, session }: P) {
  const [preset, setPreset] = useState<'kiosk' | 'minimal' | 'custom'>('kiosk');
  // Animations start from what the unit has (someone may have chosen it); not set yet → Off, the kiosk recommendation.
  const [opts, setOpts] = useState<SetupOptions>({ ...PRESETS.kiosk, owner: false, lock: false, anim: '0' });
  const [animTouched, setAnimTouched] = useState(false);
  const ds = s.deviceSetup;
  useEffect(() => {
    if (ds && !animTouched) setOpts((o) => ({ ...o, anim: ds.anim ?? '0' }));
  }, [ds]);
  const running = s.busy && s.screen === 'setup';
  const done = s.steps.setup === 'done' && !!s.setupResults;
  const connected = !!s.androidAfter;
  const statusOf = (id: string) => s.tasks.setup.find((t) => t.id === id);
  const count = OPTIONS.filter((o) => opts[o.key]).length + (opts.anim !== null ? 1 : 0);
  const pick = (p: 'kiosk' | 'minimal' | 'custom') => {
    setPreset(p);
    if (p !== 'custom') setOpts((o) => ({ ...o, ...PRESETS[p], ...(p === 'minimal' ? { owner: false, lock: false } : {}) }));
  };
  return (
    <div className="stack" style={{ gap: 18 }}>
      <ScreenHeader title="Set up Kiosk Satellite" sub="Pick a preset, adjust if you like, then apply. Everything runs over USB debugging and is checked afterwards." />
      <div role="radiogroup" aria-label="Preset" className="grid-3">
        {([['kiosk', 'Kiosk (recommended)', 'Kiosk Satellite with everything it needs, including Shizuku. You decide on device owner and lock screen.'],
          ['minimal', 'Minimal', 'Kiosk Satellite and its runtime permissions. Nothing else changes.'],
          ['custom', 'Custom', 'Choose every item yourself.']] as const).map(([id, title, desc]) => (
          <button key={id} type="button" role="radio" aria-checked={preset === id} className="card-btn" onClick={() => pick(id)} disabled={running || done}>
            <span className="row" style={{ gap: 8, fontWeight: 700 }}>
              <span aria-hidden="true" style={{ width: 16, height: 16, borderRadius: '50%', border: preset === id ? '5px solid var(--accent)' : '2px solid var(--border)' }} />{title}
            </span>
            <span className="small muted">{desc}</span>
          </button>
        ))}
      </div>
      <section className="card" style={{ padding: '6px 22px' }}>
        {OPTIONS.map((o) => {
          const t = statusOf(o.key);
          return (
            <label key={o.key} style={{ display: 'flex', alignItems: 'flex-start', gap: 14, padding: '12px 0', borderBottom: '1px solid var(--border)', cursor: 'pointer' }}>
              <input type="checkbox" checked={opts[o.key]} disabled={running || done} onChange={() => { setPreset('custom'); setOpts((x) => ({ ...x, [o.key]: !x[o.key] })); }} style={{ marginTop: 2 }} />
              <span className="grow" style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span style={{ fontWeight: 600 }}>{o.title}</span>
                <span className="small muted">{t?.status === 'done' || t?.status === 'skipped' || t?.status === 'failed' ? t.detail : o.desc}</span>
                {o.key === 'ks' && ds && (
                  <span className="small muted">
                    {!t && (ds.ksVersion ? `Installed now: ${ds.ksVersion}.` : 'Not installed yet.')}
                    {ds.legacyRendererByRom ? ' Legacy renderer: on, set by the ROM (smoother on this GPU); nothing to change in the app.' : ' This build doesn’t set the legacy renderer: turn it on in Kiosk Satellite (Settings → Device) for smoother menus.'}
                  </span>
                )}
                {o.warn && opts[o.key] && <span className="small" style={{ color: 'var(--warn)', background: 'var(--warnSoft)', borderRadius: 8, padding: '6px 10px', marginTop: 4 }}>{o.warn}</span>}
              </span>
              {t && <TaskIcon status={t.status} />}
            </label>
          );
        })}
        <div className="row" style={{ padding: '14px 0', gap: 14 }}>
          <span style={{ flex: '1 1 260px', display: 'flex', flexDirection: 'column' }}>
            <span style={{ fontWeight: 600 }}>Animations</span>
            <span className="small muted">Window, transition and animator scale. {ds ? (ds.anim !== null ? `Now ${ds.anim === '0' ? 'off' : `${ds.anim}×`} on the device.` : ds.animRaw && ds.animRaw !== 'null' ? `Now ${ds.animRaw}× on the device.` : 'Not set on the device (build default 0.5×); Off suits a kiosk.') : 'The build default is 0.5×.'}</span>
          </span>
          <div className="segs" role="group" aria-label="Animation scale">
            {([['0', 'Off'], ['0.5', '0.5×'], ['1', '1×']] as [AnimationScale, string][]).map(([v, l]) => (
              <button key={v} type="button" className="seg" aria-pressed={opts.anim === v} disabled={running || done} onClick={() => { setAnimTouched(true); setOpts((x) => ({ ...x, anim: v })); }}>{l}</button>
            ))}
          </div>
          {statusOf('anim') && <TaskIcon status={statusOf('anim')!.status} />}
        </div>
      </section>
      <div className="row">
        {!done && <button type="button" className="btn btn-primary" disabled={running || !connected} onClick={() => void session.applySetup(opts)}>{running ? 'Applying…' : `Apply ${count} items`}</button>}
        {done && <button type="button" className="btn btn-primary" onClick={() => void session.finish()}>Finish</button>}
        <span aria-live="polite" className="small muted">
          {!connected ? (s.busy ? 'Connecting over ADB…' : 'Waiting for the device over ADB') : running ? 'Applying…' : done ? (statusOf('verify')?.status === 'done' ? 'Applied and verified.' : 'Applied, but the verification found a problem.') : 'Nothing is changed until you apply.'}
        </span>
      </div>
    </div>
  );
}

// ---- done ------------------------------------------------------------------------------------

export function Done({ s, session }: P) {
  const set = session.selectedSet();
  const setupOk = s.setupResults?.filter((r) => r.status === 'done').length ?? 0;
  return (
    <div className="stack">
      <section className="card stack" style={{ padding: 28, gap: 22 }}>
        <div className="row" style={{ gap: 16 }}>
          <CheckCircle size={52} />
          <div>
            <h1 style={{ margin: 0 }}>{s.path === 'setup-only' ? 'Setup finished' : `The unit is on ${buildName(set)}`}</h1>
            <p className="muted">LineageOS 24 · <span className="mono">{s.androidAfter?.deviceCommit ?? set?.commit?.sha ?? ''}</span>{s.setupResults ? ' · Kiosk Satellite set up' : ''}</p>
          </div>
        </div>
        <div className="grid-4" style={{ gap: 12 }}>
          <div className="tile"><div className="tiny muted">Written</div><div style={{ fontWeight: 700 }}>{s.plan ? s.plan.map((p) => p.partition).join(' · ') : '—'}</div></div>
          <div className="tile tile-ok"><div className="tiny muted">Readback</div><div style={{ fontWeight: 700, color: 'var(--ok)' }}>{s.verifyRows ? 'VERIFY OK' : '—'}</div></div>
          <div className="tile"><div className="tiny muted">Boot</div><div style={{ fontWeight: 700 }}>{s.bootSeconds !== null ? `${s.bootSeconds} s` : '—'}</div></div>
          <div className="tile"><div className="tiny muted">Setup</div><div style={{ fontWeight: 700 }}>{s.setupResults ? `${setupOk} items applied` : 'skipped'}</div></div>
        </div>
        <div className="row">
          <button type="button" className="btn btn-ghost" onClick={() => session.goHome()}>Update another unit</button>
          <button type="button" className="btn btn-ghost" onClick={() => session.goHome()}>Back to start</button>
        </div>
      </section>
      <p className="small muted">{s.reportPath ? <>Report saved: <span className="mono">{s.reportPath}</span></> : 'Saving the report…'}</p>
    </div>
  );
}

// ---- settings --------------------------------------------------------------------------------

const SETTING_FIELDS: { key: SettingKey; label: string; hint: string; optional?: boolean }[] = [
  { key: 'flashDir', label: 'Image sets folder', hint: 'Holds flash-images-<tag>/ folders with SHA256SUMS. Reports are saved next to them.' },
  { key: 'backupsDir', label: 'Backups folder', hint: 'One folder per unit and date. Keep a second copy somewhere else.' },
  { key: 'loaderPath', label: 'Firehose loader', hint: 'prog_emmc_firehose_8953_ddr.mbn from the Lenovo stock package. Picking the stock zip on the start screen saves it here.' },
  { key: 'apkDir', label: 'Downloads folder', hint: 'Kiosk Satellite and Shizuku APKs, checked against their published hashes.' },
  { key: 'sessionLog', label: 'Session log (optional)', hint: 'A Markdown file that gets one line per real run.', optional: true },
  { key: 'updateRepo', label: 'Update mode: GitHub repo', hint: 'The device tree, e.g. druby-luke/tsv-lineage.' },
  { key: 'updateBranch', label: 'Update mode: branch', hint: 'auto = the newest build branch (b40, b41, …); or a fixed branch such as tsv-dev.' },
  { key: 'releaseRepo', label: 'Update mode: release repo (optional)', hint: 'GitHub repo whose releases are image sets (made with scripts/publish-release.sh). For PCs without a build PC.', optional: true },
  { key: 'buildTools', label: 'Update mode: build tools (optional)', hint: 'The project’s tools/ folder with remote.sh and local.env (build PC over SSH). Empty = building is off.', optional: true },
];

function UnitsSection({ s, session }: P) {
  const [names, setNames] = useState<Record<string, string>>({});
  useEffect(() => { void session.loadUnits(); }, [session]);
  if (!session.host.listUnits) return null;
  return (
    <section className="card stack" style={{ gap: 12 }} aria-labelledby="units">
      <div>
        <h2 id="units">Units</h2>
        <p className="small muted">Every ThinkSmart the tool has flashed, by its EDL serial. New builds go to the <strong>test unit</strong> first; other units need a typed confirmation until the test unit has run them.</p>
      </div>
      {!s.units.length && <p className="small muted">None yet. A unit is added after its first update with this tool; the first one becomes the test unit.</p>}
      {s.units.map((u) => (
        <div key={u.serial} className="row" style={{ gap: 12, borderTop: '1px solid var(--border)', paddingTop: 10 }}>
          <input className="text-input" style={{ width: 180 }} value={names[u.serial] ?? u.name} aria-label={`Name of ${u.serial}`}
            onChange={(e) => setNames({ ...names, [u.serial]: e.target.value })}
            onBlur={() => { const n = names[u.serial]; if (n && n !== u.name) void session.renameUnit(u.serial, { name: n }); }} />
          <span className="mono tiny muted">{u.serial}{u.adbSerial ? ` · ${u.adbSerial}` : ''}</span>
          <span className="small grow">{u.installed ? <>Runs <strong>{buildLabel(u.installed.tag)}</strong> <span className="tiny muted">since {new Date(u.installed.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</span></> : <span className="muted">No verified update yet</span>}</span>
          {u.role === 'test'
            ? <span className="badge badge-accent">Test unit</span>
            : <button type="button" className="btn btn-ghost" style={{ minHeight: 32, padding: '0 12px', fontSize: 13 }} onClick={() => void session.renameUnit(u.serial, { role: 'test' })}>Make test unit</button>}
        </div>
      ))}
    </section>
  );
}

export function SettingsScreen({ s, session }: P) {
  const [values, setValues] = useState<Settings | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  useEffect(() => {
    session.getSettings().then(setValues, (e) => setStatus(`Could not load the settings: ${e instanceof Error ? e.message : e}`));
  }, [session]);
  if (!values) return <div className="stack"><ScreenHeader title="Settings" />{status ? <p className="status-bad">{status}</p> : <p className="muted">Loading…</p>}</div>;
  const save = async () => {
    setStatus('Saving…');
    try {
      await session.saveSettings(Object.fromEntries(SETTING_FIELDS.map((f) => [f.key, values[f.key]])));
      setStatus('Saved.');
    } catch (e) {
      setStatus(`Not saved: ${e instanceof Error ? e.message : e}`);
    }
  };
  return (
    <div className="stack">
      <ScreenHeader title="Settings" sub={<>Folders and files the tool uses. Saved in <span className="mono">{values.configFile}</span>.</>} />
      <section className="card stack" style={{ gap: 18 }}>
        {SETTING_FIELDS.map((f) => (
          <label key={f.key} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span style={{ fontWeight: 600 }}>{f.label}</span>
            <input className="text-input mono" style={{ fontSize: 13 }} value={values[f.key] ?? ''} placeholder={f.optional ? 'off' : ''}
              onChange={(e) => setValues({ ...values, [f.key]: e.target.value })} spellCheck={false} />
            <span className="tiny muted">{f.hint}</span>
          </label>
        ))}
      </section>
      <div className="row">
        <button type="button" className="btn btn-primary" onClick={() => void save()}>Save</button>
        <button type="button" className="btn btn-ghost" onClick={() => session.goHome()}>Back to start</button>
        {status && <span className="small muted" role="status">{status}</span>}
      </div>
      <McpSection session={session} />
      <UnitsSection s={s} session={session} />
    </div>
  );
}

/** Settings → MCP server: the app serves its MCP tools at /mcp while this is on. */
function McpSection({ session }: { session: P['session'] }) {
  const host = session.host;
  const [info, setInfo] = useState<McpInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    if (!host.getMcp) return;
    const load = () => host.getMcp!().then((i) => { setInfo(i); setError(null); }, (e) => setError(String(e instanceof Error ? e.message : e)));
    void load();
    const t = setInterval(load, 5000); // shows when a client connects
    return () => clearInterval(t);
  }, [host]);
  if (!host.getMcp) return null;
  const toggle = async () => {
    if (!info) return;
    setBusy(true);
    try {
      setInfo(await host.setMcp!(!info.enabled));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const lines = info ? [
    { id: 'claude', label: 'Claude Code (for all your projects; leave out -s user for this folder only)', text: `claude mcp add -s user --transport http thinksmart-flash ${info.url}` },
    { id: 'json', label: 'Other clients (JSON config)', text: JSON.stringify({ mcpServers: { 'thinksmart-flash': { type: 'http', url: info.url } } }) },
  ] : [];
  const copy = (id: string, text: string) => {
    const done = () => { setCopied(id); setTimeout(() => setCopied(null), 1500); };
    // Fallback when the clipboard API is refused: select the line so Ctrl+C works.
    const select = () => {
      const el = document.getElementById(`mcp-line-${id}`);
      if (el) window.getSelection()?.selectAllChildren(el);
      setError('Copying isn’t allowed here: the line is selected, press Ctrl+C.');
    };
    if (!navigator.clipboard?.writeText) return select();
    navigator.clipboard.writeText(text).then(done, select);
  };
  return (
    <section aria-labelledby="mcp" className="card stack" style={{ gap: 14 }}>
      <div className="row">
        <h2 id="mcp">MCP server</h2>
        {info && (info.enabled
          ? <span className="badge badge-ok">Running</span>
          : <span className="badge" style={{ background: 'var(--surface2)', color: 'var(--muted)' }}>Off</span>)}
        <span className="grow" />
        <button type="button" className={`btn ${info?.enabled ? 'btn-ghost' : 'btn-primary'}`} disabled={!info || busy} onClick={() => void toggle()}>
          {info?.enabled ? 'Stop MCP server' : 'Start MCP server'}
        </button>
      </div>
      <p className="small muted" style={{ margin: 0 }}>
        Lets an assistant such as Claude read the image sets, units and update mode, and start or follow a build. It can’t flash, back up or touch a device: that only happens here, by you. Only programs on this computer can reach it. The switch covers both ways in (this address, and <span className="mono">pnpm mcp</span> over stdio) and stays as you set it across restarts.
      </p>
      {error && <p className="small status-bad" style={{ margin: 0 }}>{error}</p>}
      {info?.enabled && (
        <>
          <div className="small"><span className="muted">Address </span><span className="mono">{info.url}</span>
            <span className="muted"> · {info.connections ? `${info.connections} connection${info.connections === 1 ? '' : 's'}${info.lastClient ? ` · last client: ${info.lastClient}` : ''}${info.lastAt ? ` · last request ${new Date(info.lastAt).toLocaleTimeString()}` : ''}` : 'no client has connected yet'}</span>
          </div>
          {lines.map((l) => (
            <div key={l.id} className="stack" style={{ gap: 4 }}>
              <span className="small" style={{ fontWeight: 600 }}>{l.label}</span>
              <div className="row" style={{ gap: 8 }}>
                <code id={`mcp-line-${l.id}`} className="mono small grow" style={{ background: 'var(--surface2, rgba(0,0,0,.04))', borderRadius: 8, padding: '8px 10px', overflowX: 'auto', whiteSpace: 'nowrap' }}>{l.text}</code>
                <button type="button" className="btn btn-ghost" style={{ minHeight: 32, padding: '0 12px', fontSize: 13 }} onClick={() => copy(l.id, l.text)}>{copied === l.id ? 'Copied' : 'Copy'}</button>
              </div>
            </div>
          ))}
        </>
      )}
    </section>
  );
}

/** A typed confirmation for the update gate (PLAN.md §11). */
function GateConfirm({ word, ok, onChange, title, body }: { word: string; ok: boolean; onChange: (ok: boolean) => void; title: string; body: React.ReactNode }) {
  const [typed, setTyped] = useState('');
  return (
    <section className="card card-warn row" style={{ gap: 14 }} aria-live="polite">
      <div style={{ flex: '1 1 340px' }}>
        <div style={{ fontWeight: 700, color: 'var(--warn)' }}>{title}</div>
        <div className="small">{body}</div>
      </div>
      <label className="small" style={{ display: 'flex', flexDirection: 'column', gap: 4, fontWeight: 600 }}>
        {ok ? 'Confirmed' : `Type ${word} to continue`}
        <input className="text-input" value={typed} autoComplete="off" style={{ width: 180, letterSpacing: '.08em' }}
          onChange={(e) => { setTyped(e.target.value); onChange(e.target.value.trim().toUpperCase() === word); }} />
      </label>
    </section>
  );
}
