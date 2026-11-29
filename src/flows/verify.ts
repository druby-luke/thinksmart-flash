import { WRITABLE } from '../core/device-profile.ts';
import { FlashError } from '../core/errors.ts';
import type { WritePlanItem } from '../core/types.ts';
import type { EdlSession } from '../device/gateway.ts';
import { log, TaskTracker, type FlowContext } from './context.ts';

export interface VerifyRow {
  partition: string;
  expected: string;
  got: string;
  ok: boolean;
}

/**
 * Reads back exactly the written length of every partition and compares its sha256 with the
 * image set (SHA256SUMS, or EXPANDED.tsv for wipe images). Only an all-OK result unlocks reboot.
 */
export async function verifyPlan(ctx: FlowContext, edl: EdlSession, plan: WritePlanItem[]): Promise<VerifyRow[]> {
  const trackers = plan.map((i) => new TaskTracker(ctx, 'verify', `read-${i.partition}`, WRITABLE[i.partition].label, i.expectedSha256));
  const rows: VerifyRow[] = [];
  ctx.emit({ type: 'writing', active: true });
  try {
    for (const [n, item] of plan.entries()) {
      const t = trackers[n]!;
      t.start('Reading back…');
      const got = await edl.readHash(item.partition, item.writtenBytes, (p) => t.progress(p.bytesDone, p.bytesTotal), ctx.signal);
      const ok = got === item.expectedSha256;
      rows.push({ partition: item.partition, expected: item.expectedSha256, got, ok });
      log(ctx, `read ${item.partition} ${item.writtenBytes} bytes sha256 ${got.slice(0, 8)}… ${ok ? 'OK' : 'MISMATCH'}`);
      if (ok) t.done(got);
      else t.fail(got);
    }
  } finally {
    ctx.emit({ type: 'writing', active: false });
  }
  const bad = rows.filter((r) => !r.ok);
  if (bad.length) {
    throw new FlashError('readback-mismatch', `${bad.map((r) => r.partition).join(', ')} reads back differently from what was written.`, 'written-unverified', { rows });
  }
  log(ctx, 'VERIFY OK');
  return rows;
}
