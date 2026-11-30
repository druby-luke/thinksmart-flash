// units.json: serial → name, role, installed build, history (PLAN.md §11). Lives next to the backups, which are
// per unit as well. Written only by this server.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Installed, Unit } from '../src/core/units.ts';

interface File { version: 1; units: Unit[] }

async function load(path: string): Promise<File> {
  const t = await readFile(path, 'utf8').catch(() => null);
  if (!t) return { version: 1, units: [] };
  const f = JSON.parse(t) as File;
  return { version: 1, units: Array.isArray(f.units) ? f.units : [] };
}

/** Write to a temp file and rename, so a crash never leaves half a registry. */
async function save(path: string, f: File): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, JSON.stringify(f, null, 2) + '\n');
  await rename(`${path}.tmp`, path);
}

// One writer at a time (two requests could otherwise interleave read-modify-write).
let queue: Promise<unknown> = Promise.resolve();
function locked<T>(fn: () => Promise<T>): Promise<T> {
  const p = queue.then(fn, fn);
  queue = p.catch(() => undefined);
  return p;
}

export const listUnits = async (path: string) => (await load(path)).units;

const validSerial = (s: string) => /^0x[0-9a-f]{8}$/.test(s);

export function updateUnit(path: string, serial: string, patch: { name?: string; role?: 'test' | 'normal' }): Promise<Unit> {
  return locked(async () => {
    if (!validSerial(serial)) throw new Error('bad serial');
    const f = await load(path);
    const u = f.units.find((x) => x.serial === serial);
    if (!u) throw new Error('unknown unit');
    if (typeof patch.name === 'string' && patch.name.trim()) u.name = patch.name.trim().slice(0, 60);
    if (patch.role === 'test') for (const x of f.units) x.role = x === u ? 'test' : 'normal'; // only one test unit
    else if (patch.role === 'normal') u.role = 'normal';
    await save(path, f);
    return u;
  });
}

/** After a flash (booted or not). Unknown units are added; the very first one becomes the test unit. */
export function recordInstall(path: string, serial: string, run: Installed & { adbSerial?: string }): Promise<Unit> {
  return locked(async () => {
    if (!validSerial(serial)) throw new Error('bad serial');
    const f = await load(path);
    let u = f.units.find((x) => x.serial === serial);
    if (!u) {
      u = { serial, name: `Unit ${f.units.length + 1}`, role: f.units.length === 0 ? 'test' : 'normal', history: [] };
      f.units.push(u);
    }
    const { adbSerial, ...installed } = run;
    if (adbSerial) u.adbSerial = adbSerial;
    u.history = [...u.history, installed].slice(-50);
    if (installed.verified && installed.bootSeconds !== null) u.installed = installed;
    await save(path, f);
    return u;
  });
}
