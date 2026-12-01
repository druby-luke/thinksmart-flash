import { WRITABLE, type WritablePartition } from '../core/device-profile.ts';
import { FlashError } from '../core/errors.ts';
import type { ImageSet, WritePlanItem } from '../core/types.ts';
import type { EdlSession } from '../device/gateway.ts';
import { deviceBytes } from '../image/stream.ts';
import { log, TaskTracker, type FlowContext } from './context.ts';

/** Every image is hashed against its catalog entry before the first write. A mismatch writes nothing. */
export async function checkImages(ctx: FlowContext, set: ImageSet, plan: WritePlanItem[]): Promise<void> {
  for (const item of plan) {
    const t = new TaskTracker(ctx, 'flash', `check-${item.partition}`, item.file.name, 'Checking SHA256SUMS…');
    t.start();
    const got = await ctx.verifier.verify(set, item.file, (d, n) => t.progress(d, n), ctx.signal);
    if (got !== item.file.sha256) {
      t.fail('Hash mismatch');
      throw new FlashError('image-corrupt', `${item.file.name} doesn’t match its SHA256SUMS line.`, 'untouched', {
        file: item.file.name, expected: item.file.sha256, got, bytes: item.file.bytes,
      });
    }
    t.done('Hash verified');
  }
  log(ctx, `image set ${set.tag}: ${plan.length} files match SHA256SUMS`);
}

/** Writes the plan in order (boot last). On a disconnect it reports exactly what is written, partial and untouched. */
export async function writePlan(ctx: FlowContext, edl: EdlSession, plan: WritePlanItem[], set: ImageSet): Promise<void> {
  const trackers = new Map<WritablePartition, TaskTracker>();
  for (const item of plan) {
    trackers.set(item.partition, new TaskTracker(ctx, 'flash', `write-${item.partition}`, WRITABLE[item.partition].label, item.file.name));
  }
  const written: WritablePartition[] = [];
  ctx.emit({ type: 'writing', active: true });
  try {
    for (const item of plan) {
      const t = trackers.get(item.partition)!;
      t.start('Writing…');
      log(ctx, `program ${item.partition} start ${WRITABLE[item.partition].firstLba} bytes ${item.writtenBytes}`);
      try {
        const open = ctx.host.openImage
          ? async () => deviceBytes(await ctx.host.openImage!(set, item.file, ctx.signal))
          : undefined;
        await edl.write(item.partition, { name: item.file.name, bytes: item.writtenBytes, sha256: item.expectedSha256, open },
          (p) => t.progress(p.bytesDone, p.bytesTotal), ctx.signal);
      } catch (e) {
        // Refused before the first byte (guards, a missing file): nothing new was written to this partition.
        if (e instanceof FlashError && e.safety === 'untouched' && !e.details.started && !e.details.fraction) {
          t.fail('Not written');
          if (written.length === 0) throw e;
          throw new FlashError(e.code, e.message, 'partial-write', { ...e.details, written, notStarted: plan.slice(plan.indexOf(item)).map((i) => i.partition) });
        }
        const fraction = e instanceof FlashError && typeof e.details.fraction === 'number' ? e.details.fraction : undefined;
        t.fail(fraction !== undefined ? `Partial (${Math.round(fraction * 100)} %)` : 'Interrupted');
        const notStarted = plan.slice(plan.indexOf(item) + 1).map((i) => i.partition);
        // Why it stopped, so the card doesn't call a stop or a data mismatch a disconnect.
        const reason = ctx.signal?.aborted || (e instanceof FlashError && e.code === 'cancelled') ? 'stopped'
          : e instanceof FlashError && e.code === 'readback-mismatch' ? 'data-mismatch' : 'connection';
        throw new FlashError('disconnected-during-write', `${item.partition} may be incomplete.`, 'partial-write', {
          written, partial: item.partition, fraction, notStarted, reason, cause: e instanceof Error ? e.message : String(e),
        });
      }
      written.push(item.partition);
      t.done('Written');
    }
  } finally {
    ctx.emit({ type: 'writing', active: false });
  }
}
