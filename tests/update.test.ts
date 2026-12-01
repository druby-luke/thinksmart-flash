// P7: the build job's guards against a fake build host (a remote.sh that answers like the real one) and a
// mocked GitHub. The job must stop before it changes anything on the build host in each unsafe case.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { currentJob, newestBuildBranch, startBuild, startDownload, tagFor, validBranch, validRepo, type Job } from '../server/update.ts';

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
  *tsf-saved*) echo "SAVED frameworks/base";;
  *"checkout -q -B"*) echo "a1b2c3d b38: audio fix";;
  *apply-patches*) echo "patches applied";;
  *"m -j8"*) echo "build stopped (test)"; exit 7;;
  *) echo "unexpected: $*" >&2; exit 9;;
esac
`);
  chmodSync(join(tools, 'remote.sh'), 0o755);
  writeFileSync(calls, '');
}

async function runTo(branch = 'b38'): Promise<Job> {
  await startBuild({ repo: 'druby-luke/tsv-lineage', branch, buildTools: tools, flashDir: flash }, SHA);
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
    // A build branch names the set, whatever the newest commit's subject is (b48's head is a revert).
    expect(tagFor({ ...c, subject: 'Revert "b42: …"' }, 'b48')).toBe('build48');
    expect(tagFor({ ...c, subject: 'b38: audio fix' }, 'tsv-dev')).toBe('build38');
  });

  it('"auto" follows the highest bNN branch', () => {
    expect(newestBuildBranch(['tsv-dev', 'b9', 'b48', 'b40', 'b48-test', 'main'])).toBe('b48');
    expect(newestBuildBranch(['tsv-dev', 'main'])).toBeNull();
  });

  it('switches the tree like host-build.sh: reset patched projects and kernel, check out the branch, patches from scratch', async () => {
    fakeHost({});
    const j = await runTo('b38');
    expect(j.error).toMatch(/m -j8|failed/); // the fake build stops at the compile
    const log = readFileSync(calls, 'utf8');
    const sw = log.split('\n').find((l) => l.includes('checkout -q -B'))!;
    expect(sw).toMatch(/reset -q --hard/);
    expect(sw).toMatch(/kernel\/mainline\/msm8953-mainline reset -q --hard/);
    expect(sw).toMatch(/checkout -q -B b38 a1b2c3d/);
    expect(log.indexOf('checkout -q -B')).toBeLessThan(log.indexOf('apply-patches'));
    // Local changes in the projects about to be reset are saved first, and the job says where.
    expect(log.indexOf('tsf-saved')).toBeLessThan(log.indexOf('checkout -q -B'));
    expect(j.log.join('\n')).toMatch(/saved local changes of 1 project\(s\) to \/work\/tsf-saved\//);
    expect(j.stages.find((s) => s.id === 'sync')!.status).toBe('done');
  });

  it('the busy check does not match its own shell (sshd runs it through bash -c)', () => {
    const remote = readFileSync(join(__dirname, '..', 'server', 'update.ts'), 'utf8').match(/pgrep -af '([^']+)'/)![1]!;
    // Run the same pattern the way sshd would: inside `bash -c "<command line containing the pattern>"`.
    const out = execFileSync('bash', ['-c', `pgrep -af '${remote}' || true`], { encoding: 'utf8' });
    expect(out.trim()).toBe('');
  });

  it('only one job at a time, also when two starts race (double click, UI + MCP)', async () => {
    fakeHost({ busy: true });
    const cfg = { repo: 'druby-luke/tsv-lineage', branch: 'b38', buildTools: tools, flashDir: flash };
    const [a, b] = await Promise.allSettled([startBuild(cfg, SHA), startBuild(cfg, SHA)]);
    expect([a.status, b.status].sort()).toEqual(['fulfilled', 'rejected']);
    expect(((a.status === 'rejected' ? a : b) as PromiseRejectedResult).reason.message).toMatch(/already running/);
    for (let i = 0; i < 200 && currentJob()?.state === 'running'; i++) await new Promise((r) => setTimeout(r, 25));
  });

  it('refuses repo and branch names that could reach the remote shell as something else', async () => {
    expect(validRepo('druby-luke/tsv-lineage')).toBe(true);
    expect(validRepo('x/y; rm -rf /')).toBe(false);
    expect(validRepo('../x')).toBe(false);
    expect(validBranch('b48')).toBe(true);
    expect(validBranch('-upload-pack=evil')).toBe(false);
    expect(validBranch('a..b')).toBe(false);
    fakeHost({});
    await expect(startBuild({ repo: 'x/y;id', branch: 'b38', buildTools: tools, flashDir: flash }, SHA)).rejects.toThrow(/Not a GitHub repo/);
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

  it('refuses when a local branch of that name has commits GitHub does not (no checkout)', async () => {
    fakeHost({ ff: false });
    const j = await runTo();
    expect(j.error).toMatch(/local branch b38 with commits that a1b2c3d doesn't/);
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

describe('release source (image sets as GitHub releases)', () => {
  const boot = new Uint8Array(4096).map((_, i) => i & 0xff);
  const system = new Uint8Array(8192).map((_, i) => (i * 7) & 0xff);
  const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
  const files = (sums: string) => ({ 'boot.img': boot, 'system.img': system, 'SHA256SUMS': new TextEncoder().encode(sums), 'DEVICE-COMMIT': new TextEncoder().encode('a1b2c3d b38: audio fix\n') });

  function fakeGitHub(f: Record<string, Uint8Array>, withSums = true) {
    const assets = Object.entries(f).filter(([n]) => withSums || n !== 'SHA256SUMS').map(([name, b]) => ({ name, size: b.length, url: `https://api.github.com/assets/${name}` }));
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.includes('/releases?')) return new Response(JSON.stringify([{ tag_name: 'build38', name: 'build38: audio fix', published_at: '2026-11-30T08:00:00Z', html_url: 'https://github.com/x/releases/tag/build38', draft: false, assets }]));
      const name = url.split('/assets/')[1];
      return name && f[name] ? new Response(f[name] as Uint8Array<ArrayBuffer>) : new Response('nope', { status: 404 });
    });
  }
  const cfg = () => ({ repo: 'druby-luke/tsv-lineage', branch: 'tsv-dev', buildTools: null, flashDir: flash, releaseRepo: 'druby-luke/thinksmart-view-lineageos24' });
  const finish = async () => { for (let i = 0; i < 200 && currentJob()?.state === 'running'; i++) await new Promise((r) => setTimeout(r, 25)); return currentJob()!; };

  it('downloads, checks SHA256SUMS, and only then puts the set in flash/', async () => {
    process.env.GITHUB_TOKEN = 'test-token';
    fakeGitHub(files(`${sha(boot)}  boot.img\n${sha(system)}  system.img\n`));
    await startDownload(cfg());
    const j = await finish();
    expect(j.state).toBe('done');
    expect(readFileSync(join(flash, 'flash-images-build38', 'system.img'))).toEqual(Buffer.from(system));
    expect(existsSync(join(flash, 'flash-images-build38.part'))).toBe(false);
  });

  it('a damaged download is refused and leaves nothing behind', async () => {
    fakeGitHub(files(`${sha(boot)}  boot.img\n${'0'.repeat(64)}  system.img\n`));
    await startDownload(cfg());
    const j = await finish();
    expect(j.state).toBe('failed');
    expect(j.error).toMatch(/system\.img doesn't match SHA256SUMS/);
    expect(existsSync(join(flash, 'flash-images-build38'))).toBe(false);
    expect(existsSync(join(flash, 'flash-images-build38.part'))).toBe(false);
  });

  it('a release without SHA256SUMS is not an image set', async () => {
    fakeGitHub(files(''), false);
    await expect(startDownload(cfg())).rejects.toThrow(/No image set release/);
  });
});
