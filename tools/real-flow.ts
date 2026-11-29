// Runs the app's real flows (FlashSession → detect → backup) against a ThinkSmart in EDL, from Node:
// the same UsbGateway / RealEdlSession / BrowserHost code the page uses, with node-usb's WebUSB instead of
// navigator.usb (headless Chrome can't click through the WebUSB chooser). Needs `pnpm dev` running.
//
//   pnpm exec tsx tools/real-flow.ts [--backup] [--compare <legacy backup dir with SHA256SUMS.rl>]
//                                    [--flash <tag> [--clean]] [--restart]
// --flash runs the app's flash step (backup gate, image check, write, readback verify) with the named set.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { WebUSB } from 'usb';
import { realClock } from '../src/core/clock.ts';
import { FlashSession } from '../src/flows/session.ts';
import { BrowserHost, StreamingVerifier } from '../src/host/host.ts';
import { UsbGateway } from '../src/usb/webusb-gateway.ts';

const { values: a } = parseArgs({
  options: {
    backup: { type: 'boolean', default: false }, compare: { type: 'string' }, restart: { type: 'boolean', default: false },
    flash: { type: 'string' }, clean: { type: 'boolean', default: false },
  },
});

const base = process.env.FLASH_URL ?? 'http://localhost:8787';
const nativeFetch = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
  nativeFetch(typeof input === 'string' && input.startsWith('/') ? base + input : input, init)) as typeof fetch;

const t0 = performance.now();
const ts = () => `${((performance.now() - t0) / 1000).toFixed(1).padStart(6)}s`;
const host = new BrowserHost({ sim: false });
let session: FlashSession | null = null;
const gateway = new UsbGateway({
  usb: new WebUSB({ allowAllDevices: true }) as unknown as USB,
  loaderBytes: (info) => host.getLoaderBytes(info),
  log: (t) => session?.log(t),
});
session = new FlashSession({ gateway, host, verifier: new StreamingVerifier(host), clock: realClock });

let shownLogs = 0;
const seen = new Map<string, string>();
session.subscribe(() => {
  const s = session.getSnapshot();
  for (const l of s.logs.slice(shownLogs)) if (!/Finished sector/.test(l)) console.log(`${ts()} │ ${l}`);
  shownLogs = s.logs.length;
  for (const t of [...s.tasks.detect, ...s.tasks.backup, ...s.tasks.flash, ...s.tasks.verify]) {
    const line = `${t.status} ${t.detail ?? ''}`;
    if (t.status !== 'active' && seen.get(t.id) !== line) {
      seen.set(t.id, line);
      console.log(`${ts()} ${t.status === 'done' ? '✓' : t.status === 'failed' ? '✗' : '·'} ${t.label}: ${t.detail ?? ''}`);
    }
  }
});

const fail = (where: string) => {
  const e = session.getSnapshot().error;
  if (!e) return;
  console.error(`${where} failed: [${e.code}] ${e.message}`, e.details);
  process.exit(1);
};

await session.loadSets();
if (a.flash) {
  const tag = session.getSnapshot().sets.find((x) => x.tag === a.flash || x.tag === `flash-images-${a.flash}`)?.tag;
  if (!tag) throw new Error(`no image set ${a.flash}`);
  session.selectSet(tag);
}
await session.start(a.clean ? 'clean' : 'update');
fail('detect');
const s = session.getSnapshot();
console.log(`${ts()} detect ok: serial ${s.sahara?.serial}; existing backup: ${s.backup?.dir ?? 'none'}`);

if (a.backup) {
  session.toBackup();
  await session.makeBackup(false);
  fail('backup');
  const b = session.getSnapshot().backup!;
  console.log(`${ts()} backup ${b.dir}: ${b.files.length} files, complete=${b.complete}`);
  if (a.compare) {
    const ref = new Map<string, string>();
    for (const line of (await readFile(join(a.compare, 'SHA256SUMS.rl'), 'utf8')).split('\n')) {
      const m = line.match(/^([0-9a-f]{64})\s+\*?(\S+)\.bin$/);
      if (m) ref.set(m[2] === 'gpt_main0' ? 'gpt' : m[2]!, m[1]!);
    }
    let bad = 0;
    for (const f of b.files) {
      const r = ref.get(f.name.replace(/\.img$/, ''));
      const v = !r ? '(no reference)' : r === f.sha256 ? 'matches edl ✓' : 'DIFFERS ✗';
      if (r && r !== f.sha256) bad++;
      console.log(`         ${f.name.padEnd(16)} ${String(f.bytes).padStart(11)} B  ${f.sha256.slice(0, 16)}  ${v}`);
    }
    if (bad) process.exit(1);
  }
}

if (a.flash) {
  if (!session.getSnapshot().backup) throw new Error('no verified backup of this unit: refusing to flash');
  session.useExistingBackup();
  const w0 = performance.now();
  await session.flash();
  fail('flash/verify');
  const st = session.getSnapshot();
  console.log(`${ts()} flash + verify of ${st.selectedTag} (${st.mode}) took ${((performance.now() - w0) / 1000).toFixed(0)} s`);
  for (const r of st.verifyRows ?? []) console.log(`         ${JSON.stringify(r)}`);
}

if (a.restart) {
  await session.restartDevice();
  console.log(`${ts()} restart sent`);
}
process.exit(0);
