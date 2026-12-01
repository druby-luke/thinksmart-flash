// Update mode on the start screen (PLAN.md §11): newest tsv-dev on GitHub → build it on the build PC →
// update a ThinkSmart with the normal wizard. The build runs in the companion server; this card follows it.

import { useEffect, useRef, useState } from 'react';
import type { Job, UpdateStatus } from '../core/update.ts';
import type { FlashSession, SessionState } from '../flows/session.ts';
import { TaskIcon } from './parts.tsx';

const ago = (iso: string) => {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
};
const clock = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor((ms / 1000) % 60)).padStart(2, '0')}`;
const buildName = (tag: string) => tag.replace(/^build/, 'b');

export function UpdateCard({ s, session }: { s: SessionState; session: FlashSession }) {
  const host = session.host;
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [showLog, setShowLog] = useState(false);
  // A start request is on its way: no second one (the server refuses it too).
  const [pending, setPending] = useState(false);
  const [, tick] = useState(0);
  const lastState = useRef<string | null>(null);

  const refresh = (fresh = false) => host.updateStatus?.(fresh).then(setStatus, (e) => setStatus({ error: String(e) } as UpdateStatus));
  useEffect(() => {
    void refresh();
    const stop = host.watchBuild?.((j) => setJob(j));
    return () => stop?.();
  }, [host]);
  // When a build finishes: reload the sets, refresh the status, notify if the tab is in the background.
  useEffect(() => {
    if (!job) return;
    if (lastState.current === 'running' && job.state !== 'running') {
      void session.loadSets();
      void refresh(true);
      if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
        new Notification('ThinkSmart Flash', { body: job.state === 'done' ? `${buildName(job.tag)} is ready: connect a ThinkSmart.` : `Build stopped: ${job.error ?? job.state}` });
      }
    }
    lastState.current = job.state;
  }, [job]);
  useEffect(() => {
    if (job?.state !== 'running') return;
    const t = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, [job?.state]);

  if (!host.updateStatus || s.busy) return null;
  const head = status?.head ?? null;
  const running = job?.state === 'running';
  const readySet = status?.localSet ?? (job?.state === 'done' ? job.tag : null);
  const readyBuild = s.sets.find((x) => x.tag === `flash-images-${readySet}` || x.tag === readySet)?.build ?? null;
  const newerLocal = readyBuild === null ? null : s.sets.find((x) => x.build !== null && x.build > readyBuild) ?? null;
  const start = async (allowResync = false) => {
    if (!head || pending) return;
    setPending(true);
    setStartError(null);
    if ('Notification' in window && Notification.permission === 'default') void Notification.requestPermission();
    try {
      await host.startBuild!(head.sha, allowResync);
    } catch (e) {
      setStartError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(false);
    }
  };
  const download = async () => {
    if (pending) return;
    setPending(true);
    setStartError(null);
    if ('Notification' in window && Notification.permission === 'default') void Notification.requestPermission();
    try {
      await host.startDownload!();
    } catch (e) {
      setStartError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(false);
    }
  };
  const updateTo = (tag: string) => {
    const full = s.sets.find((x) => x.tag === `flash-images-${tag}` || x.tag === tag)?.tag;
    if (full) session.selectSet(full);
    void session.start('update');
  };

  return (
    <section aria-labelledby="upd" className="card stack" style={{ gap: 14 }}>
      <div className="row">
        <h2 id="upd">Newest on GitHub</h2>
        <span className="mono small muted">{status?.repo ?? ''} · {status?.branch ?? ''}</span>
        <span className="grow" />
        <button type="button" className="btn btn-ghost" style={{ minHeight: 32, padding: '0 12px', fontSize: 13 }} onClick={() => void refresh(true)} disabled={running}>Check again</button>
      </div>

      {!status && <p className="muted small">Checking GitHub…</p>}
      {status?.error && <p className="status-bad small">Can’t check GitHub: {status.error}</p>}

      {head && (
        <div className="row" style={{ gap: 14, alignItems: 'baseline' }}>
          <span style={{ fontSize: 20, fontWeight: 700, color: 'var(--accent)' }}>{buildName(head.tag)}</span>
          <a className="mono small" href={head.url} target="_blank" rel="noreferrer">{head.short}</a>
          <span className="small" style={{ flex: '1 1 300px' }}>{head.subject.replace(/^b\d+:\s*/, '')}</span>
          <span className="tiny muted">{ago(head.date)}</span>
        </div>
      )}

      {head && status && !running && !(job?.sha === head.sha && job.error) && (
        readySet ? (
          <div className="row">
            <span className="badge badge-ok">Up to date · built as flash-images-{readySet}</span>
            <span className="grow" />
            {newerLocal ? (
              // GitHub's tsv-dev is behind a local set (built from another branch): never offer the older one
              // with the same big button as the newest build below.
              <span className="small muted">Your image sets have a newer build: {buildName(newerLocal.tag.replace(/^flash-images-/, ''))}</span>
            ) : s.selectedTag !== `flash-images-${readySet}` && (
              <button type="button" className="btn btn-primary" onClick={() => updateTo(readySet)}>Update a ThinkSmart to {buildName(readySet)}</button>
            )}
          </div>
        ) : (
          <div className="stack" style={{ gap: 10 }}>
            {status.commits.length > 0 && (
              <div className="small">
                <strong>{status.commits.length} new commit{status.commits.length > 1 ? 's' : ''}</strong> since {buildName(status.newestLocal?.tag ?? '')}:
                <ul style={{ margin: '6px 0 0', paddingLeft: 20 }}>
                  {status.commits.slice(0, 8).map((c) => (
                    <li key={c.sha}><a className="mono" href={c.url} target="_blank" rel="noreferrer">{c.short}</a> {c.subject} <span className="tiny muted">· {ago(c.date)}</span></li>
                  ))}
                  {status.commits.length > 8 && <li className="muted">…and {status.commits.length - 8} more</li>}
                </ul>
              </div>
            )}
            <div className="row">
              {status.canBuild ? (
                <>
                  <button type="button" className="btn btn-primary" onClick={() => void start()} disabled={pending}>Build {buildName(head.tag)} on the build PC</button>
                  <span className="small muted">Incremental build ≈ 5–15 min. The ThinkSmart doesn’t need to be connected meanwhile.</span>
                </>
              ) : (
                <span className="small muted">Not built yet, and no build PC is set up (Settings → build tools).</span>
              )}
            </div>
          </div>
        )
      )}
      {status?.release && !running && (
        <div className="row" style={{ gap: 12, borderTop: '1px solid var(--border)', paddingTop: 12 }}>
          <span className="small" style={{ flex: '1 1 320px' }}>
            Newest release: <a href={status.release.url} target="_blank" rel="noreferrer"><strong>{status.release.name}</strong></a>
            <span className="tiny muted"> · {ago(status.release.publishedAt)} · {(status.release.bytes / 1e9).toFixed(2)} GB · {status.releaseRepo}</span>
          </span>
          {status.release.local
            ? <span className="badge badge-ok">In your flash folder</span>
            : <button type="button" className={`btn ${status.canBuild ? 'btn-ghost' : 'btn-primary'}`} onClick={() => void download()} disabled={pending}>Download {buildName(status.release.tag)}</button>}
        </div>
      )}
      {status?.releaseError && !status.canBuild && <p className="small muted">Releases: {status.releaseError}</p>}
      {startError && <p className="status-bad small" role="alert">{startError}</p>}

      {job && (job.state === 'running' || job.state === 'failed' || job.state === 'cancelled' || (job.state === 'done' && Date.now() - (job.endedAt ?? 0) < 3600_000)) && (
        <div className="stack" style={{ gap: 8, borderTop: '1px solid var(--border)', paddingTop: 12 }}>
          <div className="row">
            <strong>{(job.sha ? { running: 'Building', done: 'Built', cancelled: 'Build stopped:', failed: 'Build failed:' } : { running: 'Downloading', done: 'Downloaded', cancelled: 'Download stopped:', failed: 'Download failed:' })[job.state]} {buildName(job.tag)}</strong>
            <span className="mono tiny muted">{job.sha ? `${job.sha.slice(0, 7)} · ` : ''}{clock((job.endedAt ?? Date.now()) - job.startedAt)}</span>
            <span className="grow" />
            {running && <button type="button" className="btn btn-ghost" style={{ minHeight: 32, padding: '0 12px', fontSize: 13 }} onClick={() => { if (confirm(job.sha ? 'Stop the build? The build host keeps what it has built so far.' : 'Stop the download?')) void host.cancelBuild?.(); }}>Stop</button>}
          </div>
          <ol className="tasks">
            {job.stages.map((st) => (
              <li key={st.id} className="task" data-status={st.status === 'active' ? 'active' : st.status} style={{ padding: '6px 0' }}>
                <TaskIcon status={st.status} />
                <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
                  <span className="task-label small" style={{ fontWeight: 600 }}>{st.label}{st.startedAt && st.status !== 'pending' ? <span className="tiny muted" style={{ fontWeight: 400 }}> · {clock((st.endedAt ?? Date.now()) - st.startedAt)}</span> : null}</span>
                  {st.detail && <span className="mono tiny muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{st.detail}</span>}
                </span>
              </li>
            ))}
          </ol>
          {job.error && (
            <div className="card card-bad" style={{ padding: '12px 16px' }} role="alert">
              <p className="small" style={{ whiteSpace: 'pre-wrap' }}>{job.error}</p>
              {job.logPath && <p className="tiny muted mono" style={{ marginTop: 6 }}>Build log: {job.logPath}</p>}
              <div className="row" style={{ marginTop: 10 }}>
                <button type="button" className="btn btn-ghost" onClick={() => void start()} disabled={pending}>Try again</button>
                {/resync/.test(job.error) && <button type="button" className="btn btn-danger" onClick={() => { if (confirm('Run resync-upstream.sh on the build host? It takes about an hour and resets the patched projects.')) void start(true); }}>Allow resync and build</button>}
              </div>
            </div>
          )}
          {job.state === 'done' && <div className="row"><span className="badge badge-ok">flash-images-{job.tag} is in your flash folder · hashes checked</span><span className="grow" /><button type="button" className="btn btn-primary" onClick={() => updateTo(job.tag)}>Update a ThinkSmart to {buildName(job.tag)}</button></div>}
          <details open={showLog} onToggle={(e) => setShowLog((e.target as HTMLDetailsElement).open)}>
            <summary>Build log ({job.log.length} lines)</summary>
            {showLog && <div className="loglines mono" style={{ borderRadius: 8, maxHeight: 200 }}>{job.log.slice(-60).map((l, i) => <div key={i}>{l}</div>)}</div>}
          </details>
        </div>
      )}
    </section>
  );
}
