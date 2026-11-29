// Reads the image sets in flash/ and the backups in backups/, exactly as the shell tools leave them.

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { describeLoader } from '../src/core/loader-file.ts';
import type { ImageFile, ImageSet, LoaderInfo } from '../src/core/types.ts';
import type { BackupSummary } from '../src/host/host.ts';

async function exists(p: string) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function text(p: string): Promise<string | null> {
  try {
    return await readFile(p, 'utf8');
  } catch {
    return null;
  }
}

/** flash/flash-images-<tag>/ with SHA256SUMS (+ EXPANDED.tsv, DEVICE-COMMIT, flash-summary.txt). Symlinked aliases are skipped. */
export async function listSets(flashDir: string): Promise<ImageSet[]> {
  let names: string[];
  try {
    names = await readdir(flashDir);
  } catch {
    return [];
  }
  const sets: ImageSet[] = [];
  for (const name of names.filter((n) => n.startsWith('flash-images-'))) {
    const dir = join(flashDir, name);
    const st = await lstat(dir);
    if (!st.isDirectory()) continue;
    const sums = await text(join(dir, 'SHA256SUMS'));
    if (!sums) continue;
    const expanded = new Map<string, { bytes: number; sha256: string }>();
    for (const line of (await text(join(dir, 'EXPANDED.tsv')))?.split('\n') ?? []) {
      const [file, bytes, sha] = line.trim().split('\t');
      if (file && bytes && sha) expanded.set(file, { bytes: Number(bytes), sha256: sha });
    }
    const files: ImageFile[] = [];
    for (const line of sums.split('\n')) {
      const m = line.match(/^([0-9a-f]{64})\s+\*?(\S+)$/);
      if (!m) continue;
      const f = join(dir, m[2]!);
      if (!(await exists(f))) continue;
      files.push({ name: m[2]!, sha256: m[1]!, bytes: (await stat(f)).size, expanded: expanded.get(m[2]!) });
    }
    const commitLine = (await text(join(dir, 'DEVICE-COMMIT')))?.trim() ?? '';
    const cm = commitLine.match(/^([0-9a-f]{7,40})\s+(.*)$/);
    const summary = await text(join(dir, 'flash-summary.txt'));
    // Reports of this tool: flash-summary-<time>.json with every partition verified and a boot.
    let toolVerified = false;
    for (const f of (await readdir(dir).catch(() => [] as string[])).filter((n) => /^flash-summary-.*\.json$/.test(n))) {
      const r = JSON.parse((await text(join(dir, f))) ?? 'null') as { simulated?: boolean; verify?: { ok: boolean }[] | null; bootSeconds?: number | null } | null;
      if (r && !r.simulated && r.verify?.length && r.verify.every((v) => v.ok) && r.bootSeconds) { toolVerified = true; break; }
    }
    const build = name.match(/build(\d+)/);
    sets.push({
      tag: name,
      build: build ? Number(build[1]) : null,
      kind: files.some((f) => f.name === 'userdata-wipe.img') ? 'clean' : 'update',
      commit: cm ? { sha: cm[1]!, subject: cm[2]! } : null,
      files,
      verifiedOnTestUnit: (!!summary && /^VERIFY OK$/m.test(summary)) || toolVerified,
      modified: st.mtime.toISOString(),
    });
  }
  return sets.sort((a, b) => (b.build ?? -1) - (a.build ?? -1) || b.modified.localeCompare(a.modified));
}

export function setDir(flashDir: string, tag: string): string | null {
  return /^flash-images-[A-Za-z0-9._-]+$/.test(tag) ? join(flashDir, tag) : null;
}

/** Reads the loader at the configured path (option A) and runs the structural parse. */
export async function readLoader(path: string): Promise<LoaderInfo | null> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch {
    return null;
  }
  return describeLoader(new Uint8Array(bytes), path.split('/').pop() ?? path, 'configured-path');
}

/**
 * Backups for one Sahara serial. Two kinds:
 *  - ours: backup.json written by this tool (serial, files, complete)
 *  - legacy: the skill's layout (full-emmc.bin + rl/ + SHA256SUMS.full, serial from gpt.txt), complete when all three exist
 */
export async function findBackup(backupsDir: string, serial: string): Promise<BackupSummary | null> {
  let names: string[];
  try {
    names = await readdir(backupsDir);
  } catch {
    return null;
  }
  const found: BackupSummary[] = [];
  for (const name of names.sort().reverse()) {
    const dir = join(backupsDir, name);
    const meta = await text(join(dir, 'backup.json'));
    if (meta) {
      try {
        const b = JSON.parse(meta) as BackupSummary;
        if (b.serial === serial) found.push({ ...b, dir });
      } catch { /* ignore broken metadata */ }
      continue;
    }
    // edl printgpt (gpt.txt) records the Sahara serial; older logs may too.
    const log = ((await text(join(dir, 'gpt.txt'))) ?? '') + ((await text(join(dir, 'rf.log'))) ?? '');
    const m = log.match(/Serial:\s+(0x[0-9a-f]+)/i);
    if (!m || m[1]!.toLowerCase() !== serial.toLowerCase()) continue;
    const complete = (await exists(join(dir, 'full-emmc.bin'))) && (await exists(join(dir, 'rl'))) && (await exists(join(dir, 'SHA256SUMS.full')));
    const verified = /RESULT: OK/.test((await text(join(dir, 'verify.log'))) ?? '');
    found.push({
      dir, serial, created: (await stat(dir)).mtime.toISOString(), complete,
      files: [{ name: `full-emmc.bin${verified ? ' (verify.log OK)' : ''}`, bytes: (await stat(join(dir, 'full-emmc.bin')).catch(() => ({ size: 0 }))).size, sha256: '' }],
    });
  }
  return found.find((b) => b.complete) ?? null;
}

export function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(path).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}
