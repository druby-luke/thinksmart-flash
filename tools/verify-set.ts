// Hashes every file of an image set the way the page does (companion server → fetch → sparse expansion →
// noble sha256) and compares with SHA256SUMS / EXPANDED.tsv. Needs `pnpm dev`.
//   pnpm exec tsx tools/verify-set.ts [<tag>]   (default: the newest set)
import { BrowserHost } from '../src/host/host.ts';
import { deviceBytes, hashBytes } from '../src/image/stream.ts';

const base = process.env.FLASH_URL ?? 'http://localhost:8787';
const nativeFetch = globalThis.fetch;
globalThis.fetch = ((i: RequestInfo | URL, init?: RequestInit) => nativeFetch(typeof i === 'string' && i.startsWith('/') ? base + i : i, init)) as typeof fetch;

const host = new BrowserHost({ sim: false });
const sets = await host.listSets();
const set = process.argv[2] ? sets.find((s) => s.tag === process.argv[2] || s.tag === `flash-images-${process.argv[2]}`) : sets[0];
if (!set) throw new Error('no such set');
console.log(set.tag, set.kind, set.commit?.sha ?? '');
let bad = 0;
for (const f of set.files) {
  const t = performance.now();
  const stored = await hashBytes(await host.openImage(set, f));
  const okStored = stored.sha256 === f.sha256;
  let line = `${f.name.padEnd(18)} ${String(stored.bytes).padStart(10)} B  SHA256SUMS ${okStored ? '✓' : '✗'}`;
  if (f.expanded) {
    const ex = await hashBytes(deviceBytes(await host.openImage(set, f)));
    const okEx = ex.sha256 === f.expanded.sha256 && ex.bytes === f.expanded.bytes;
    line += `  expanded ${ex.bytes} B ${okEx ? '✓' : '✗'}`;
    if (!okEx) bad++;
  }
  if (!okStored) bad++;
  const s = (performance.now() - t) / 1000;
  console.log(`${line}  ${s.toFixed(1)} s (${((f.expanded?.bytes ?? f.bytes) / 1e6 / s).toFixed(0)} MB/s)`);
}
process.exit(bad ? 1 : 0);
