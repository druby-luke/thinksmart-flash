import { BACKUP_PARTITIONS, UNIT_ONLY } from '../core/device-profile.ts';
import { FlashError } from '../core/errors.ts';
import type { SaharaInfo } from '../core/types.ts';
import type { EdlSession } from '../device/gateway.ts';
import type { BackupSummary } from '../host/host.ts';
import { log, TaskTracker, type FlowContext } from './context.ts';

/** The backup gate: a complete backup of this serial must exist before any write. */
export async function findBackup(ctx: FlowContext, sahara: SaharaInfo): Promise<BackupSummary | null> {
  const b = await ctx.host.findBackup(sahara.serial);
  if (b) log(ctx, `backup found: ${b.dir} (${b.complete ? 'complete' : 'incomplete'})`);
  else log(ctx, `no backup for serial ${sahara.serial}`);
  return b && b.complete ? b : null;
}

/**
 * Reads every backup partition (unit-only ones included) and saves it with its hash.
 * Real devices stream the bytes to the host, which re-hashes the saved file; the simulator only reports sizes and hashes.
 */
/**
 * Reads every backup partition (and with `fullDump` the whole eMMC as full-emmc.bin, about 7.3 GB, userdata
 * included: what `edl rf` makes) into a new backup folder. Each file is hashed while read and again on disk.
 */
export async function makeBackup(ctx: FlowContext, edl: EdlSession, sahara: SaharaInfo, label: string, fullDump = false): Promise<BackupSummary> {
  const writer = await ctx.host.createBackup(sahara.serial, label);
  log(ctx, `backup → ${writer.dir}`);
  const parts: string[] = [...BACKUP_PARTITIONS, ...(fullDump ? ['emmc'] : [])];
  const trackers = parts.map(
    (p) => new TaskTracker(ctx, 'backup', p, p === 'emmc' ? 'full eMMC' : p, '', (UNIT_ONLY as readonly string[]).includes(p) ? 'unit-only' : undefined),
  );
  for (const [i, p] of parts.entries()) {
    const t = trackers[i]!;
    t.start('Reading…');
    const name = p === 'emmc' ? 'full-emmc.bin' : `${p}.img`;
    const sink = writer.openFile?.(name);
    const r = await edl.readForBackup(p, (pr) => t.progress(pr.bytesDone, pr.bytesTotal), ctx.signal, sink ? (c) => sink.write(c) : undefined);
    if (sink) await sink.close(r.bytes, r.sha256);
    else await writer.addFile(name, r.bytes, r.sha256);
    log(ctx, `backup ${name} ${r.bytes} B sha256 ${r.sha256.slice(0, 16)}…`);
    t.done('Saved and verified');
  }
  const summary = await writer.finish();
  if (!summary.complete) throw new FlashError('backup-required', 'The backup did not complete.', 'untouched');
  log(ctx, `backup complete: ${summary.files.length} files`);
  return summary;
}
