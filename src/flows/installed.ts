// Which build is on the unit right now? Read from the device itself, not from units.json: a unit flashed by the
// shell tools (or another PC) isn't in the registry, and the downgrade guard must still see it. boot.img differs
// per build (kernel + ramdisk carry the build), so the hash of the boot partition, read over exactly a set's
// boot.img length, names the set. 32 MiB, about a second in EDL. Read-only.

import type { ImageSet } from '../core/types.ts';
import type { EdlSession } from '../device/gateway.ts';
import { log, type FlowContext } from './context.ts';

export interface OnDevice {
  tag: string;
  build: number | null;
}

export async function identifyInstalled(ctx: FlowContext, edl: EdlSession, sets: ImageSet[]): Promise<OnDevice | null> {
  // boot.img of every set → (length, hash). Sets are sorted newest first; the first match wins.
  const boots = sets.flatMap((s) => {
    const f = s.files.find((x) => x.name === 'boot.img');
    return f ? [{ set: s, bytes: f.expanded?.bytes ?? f.bytes, sha256: f.expanded?.sha256 ?? f.sha256 }] : [];
  });
  const sizes = [...new Set(boots.map((b) => b.bytes))].slice(0, 3);
  try {
    for (const bytes of sizes) {
      const got = await edl.readHash('boot', bytes, () => undefined, ctx.signal);
      const hit = boots.find((b) => b.bytes === bytes && b.sha256 === got);
      if (hit) {
        log(ctx, `on the device: ${hit.set.tag} (boot partition matches)`);
        return { tag: hit.set.tag, build: hit.set.build };
      }
    }
    log(ctx, 'on the device: a build that isn’t in the image sets folder (boot partition matches no set)');
  } catch (e) {
    log(ctx, `on the device: unknown (${e instanceof Error ? e.message : e})`);
  }
  return null;
}
