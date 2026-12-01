// Reads the image sets in flash/ and the backups in backups/, exactly as the shell tools leave them.

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describeLoader } from '../src/core/loader-file.ts';
import type { ImageFile, ImageSet, LoaderInfo, Verdict } from '../src/core/types.ts';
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

/**
 * The research project's test pipeline (build-test.sh) writes tests/reports/<YYYY-MM-DD_HHMM>-<tag>/verdict.md
 * next to flash/. The newest run per tag counts: a FAIL there means the build was rejected even when the flash
 * itself read back fine (b46: VERIFY OK, then 62 app crashes).
 */
export async function readVerdicts(reportsDir: string): Promise<Map<string, Verdict>> {
  const out = new Map<string, Verdict>();
  const names = (await readdir(reportsDir).catch(() => [] as string[])).sort();
  for (const run of names) {
    const m = run.match(/^\d{4}-\d{2}-\d{2}_\d{4}-(.+)$/);
    if (!m) continue;
    const md = await text(join(reportsDir, run, 'verdict.md'));
    const v = md?.match(/^# Verdict: \*\*(PASS|WARN|FAIL)\*\*/m);
    if (!md || !v) continue;
    const result = v[1] as Verdict['result'];
    const want = result === 'PASS' ? null : result;
    const problems: string[] = [];
    for (const line of md.split('\n')) {
      // | metric | now | previous | warn/fail | verdict | note |
      const c = line.split('|').map((x) => x.trim());
      if (c.length >= 7 && want && c[5] === want) problems.push(`${c[1]} ${c[2]}${c[6] ? ` (${c[6]})` : ''}`);
    }
    out.set(m[1]!, { result, run, problems }); // sorted by name = by time, so the newest run wins
  }
  return out;
}

const PLAIN = /^flash-images-build\d+(-clean)?$/;

/** flash/flash-images-<tag>/ with SHA256SUMS (+ EXPANDED.tsv, DEVICE-COMMIT, flash-summary.txt). Symlinked aliases are skipped. */
export async function listSets(flashDir: string, reportsDir = join(dirname(flashDir), 'tests', 'reports')): Promise<ImageSet[]> {
  let names: string[];
  try {
    names = await readdir(flashDir);
  } catch {
    return [];
  }
  const verdicts = await readVerdicts(reportsDir);
  const sets: ImageSet[] = [];
  for (const name of names.filter((n) => n.startsWith('flash-images-'))) {
    const dir = join(flashDir, name);
    const st = await lstat(dir);
    if (!st.isDirectory()) continue;
    const sums = await text(join(dir, 'SHA256SUMS'));
    if (!sums) continue;
    // When the images were made: SHA256SUMS keeps the build host's time (rsync -a); the folder's own time
    // changes whenever a report is written into it.
    const made = (await stat(join(dir, 'SHA256SUMS'))).mtime;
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
    const build = name.match(/build(\d+)/);
    const verdict = verdicts.get(name.replace(/^flash-images-/, '')) ?? null;
    sets.push({
      tag: name,
      build: build ? Number(build[1]) : null,
      kind: files.some((f) => f.name === 'userdata-wipe.img') ? 'clean' : 'update',
      commit: cm ? { sha: cm[1]!, subject: cm[2]! } : null,
      files,
      // The shell pipeline (build-test.sh / flash-clean.sh) always runs on the test unit. Runs of this tool
      // count through the units registry instead (src/core/units.ts, testedOnTestUnit).
      // A FAIL verdict from the test pipeline overrules a clean readback.
      verifiedOnTestUnit: !!summary && /^VERIFY OK$/m.test(summary) && verdict?.result !== 'FAIL',
      verdict,
      experiment: !PLAIN.test(name),
      modified: made.toISOString(),
    });
  }
  // Newest build first; at the same build number the plain set before its variants.
  return sets.sort((a, b) => (b.build ?? -1) - (a.build ?? -1) || Number(a.experiment) - Number(b.experiment) || b.modified.localeCompare(a.modified));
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
export async function findBackup(backupsDir: string, serial: string, opts: { simulated?: boolean } = {}): Promise<BackupSummary | null> {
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
        if (b.serial !== serial) continue;
        // Still there, at the size that was hashed? A deleted or truncated file makes the backup not count.
        let intact = b.complete;
        for (const f of opts.simulated ? [] : b.files) {
          if (!intact) break;
          intact = (await stat(join(dir, f.name)).then((x) => x.size, () => -1)) === f.bytes;
        }
        found.push({ ...b, dir, complete: intact });
      } catch { /* ignore broken metadata */ }
      continue;
    }
    // edl printgpt (gpt.txt) records the Sahara serial; older logs may too.
    const log = ((await text(join(dir, 'gpt.txt'))) ?? '') + ((await text(join(dir, 'rf.log'))) ?? '');
    const m = log.match(/Serial:\s+(0x[0-9a-f]+)/i);
    if (!m || m[1]!.toLowerCase() !== serial.toLowerCase()) continue;
    const verified = /RESULT: OK/.test((await text(join(dir, 'verify.log'))) ?? '');
    // The skill's layout counts only when its own verification passed (backup_verify.py → verify.log).
    const complete = verified && (await exists(join(dir, 'full-emmc.bin'))) && (await exists(join(dir, 'rl'))) && (await exists(join(dir, 'SHA256SUMS.full')));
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
