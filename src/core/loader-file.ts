// Loader option B (PLAN.md §10): the person picks the programmer itself or the Lenovo stock zip.
// Pure and environment-neutral: the browser, the server and the tests all describe a loader the same way.

import { sha256 } from '@noble/hashes/sha2.js';
import { parseLoader } from './loader-parse.ts';
import type { LoaderInfo } from './types.ts';
import { extract, listZip, type RandomAccess } from './zip.ts';

export const LOADER_NAME = 'prog_emmc_firehose_8953_ddr.mbn';

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

export function describeLoader(bytes: Uint8Array, fileName: string, source: LoaderInfo['source']): LoaderInfo {
  const parsed = parseLoader(bytes);
  const root = parsed.certificates.at(-1);
  return {
    fileName,
    bytes: bytes.length,
    sha256: hex(sha256(bytes)),
    rootCertSha256: root ? hex(sha256(root)) : '',
    isArmElf32: parsed.isArmElf32,
    segments: parsed.segments,
    certificates: parsed.certificates.length,
    source,
  };
}

export class LoaderFileError extends Error {}

/** A picked .mbn, or the stock zip (CD-18781Y.*.zip, the programmer is in <release>/image/). */
export async function loaderFromFile(ra: RandomAccess, fileName: string): Promise<{ info: LoaderInfo; bytes: Uint8Array }> {
  const head = await ra.read(0, Math.min(4, ra.size));
  const isZip = head[0] === 0x50 && head[1] === 0x4b;
  if (!isZip) {
    if (ra.size > 8 << 20) throw new LoaderFileError('That file is too large to be a Firehose programmer.');
    const bytes = await ra.read(0, ra.size);
    return { info: describeLoader(bytes, fileName, 'dropped-file'), bytes };
  }
  const entries = await listZip(ra);
  const hit = entries.find((e) => e.name.endsWith(`/image/${LOADER_NAME}`)) ?? entries.find((e) => e.name.split('/').pop() === LOADER_NAME);
  if (!hit) throw new LoaderFileError(`This zip has no ${LOADER_NAME}. Use the Lenovo stock package CD-18781Y.`);
  const bytes = await extract(ra, hit);
  return { info: describeLoader(bytes, `${fileName} → ${hit.name}`, 'stock-zip'), bytes };
}
