// P7: the build job's guards against a fake build host (a remote.sh that answers like the real one) and a
// mocked GitHub. The job must stop before it changes anything on the build host in each unsafe case.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentJob, startBuild, tagFor, type Job } from '../server/update.ts';

const dir = mkdtempSync(join(tmpdir(), 'tsf-update-'));
const tools = join(dir, 'tools');
const flash = join(dir, 'flash');
const calls = join(dir, 'calls.log');
const SHA = 'a1b2c3d'.padEnd(40, '0');
const HEAD = 'ee06d49'.padEnd(40, '0');

/** A remote.sh whose answers come from env-like files in the temp dir; every call is logged. */
function fakeHost(o: { busy?: boolean; dirty?: boolean; ff?: boolean; diff?: string }) {
  writeFileSync(join(tools, 'local.env'), 'export TSV_HOST=builder@build-pc\nexport TSV_RROOT=/srv/tsv\n');
  writeFileSync(join(tools, 'remote.sh'), `#!/usr/bin/env bash
echo "$*" >> ${calls}
case "$*" in
  *pgrep*) ${o.busy ? 'echo "4242 soong_ui --make-mode"' : 'true'};;
  *"git rev-parse HEAD"*) echo "HEAD=${HEAD}"; ${o.dirty ? 'echo "DIRTY  M BoardConfig.mk"' : 'true'};;
  *"git fetch"*) echo ${o.ff === false ? 'NOTFF' : 'FF'};;
  *"git diff --name-only"*) printf '%s\\n' ${o.diff ?? 'device.mk'};;
  *) echo "unexpected: $*" >&2; exit 9;;
esac
`);
  chmodSync(join(tools, 'remote.sh'), 0o755);
  writeFileSync(calls, '');
}

async function runTo(): Promise<Job> {
  await startBuild({ repo: 'druby-luke/tsv-lineage', branch: 'tsv-dev', buildTools: tools, flashDir: flash }, SHA);
  for (let i = 0; i < 200 && currentJob()?.state === 'running'; i++) await new Promise((r) => setTimeout(r, 25));
  return currentJob()!;
}

beforeEach(() => {
  rmSync(tools, { recursive: true, force: true });
  rmSync(flash, { recursive: true, force: true });
  mkdirSync(tools, { recursive: true });
  mkdirSync(flash, { recursive: true });
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({
    sha: SHA, html_url: `https://github.com/x/commit/${SHA}`, commit: { message: 'b38: audio fix\n\nbody', committer: { date: '2026-11-30T00:00:00Z' } },
  }), { status: 200 }));
});
afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

const changedTree = () => readFileSync(calls, 'utf8').split('\n').some((l) => /checkout|resync|apply-patches|m -j8|make-flash-images/.test(l));

describe('update mode', () => {
  it('names sets like build-test.sh', () => {
    const c = { sha: SHA, short: 'a1b2c3d', subject: '', date: '', url: '' };
    expect(tagFor({ ...c, subject: 'b38: audio fix' })).toBe('build38');
    expect(tagFor({ ...c, subject: 'README: typo' })).toBe('gh-a1b2c3d');
  });

  it('refuses while another build runs', async () => {
    fakeHost({ busy: true });
    const j = await runTo();
    expect(j.state).toBe('failed');
    expect(j.error).toMatch(/Another build is running/);
    expect(changedTree()).toBe(false);
  });

  it('refuses a device tree with uncommitted changes', async () => {
    fakeHost({ dirty: true });
    const j = await runTo();
    expect(j.error).toMatch(/uncommitted changes \(M BoardConfig\.mk\)/);
    expect(changedTree()).toBe(false);
  });

  it('refuses when the build tree has commits GitHub does not (no checkout)', async () => {
    fakeHost({ ff: false });
    const j = await runTo();
    expect(j.error).toMatch(/has commits that a1b2c3d doesn't/);
    expect(j.stages.find((s) => s.id === 'fetch')!.status).toBe('failed');
    expect(changedTree()).toBe(false);
  });

  it('never starts a manifest resync on its own', async () => {
    fakeHost({ diff: 'manifests/locked.xml device.mk' });
    const j = await runTo();
    expect(j.error).toMatch(/manifest changed/);
    expect(j.stages.find((s) => s.id === 'sync')!.status).toBe('failed');
    expect(changedTree()).toBe(false);
  });
});
