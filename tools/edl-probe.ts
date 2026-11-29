// Read-only check of our own Sahara/Firehose code against a real ThinkSmart in EDL (05c6:9008), via node-usb.
//
//   pnpm exec tsx tools/edl-probe.ts [--loader <mbn>] [--compare <backup dir with SHA256SUMS.rl>]
//                                    [--parts boot,persist,...] [--save <dir>] [--reset]
//
// Never writes the eMMC: the session has no write path in P1.

import { createWriteStream } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { WebUSB } from 'usb';
import { DEVICE } from '../src/core/device-profile.ts';
import { checkLoader } from '../src/core/loader-checks.ts';
import { checkGpt } from '../src/core/plan.ts';
import { RealEdlSession } from '../src/edl/session.ts';
import { openBulkPipe } from '../src/usb/pipe.ts';
import { readLoader } from '../server/catalog.ts';

const { values: a } = parseArgs({
  options: {
    loader: { type: 'string', default: join(homedir(), 'ThinkSmartView/image/prog_emmc_firehose_8953_ddr.mbn') },
    compare: { type: 'string' },
    parts: { type: 'string' },
    save: { type: 'string' },
    reset: { type: 'boolean', default: false },
    trace: { type: 'boolean', default: false },
  },
});

const t0 = performance.now();
const ts = () => `${((performance.now() - t0) / 1000).toFixed(2).padStart(7)}s`;
const log = (l: string) => console.log(`${ts()} ${l}`);

const webusb = new WebUSB({ allowAllDevices: true });
const devices = (await webusb.getDevices()).filter((d) => d.vendorId === DEVICE.usb.edl.vendorId && d.productId === DEVICE.usb.edl.productId);
if (devices.length !== 1) {
  console.error(`expected exactly one device in EDL (05c6:9008), found ${devices.length}`);
  process.exit(2);
}
const raw = await openBulkPipe(devices[0]!);
const short = (b: Uint8Array) => (b[0] === 0x3c ? new TextDecoder().decode(b.subarray(0, 120)).replace(/\s+/g, ' ') : Buffer.from(b.subarray(0, 32)).toString('hex')) + (b.length > 32 ? ` …(${b.length} B)` : '');
const pipe: typeof raw = !a.trace ? raw : {
  write: async (d) => { if (d.length < 4096) log(`  > ${short(d)}`); await raw.write(d); },
  read: async (t) => { const d = await raw.read(t); log(`  < ${short(d)}`); return d; },
  readExact: async (n, t) => { const d = await raw.readExact(n, t); if (n < 4096) log(`  <x ${short(d)}`); return d; },
  drain: async (t) => { const d = await raw.drain(t); log(`  <drain ${d.length} B`); return d; },
  close: () => raw.close(),
  abandon: () => raw.abandon(),
};
const loader = await readLoader(a.loader!);
if (!loader) throw new Error(`no loader at ${a.loader}`);
const edl = new RealEdlSession(pipe, { loaderBytes: async () => new Uint8Array(await readFile(a.loader!)), log });

let exit = 0;
try {
  const state = await edl.probe();
  if (state === 'sahara') {
    const info = await edl.identify();
    log(`identify: serial ${info.serial}, hwid ${info.hwid} ✓, pk_hash ✓`);
    const verdict = checkLoader(loader, info.pkHash);
    log(`loader: ${verdict.ok ? (verdict.knownGood ? 'Lenovo-signed, matches this device, known-good ✓' : 'matches device, NOT known-good') : `REFUSED (${verdict.reason})`}`);
    if (!verdict.ok || !verdict.knownGood) throw new Error('loader refused');
  } else {
    log(`device already runs a programmer (${state}); skipping Sahara`);
  }
  let last = 0;
  await edl.uploadLoader(loader, (d, t) => { if (d === t || d - last > 100_000) { last = d; log(`upload ${d}/${t}`); } });
  const st = await edl.storage();
  log(`storage: ${st.totalSectors} sectors × ${st.sectorBytes} B ${st.totalSectors === DEVICE.totalSectors ? '✓' : `✗ expected ${DEVICE.totalSectors}`}`);
  const gpt = await edl.readGpt();
  const g = checkGpt(gpt.primary, gpt.backup);
  log(`gpt: ${gpt.primary.length} partitions, ${g.ok ? 'matches the pinned layout ✓' : `MISMATCH: ${g.problems.join(' ')}`}`);
  if (!g.ok) exit = 1;

  const want = new Map<string, string>();
  if (a.compare) {
    for (const line of (await readFile(join(a.compare, 'SHA256SUMS.rl'), 'utf8')).split('\n')) {
      const m = line.match(/^([0-9a-f]{64})\s+\*?(\S+)\.bin$/);
      if (m) want.set(m[2]!, m[1]!);
    }
  }
  const parts = a.parts ? a.parts.split(',') : [];
  if (a.save) await mkdir(a.save, { recursive: true });
  for (const p of parts) {
    const s = performance.now();
    let lastPct = -1;
    const out = a.save ? createWriteStream(join(a.save, `${p}.bin`)) : null;
    const r = await edl.readForBackup(p, ({ bytesDone, bytesTotal }) => {
      const pct = Math.floor((bytesDone / bytesTotal) * 10);
      if (pct !== lastPct && bytesTotal > 50e6) { lastPct = pct; process.stdout.write(`\r${ts()} ${p} ${pct * 10}%   `); }
    }, undefined, out ? (c) => { out.write(Buffer.from(c)); } : undefined);
    if (out) await new Promise((res) => out.end(res));
    const secs = (performance.now() - s) / 1000;
    const ref = want.get(p);
    const verdict = ref ? (ref === r.sha256 ? 'matches edl ✓' : `DIFFERS from edl ${ref.slice(0, 12)}`) : '(no reference)';
    if (ref && ref !== r.sha256) exit = 1;
    process.stdout.write('\r');
    log(`${p.padEnd(10)} ${String(r.bytes).padStart(11)} B  ${(r.bytes / 1e6 / secs).toFixed(1).padStart(5)} MB/s  ${r.sha256.slice(0, 16)}  ${verdict}`);
  }
  if (a.reset) {
    await edl.reset();
    log('reset sent');
  } else {
    await pipe.close();
    log('left in EDL with Firehose running');
  }
} catch (e) {
  console.error(e);
  exit = 1;
  await pipe.close();
}
process.exit(exit);
