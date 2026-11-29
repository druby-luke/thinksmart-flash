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
 * P0: the simulator returns sizes and hashes; P1 streams the bytes to disk and re-hashes the saved file.
 */
export async function makeBackup(ctx: FlowContext, edl: EdlSession, sahara: SaharaInfo, label: string): Promise<BackupSummary> {
  const writer = await ctx.host.createBackup(sahara.serial, label);
  log(ctx, `backup → ${writer.dir}`);
  const trackers = BACKUP_PARTITIONS.map(
    (p) => new TaskTracker(ctx, 'backup', p, p, '', (UNIT_ONLY as readonly string[]).includes(p) ? 'unit-only' : undefined),
  );
  for (const [i, p] of BACKUP_PARTITIONS.entries()) {
    const t = trackers[i]!;
    t.start('Reading…');
    const r = await edl.readForBackup(p, (pr) => t.progress(pr.bytesDone, pr.bytesTotal), ctx.signal);
    await writer.addFile(`${p}.img`, r.bytes, r.sha256);
    t.done('Saved and verified');
  }
  const summary = await writer.finish();
  if (!summary.complete) throw new FlashError('backup-required', 'The backup did not complete.', 'untouched');
  log(ctx, `backup complete: ${summary.files.length} files`);
  return summary;
}
