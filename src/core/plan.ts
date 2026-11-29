import { CLEAN_ORDER, IMAGE_FOR, UPDATE_ORDER, WRITABLE, type WritablePartition } from './device-profile.ts';
import { FlashError } from './errors.ts';
import type { GptEntry, ImageSet, InstallMode, WritePlanItem } from './types.ts';

const SPARSE: WritablePartition[] = ['userdata', 'cache', 'oem'];

/**
 * Turns an image set + mode into the exact list of writes, in flash-clean.sh order (boot last).
 * Refuses anything that could hurt: wipe images in an update, missing files, images larger than their partition.
 */
export function planWrites(set: ImageSet, mode: InstallMode): WritePlanItem[] {
  if (mode === 'clean' && set.kind !== 'clean') {
    throw new FlashError('image-set-invalid', `${set.tag} is an update set: it has no wipe images, so it can't do a clean install.`, 'untouched');
  }
  const order = mode === 'clean' ? CLEAN_ORDER : UPDATE_ORDER;
  return order.map((partition) => {
    const name = IMAGE_FOR[partition];
    const file = set.files.find((f) => f.name === name);
    if (!file) throw new FlashError('image-set-invalid', `${set.tag} has no ${name}.`, 'untouched', { file: name });
    const sparse = SPARSE.includes(partition);
    if (sparse && !file.expanded) {
      throw new FlashError('image-set-invalid', `${name} has no expanded length and hash (EXPANDED.tsv).`, 'untouched', { file: name });
    }
    const writtenBytes = sparse ? file.expanded!.bytes : file.bytes;
    const expectedSha256 = sparse ? file.expanded!.sha256 : file.sha256;
    const limit = WRITABLE[partition].bytes;
    if (writtenBytes > limit) {
      throw new FlashError('image-set-invalid', `${name} (${writtenBytes} bytes) is larger than ${partition} (${limit} bytes).`, 'untouched');
    }
    return { partition, file, writtenBytes, expectedSha256 };
  });
}

/** Both GPT copies must agree and every writable partition must sit at its pinned place. */
export function checkGpt(primary: GptEntry[], backup: GptEntry[]): { ok: true } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const key = (e: GptEntry) => `${e.name}@${e.firstLba}+${e.sectors}`;
  const a = primary.map(key).sort().join('|');
  const b = backup.map(key).sort().join('|');
  if (a !== b) problems.push('The primary and backup GPT differ.');
  for (const spec of Object.values(WRITABLE)) {
    const e = primary.find((x) => x.name === spec.name);
    if (!e) {
      problems.push(`${spec.name} is missing.`);
      continue;
    }
    if (e.firstLba !== spec.firstLba) problems.push(`${spec.name} starts at sector ${e.firstLba}, expected ${spec.firstLba}.`);
    if (e.sectors * 512 !== spec.bytes) problems.push(`${spec.name} is ${e.sectors * 512} bytes, expected ${spec.bytes}.`);
  }
  return problems.length ? { ok: false, problems } : { ok: true };
}
