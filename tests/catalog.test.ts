// The image-set catalog against a temp flash/ + tests/reports/ laid out like the research project.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { listSets } from '../server/catalog.ts';

const root = mkdtempSync(join(tmpdir(), 'tsf-catalog-'));
const flash = join(root, 'flash');
const reports = join(root, 'tests', 'reports');
afterAll(() => rmSync(root, { recursive: true, force: true }));

function set(tag: string, verifyOk = true) {
  const d = join(flash, `flash-images-${tag}`);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'boot.img'), 'x');
  writeFileSync(join(d, 'SHA256SUMS'), `${'a'.repeat(64)}  boot.img\n`);
  if (verifyOk) writeFileSync(join(d, 'flash-summary.txt'), 'UPDATE set\nVERIFY OK\n');
}
function verdict(run: string, result: string, rows: string[] = []) {
  mkdirSync(join(reports, run), { recursive: true });
  writeFileSync(join(reports, run, 'verdict.md'), `# Verdict: **${result}**\n\n| metric | now | previous | warn/fail | verdict | note |\n|---|---|---|---|---|---|\n${rows.join('\n')}\n`);
}

describe('catalog', () => {
  set('build45'); set('build46'); set('build46-clean'); set('build46hwcpair'); set('mainref1');
  verdict('2026-12-01_0934-build45', 'WARN', ['| avc_unique | 2 | 0 | 0/20 | WARN | above 0 |']);
  verdict('2026-12-01_0900-build46', 'PASS');
  verdict('2026-12-01_1013-build46', 'FAIL', ['| app_crashes | 62 | 0 | 0/3 | FAIL | limit 3 |', '| boot_s | 32 | 30 | 70/120 | PASS |  |']);

  it('a FAIL verdict (newest run) overrules VERIFY OK; WARN keeps it tested', async () => {
    const sets = await listSets(flash);
    const b46 = sets.find((s) => s.tag === 'flash-images-build46')!;
    expect(b46.verdict).toEqual({ result: 'FAIL', run: '2026-12-01_1013-build46', problems: ['app_crashes 62 (limit 3)'] });
    expect(b46.verifiedOnTestUnit).toBe(false);
    const b45 = sets.find((s) => s.tag === 'flash-images-build45')!;
    expect(b45.verdict?.result).toBe('WARN');
    expect(b45.verifiedOnTestUnit).toBe(true);
  });

  it('marks variants as experiments and sorts the plain set first at the same build', async () => {
    const sets = await listSets(flash);
    const exp = Object.fromEntries(sets.map((s) => [s.tag.replace('flash-images-', ''), !!s.experiment]));
    expect(exp).toEqual({ 'build46-clean': false, build46: false, build46hwcpair: true, build45: false, mainref1: true });
    expect(sets.filter((s) => s.build === 46).at(-1)!.tag).toBe('flash-images-build46hwcpair');
    expect(sets.at(-1)!.tag).toBe('flash-images-mainref1'); // no build number: last
  });
});
