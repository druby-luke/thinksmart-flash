// Update mode (PLAN.md §11): the newest build branch on GitHub → an update image set → (the normal wizard) flash.
//
// The fork keeps one branch per build (b40, b41, … b48; they fork off each other, so a newer one is not always
// a fast-forward of the older one). "auto" follows the highest bNN branch; any other value is a fixed branch.
//
// The build runs on the build host through the project's own tools/remote.sh (tsv-builder container), with
// the settings from its tools/local.env, and switches the tree exactly as tools/host-build.sh does: reset every
// patched project and the kernel, check out the branch, apply that branch's patch queues from scratch (so no
// patches of another branch stay in the tree). The build tree is shared with other work, so the job:
//   - refuses while another build runs, or when tracked files in the device tree are modified;
//   - refuses when a local branch of that name has commits GitHub doesn't (checkout -B would drop them);
//   - before resetting the patched projects and the kernel, saves whatever is changed or untracked there
//     (git diff + a tar of untracked files) to /work/tsf-saved/<time>-<tag>/: after a build those projects hold
//     the previous branch's patches (apply-patches.sh uses `git apply`), but they may also hold someone's work;
//   - never starts a manifest resync (about an hour, rewrites the source tree) on its own.

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Commit, Job, Stage, StageId, UpdateStatus } from '../src/core/update.ts';

export type { Commit, Job, Stage, StageId, UpdateStatus };

export interface UpdateConfig {
  /** GitHub repo of the device tree, e.g. druby-luke/tsv-lineage (public; no token needed). */
  repo: string;
  /** "auto" = the highest bNN branch; otherwise a branch name. */
  branch: string;
  /** The project's tools/ folder (remote.sh + local.env). null = building is off. */
  buildTools: string | null;
  flashDir: string;
  /** Image sets as GitHub releases (scripts/publish-release.sh); null = off. */
  releaseRepo?: string | null;
}

const UA = { 'user-agent': 'thinksmart-flash', accept: 'application/vnd.github+json' };

/** owner/name as GitHub allows it; these go into URLs and into a shell command on the build host. */
const REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.][A-Za-z0-9_.-]*$/;
/** A branch name safe for the remote shell: no leading '-' (it would read as an option), no '..'. */
const BRANCH = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]+$/;
export const validRepo = (r: string) => REPO.test(r);
export const validBranch = (b: string) => BRANCH.test(b);

/** Branch b48 → build48; else a subject "b38: …" → build38; anything else gh-<short>. The flash/ naming of build-test.sh. */
export function tagFor(c: Commit, branch?: string): string {
  const m = branch?.match(/^b(\d+)$/) ?? c.subject.match(/^b(\d+)\b/);
  return m ? `build${m[1]}` : `gh-${c.short}`;
}

/** The highest bNN branch name among `names`; null when there is none. */
export function newestBuildBranch(names: string[]): string | null {
  let best: { n: number; name: string } | null = null;
  for (const name of names) {
    const m = name.match(/^b(\d+)$/);
    if (m && (!best || Number(m[1]) > best.n)) best = { n: Number(m[1]), name };
  }
  return best?.name ?? null;
}

/** cfg.branch, or for "auto" the highest bNN branch on GitHub (tsv-dev when there is none). */
export async function resolveBranch(cfg: Pick<UpdateConfig, 'repo' | 'branch'>): Promise<string> {
  if (cfg.branch && cfg.branch !== 'auto') return cfg.branch;
  const names: string[] = [];
  for (let page = 1; page <= 5; page++) {
    const r = await fetch(`https://api.github.com/repos/${cfg.repo}/branches?per_page=100&page=${page}`, { headers: UA });
    if (!r.ok) throw new Error(`GitHub ${r.status}`);
    const list = (await r.json()) as { name: string }[];
    names.push(...list.map((b) => b.name));
    if (list.length < 100) break;
  }
  return newestBuildBranch(names) ?? 'tsv-dev';
}

function commitOf(x: { sha: string; html_url: string; commit: { message: string; committer: { date: string } } }): Commit {
  return { sha: x.sha, short: x.sha.slice(0, 7), subject: x.commit.message.split('\n')[0]!, date: x.commit.committer.date, url: x.html_url };
}

/** flash/flash-images-<tag>/DEVICE-COMMIT ("ee06d49 b37: …") for every set, newest folder first. */
async function localSets(flashDir: string): Promise<{ tag: string; short: string; mtime: number }[]> {
  const out: { tag: string; short: string; mtime: number }[] = [];
  for (const name of await readdir(flashDir).catch(() => [] as string[])) {
    if (!name.startsWith('flash-images-')) continue;
    const line = await readFile(join(flashDir, name, 'DEVICE-COMMIT'), 'utf8').catch(() => '');
    const short = line.trim().split(/\s+/)[0];
    if (short && /^[0-9a-f]{7,40}$/.test(short)) out.push({ tag: name.replace(/^flash-images-/, ''), short, mtime: (await stat(join(flashDir, name))).mtimeMs });
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

let statusCache: { at: number; value: UpdateStatus } | null = null;

export async function updateStatus(cfg: UpdateConfig, fresh = false): Promise<UpdateStatus> {
  if (!fresh && statusCache && Date.now() - statusCache.at < 60_000) return statusCache.value;
  const env = cfg.buildTools ? await readLocalEnv(cfg.buildTools) : null;
  const base: UpdateStatus = {
    repo: cfg.repo, branch: cfg.branch, head: null, localSet: null, newestLocal: null, commits: [],
    canBuild: !!(env?.TSV_HOST && env.TSV_RROOT), buildHost: env?.TSV_HOST?.replace(/^[^@]*@/, '') ?? null, error: null,
    release: null, releaseRepo: cfg.releaseRepo ?? null, releaseError: null,
  };
  if (cfg.releaseRepo) {
    try {
      const rel = await latestReleaseSet(cfg.releaseRepo);
      base.release = rel && {
        tag: rel.tag, name: rel.name, publishedAt: rel.publishedAt, url: rel.url, bytes: rel.bytes,
        local: existsSync(join(cfg.flashDir, `flash-images-${rel.tag}`, 'SHA256SUMS')),
      };
    } catch (e) {
      base.releaseError = e instanceof Error ? e.message : String(e);
    }
  }
  try {
    const branch = await resolveBranch(cfg);
    base.branch = branch;
    base.branchAuto = !cfg.branch || cfg.branch === 'auto';
    const r = await fetch(`https://api.github.com/repos/${cfg.repo}/commits/${branch}`, { headers: UA });
    if (!r.ok) throw new Error(`GitHub ${r.status}`);
    const head = commitOf(await r.json());
    const sets = await localSets(cfg.flashDir);
    const hit = sets.find((s) => head.sha.startsWith(s.short));
    const newest = sets[0] ?? null;
    let commits: Commit[] = [];
    if (newest && !hit) {
      const c = await fetch(`https://api.github.com/repos/${cfg.repo}/compare/${newest.short}...${head.sha}`, { headers: UA });
      if (c.ok) {
        const j = (await c.json()) as { commits: Parameters<typeof commitOf>[0][] };
        commits = j.commits.map(commitOf).reverse();
      }
    }
    const value = { ...base, head: { ...head, tag: tagFor(head, branch) }, localSet: hit ? hit.tag : null, newestLocal: newest && { tag: newest.tag, short: newest.short }, commits };
    statusCache = { at: Date.now(), value };
    return value;
  } catch (e) {
    return { ...base, error: e instanceof Error ? e.message : String(e) };
  }
}

// ---- build host access (the project's own remote.sh + local.env) ------------------------------------

type Env = Record<string, string>;

/** `export KEY=value` lines of tools/local.env (private, never sent anywhere but ssh). */
async function readLocalEnv(tools: string): Promise<Env | null> {
  const text = await readFile(join(tools, 'local.env'), 'utf8').catch(() => null);
  if (text === null) return null;
  const env: Env = {};
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (!m) continue;
    let v = m[2]!.trim().replace(/^["']|["']$/g, '');
    const def = v.match(/^\$\{[A-Z_]+:-(.*)\}$/); // ${VAR:-default}
    if (def) v = def[1]!;
    env[m[1]!] = v.replace(/^~(?=\/)/, process.env.HOME ?? '~').replace(/\$HOME/g, process.env.HOME ?? '');
  }
  return env;
}

// ---- the build job -------------------------------------------------------------------------------

const STAGES: [StageId, string][] = [
  ['check', 'Check the build host'], ['fetch', 'Fetch from GitHub'], ['sync', 'Sync level'], ['build', 'Build'],
  ['images', 'Image set'], ['download', 'Download to flash/'], ['verify', 'Check hashes'],
];

let job: Job | null = null;
let child: ChildProcess | null = null;
const listeners = new Set<(j: Job) => void>();

export const currentJob = () => job;
export function onJob(l: (j: Job) => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}
function emit() {
  if (job) for (const l of listeners) l(job);
}
function stage(id: StageId, patch: Partial<Stage>) {
  const s = job!.stages.find((x) => x.id === id)!;
  Object.assign(s, patch);
  if (patch.status === 'active') s.startedAt = Date.now();
  if (patch.status && patch.status !== 'active') s.endedAt = Date.now();
  emit();
}
function logLine(l: string) {
  job!.log.push(l);
  if (job!.log.length > 300) job!.log.splice(0, job!.log.length - 300);
  emit();
}

class JobError extends Error {}

/** Runs a command; resolves with stdout (stderr goes to the log). */
function run(cmd: string, args: string[], opts: { quiet?: boolean; untracked?: boolean } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    // The progress poll runs beside the build: it must not replace the build's handle (Stop kills `child`).
    if (!opts.untracked) child = p;
    let out = '';
    const take = (b: Buffer, isErr: boolean) => {
      const t = b.toString('utf8');
      if (!isErr) out += t;
      if (!opts.quiet || isErr) for (const l of t.split('\n')) if (l.trim()) logLine(l.replace(/\s+$/, ''));
    };
    p.stdout.on('data', (b: Buffer) => take(b, false));
    p.stderr.on('data', (b: Buffer) => take(b, true));
    p.on('error', reject);
    p.on('close', (code, signal) => {
      if (child === p) child = null;
      if (job?.state === 'cancelled') return reject(new JobError('Stopped by you.'));
      if (code === 0) resolve(out);
      else if (code === 255 && /connect to host|Connection (refused|timed out)|No route to host|Could not resolve/i.test(job?.log.slice(-5).join('\n') ?? '')) {
        reject(new JobError(`The build PC isn't reachable over SSH (${job?.log.at(-1)?.replace(/^ssh: /, '') ?? 'no connection'}). Is it switched on?`));
      } else reject(new JobError(`${args.at(-1)?.slice(0, 80) ?? cmd} failed (${signal ?? `exit ${code}`})`));
    });
  });
}

/** Set synchronously before the first await of a start, so a double click (or the UI and MCP at once) can't start two jobs. */
let starting = false;

export async function startBuild(cfg: UpdateConfig, sha: string, opts: { allowResync?: boolean } = {}): Promise<Job> {
  if (job?.state === 'running' || starting) throw new Error('A build or download is already running.');
  starting = true;
  try {
    return await startBuildClaimed(cfg, sha, opts);
  } finally {
    starting = false;
  }
}

async function startBuildClaimed(cfg: UpdateConfig, sha: string, opts: { allowResync?: boolean }): Promise<Job> {
  if (!cfg.buildTools) throw new Error('No build host is configured.');
  if (!validRepo(cfg.repo)) throw new Error(`Not a GitHub repo name: ${cfg.repo}`);
  const env = await readLocalEnv(cfg.buildTools);
  if (!env?.TSV_HOST || !env.TSV_RROOT) throw new Error(`No TSV_HOST / TSV_RROOT in ${join(cfg.buildTools, 'local.env')}.`);
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('Expected a full commit SHA.');
  const branch = await resolveBranch(cfg);
  if (!validBranch(branch)) throw new Error(`Odd branch name: ${branch}`);
  const r = await fetch(`https://api.github.com/repos/${cfg.repo}/commits/${sha}`, { headers: UA });
  if (!r.ok) throw new Error(`${sha.slice(0, 7)} is not on GitHub (${r.status}).`);
  const commit = commitOf(await r.json());
  const tag = tagFor(commit, branch);
  job = {
    id: `${Date.now()}`, sha, tag, subject: commit.subject, state: 'running', startedAt: Date.now(),
    stages: STAGES.map(([id, label]) => ({ id, label, status: 'pending', detail: '' })), log: [],
  };
  emit();
  void runJob(cfg, env, commit, branch, tag, !!opts.allowResync).catch(() => undefined);
  return job;
}

/** While the compile runs: stops this build's container on the build host (found by its log path). */
let stopRemote: (() => void) | null = null;

export function cancelBuild(): boolean {
  if (job?.state !== 'running') return false;
  job.state = 'cancelled';
  job.endedAt = Date.now();
  child?.kill('SIGTERM');
  // Killing the local ssh doesn't stop `podman run` on the build host (no tty): stop that container too.
  stopRemote?.();
  emit();
  return true;
}

async function runJob(cfg: UpdateConfig, env: Env, c: Commit, branch: string, tag: string, allowResync: boolean): Promise<void> {
  const remote = join(cfg.buildTools!, 'remote.sh');
  const inBox = (cmd: string, quiet = false) => run('bash', [remote, cmd], { quiet });
  const onHost = (cmd: string, quiet = false) => run('bash', [remote, '--host', cmd], { quiet });
  const DEV = 'device/lenovo/thinksmart';
  const setDir = join(cfg.flashDir, `flash-images-${tag}`);
  const rroot = env.TSV_RROOT!;
  // Shown on the page: the path only, not user@host.
  job!.logPath = `${rroot}/work/${tag}.log (on the build host)`;
  let current: StageId = 'check';
  const begin = (id: StageId, detail = '') => { current = id; stage(id, { status: 'active', detail }); };
  try {
    // 1. check
    begin('check', 'other builds, device tree state');
    if (existsSync(join(setDir, 'SHA256SUMS'))) {
      const dc = await readFile(join(setDir, 'DEVICE-COMMIT'), 'utf8').catch(() => '');
      if (dc.startsWith(c.short)) {
        stage('check', { status: 'done', detail: `flash-images-${tag} is already in flash/` });
        for (const id of ['fetch', 'sync', 'build', 'images', 'download'] as StageId[]) stage(id, { status: 'skipped', detail: 'already built' });
        current = 'verify';
        await verifySet(setDir, c.short);
        return finish();
      }
      throw new JobError(`flash/flash-images-${tag} exists but was built from ${dc.split(' ')[0] || 'another commit'}. Rename or remove it first.`);
    }
    const busy = (await onHost(`pgrep -af '[s]oong_ui|[n]inja -f|[r]epo sync' | head -3 || true`, true)).trim();
    if (busy) throw new JobError(`Another build is running on the build host:\n${busy}`);
    const st = await inBox(`cd ${DEV} && echo "HEAD=$(git rev-parse HEAD)" && git status --porcelain --untracked-files=no | sed 's/^/DIRTY /' && { test -e /work/flash-images-${tag}/DEVICE-COMMIT && echo "REMOTESET=$(cat /work/flash-images-${tag}/DEVICE-COMMIT)" || true; }`, true);
    const head = st.match(/^HEAD=([0-9a-f]{40})/m)?.[1];
    if (!head) throw new JobError('Could not read the device tree on the build host.');
    const dirty = [...st.matchAll(/^DIRTY (.*)$/gm)].map((m) => m[1]!.trim());
    if (dirty.length) throw new JobError(`The device tree on the build host has uncommitted changes (${dirty.slice(0, 3).join(', ')}${dirty.length > 3 ? ', …' : ''}). Commit or stash them first.`);
    const remoteSet = st.match(/^REMOTESET=(\S+)/m)?.[1];
    if (remoteSet && !c.sha.startsWith(remoteSet)) throw new JobError(`/work/flash-images-${tag} on the build host was built from ${remoteSet}. Rename it first.`);
    stage('check', { status: 'done', detail: `idle · device tree at ${head.slice(0, 7)}, clean${remoteSet ? ` · flash-images-${tag} already built there` : ''}` });

    if (remoteSet) {
      for (const id of ['fetch', 'sync', 'build', 'images'] as StageId[]) stage(id, { status: 'skipped', detail: 'already built on the build host' });
    } else {
      // 2. fetch (no remote is added: the tree's origin may be upstream)
      begin('fetch', `${cfg.repo} ${branch}`);
      const f = await inBox(`cd ${DEV} && git fetch -q https://github.com/${cfg.repo}.git ${branch} && git cat-file -e ${c.sha}^{commit} && if git rev-parse -q --verify refs/heads/${branch} >/dev/null; then git merge-base --is-ancestor refs/heads/${branch} ${c.sha} && echo LOCAL=FF || echo LOCAL=NOTFF; else echo LOCAL=NONE; fi`, true);
      if (/NOTFF/.test(f)) {
        throw new JobError(`The build tree has a local branch ${branch} with commits that ${c.short} doesn't. Push them to GitHub or rename that branch; the tool won't drop them.`);
      }
      stage('fetch', { status: 'done', detail: `${branch} at ${c.short} fetched` });

      // 3. switch the tree like tools/host-build.sh: reset patched projects + kernel, check out, patches from scratch
      begin('sync', 'manifest check, patch queues');
      const changed = head === c.sha ? '' : await inBox(`cd ${DEV} && git diff --name-only ${head} ${c.sha}`, true);
      const manifest = changed.split('\n').some((x) => x.startsWith('manifests/'));
      if (manifest && !allowResync) {
        throw new JobError('The manifest changed: this build needs a full resync (resync-upstream.sh, about an hour, rewrites the source tree). Start it with "Allow resync", or run it by hand.');
      }
      const resetPatched = `for p in $(find ${DEV}/patches -name '*.patch' -exec dirname {} \\; | sort -u | sed "s#^${DEV}/patches/##"); do [ -e "$p/.git" ] || continue; git -C "$p" reset -q --hard && git -C "$p" clean -fdq; done`;
      // Keep a copy of anything changed in the projects about to be reset (see the header).
      const saveDir = `/work/tsf-saved/${new Date().toISOString().replace(/[:.]/g, '-')}-${tag}`;
      const saved = await inBox(`for p in $(find ${DEV}/patches -name '*.patch' -exec dirname {} \\; | sort -u | sed "s#^${DEV}/patches/##") kernel/mainline/msm8953-mainline; do [ -e "$p/.git" ] || continue; [ -n "$(git -C "$p" status --porcelain)" ] || continue; mkdir -p "${saveDir}/$p" && git -C "$p" diff --binary HEAD > "${saveDir}/$p/changes.diff" && git -C "$p" ls-files --others --exclude-standard -z | tar -C "$p" --null -T - -cf "${saveDir}/$p/untracked.tar" && echo "SAVED $p"; done`, true);
      const savedN = saved.split('\n').filter((l) => l.startsWith('SAVED ')).length;
      if (savedN) logLine(`saved local changes of ${savedN} project(s) to ${saveDir} before resetting them`);
      await inBox(`set -e; ${resetPatched}; git -C kernel/mainline/msm8953-mainline reset -q --hard; git -C kernel/mainline/msm8953-mainline clean -fdq; git -C ${DEV} checkout -q -B ${branch} ${c.sha}; git -C ${DEV} log --oneline -1`);
      if (manifest) {
        logLine('resync-upstream.sh (long)…');
        await inBox('bash /work/tools/resync-upstream.sh');
        stage('sync', { status: 'done', detail: `${branch} checked out · full resync (manifest changed)` });
      } else {
        await inBox(`set -e; ${resetPatched}; bash ${DEV}/tools/apply-patches.sh /android > /work/${tag}-patches.log 2>&1 || { tail -5 /work/${tag}-patches.log; exit 1; }; echo patches applied`);
        stage('sync', { status: 'done', detail: `${branch} checked out · patch queues applied from scratch` });
      }

      // 4. build, with the ninja progress from the log on the build host
      begin('build', 'm bootimage recoveryimage systemimage vendorimage');
      const poll = setInterval(() => {
        void run('bash', [remote, '--host', `tail -c 400 ${rroot}/work/${tag}.log 2>/dev/null | tr '\\r' '\\n' | grep -v '^$' | tail -1`], { quiet: true, untracked: true })
          .then((t) => { const l = t.trim(); if (l && job?.state === 'running') stage('build', { detail: l.slice(0, 160) }); }, () => undefined);
      }, 15_000);
      // Stop → stop exactly this build's container: its command line contains its own log path.
      stopRemote = () => {
        void run('bash', [remote, '--host', `podman ps --no-trunc --format '{{.ID}} {{.Command}}' | grep -F '/work/${tag}.log' | cut -d' ' -f1 | xargs -r podman stop -t 10`], { quiet: true, untracked: true }).catch(() => undefined);
      };
      try {
        await inBox(`source build/envsetup.sh >/dev/null && lunch lineage_thinksmart cp2a userdebug >/dev/null && m -j8 bootimage recoveryimage systemimage vendorimage > /work/${tag}.log 2>&1; e=$?; tail -3 /work/${tag}.log; exit $e`);
      } finally {
        clearInterval(poll);
        stopRemote = null;
      }
      stage('build', { status: 'done', detail: 'build OK' });

      // 5. image set (update: boot, system, vendor)
      begin('images', `make-flash-images.sh ${tag} update`);
      await inBox(`bash /work/tools/make-flash-images.sh ${tag} update`);
      stage('images', { status: 'done', detail: `/work/flash-images-${tag}` });
    }

    // 6. download
    begin('download', `→ flash/flash-images-${tag}`);
    const ssh = `ssh -i ${env.TSV_KEY ?? `${process.env.HOME}/.ssh/id_ed25519`} -o BatchMode=yes`;
    await run('rsync', ['-a', '-e', ssh, `${env.TSV_HOST}:${rroot}/work/flash-images-${tag}/`, `${setDir}/`]);
    stage('download', { status: 'done', detail: `flash/flash-images-${tag}` });

    // 7. hashes
    current = 'verify';
    await verifySet(setDir, c.short);
    finish();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (job!.state !== 'cancelled') {
      job!.state = 'failed';
      job!.error = msg;
      job!.endedAt = Date.now();
    }
    stage(current, { status: 'failed', detail: msg.split('\n')[0]!.slice(0, 200) });
  }

  async function verifySet(dir: string, short: string) {
    stage('verify', { status: 'active', detail: 'SHA256SUMS, DEVICE-COMMIT' });
    const sums = await readFile(join(dir, 'SHA256SUMS'), 'utf8');
    for (const line of sums.split('\n')) {
      const m = line.match(/^([0-9a-f]{64})\s+\*?(\S+)$/);
      if (!m) continue;
      const h = createHash('sha256');
      for await (const b of createReadStream(join(dir, m[2]!), { highWaterMark: 4 << 20 })) h.update(b as Buffer);
      if (h.digest('hex') !== m[1]) throw new JobError(`${m[2]} doesn't match SHA256SUMS.`);
    }
    const dc = await readFile(join(dir, 'DEVICE-COMMIT'), 'utf8');
    if (!dc.startsWith(short)) throw new JobError(`DEVICE-COMMIT says ${dc.split(' ')[0]}, expected ${short}.`);
    if (existsSync(join(dir, 'userdata-wipe.img'))) throw new JobError('This is a clean set; update mode expects an update set.');
    stage('verify', { status: 'done', detail: 'all files match SHA256SUMS' });
  }

  function finish() {
    job!.state = 'done';
    job!.endedAt = Date.now();
    statusCache = null;
    emit();
  }
}

// ---- the release source (PLAN.md §5, §12): image sets as GitHub releases, for PCs without a build host --------
//
// One release per set: tag = the set name (build37, build15-clean), assets = the files of flash/flash-images-<tag>/
// as they are (boot.img, system.img, vendor.img, [wipe images, EXPANDED.tsv], SHA256SUMS, DEVICE-COMMIT).
// scripts/publish-release.sh makes them. Downloads are checked against SHA256SUMS before the set appears in flash/.

export interface ReleaseSet { tag: string; name: string; publishedAt: string; url: string; bytes: number; assets: { name: string; size: number; url: string }[] }

let ghToken: string | null | undefined;
/** GITHUB_TOKEN, else the local `gh` login (only for private release repos; sent to api.github.com only). */
async function token(): Promise<string | null> {
  if (ghToken !== undefined) return ghToken;
  ghToken = process.env.GITHUB_TOKEN ?? null;
  if (!ghToken) {
    ghToken = await new Promise<string | null>((res) => {
      const p = spawn('gh', ['auth', 'token'], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      p.stdout.on('data', (b: Buffer) => (out += b.toString()));
      p.on('error', () => res(null));
      p.on('close', (code) => res(code === 0 && out.trim() ? out.trim() : null));
    });
  }
  return ghToken;
}

async function gh(path: string): Promise<Response> {
  const t = await token();
  return fetch(`https://api.github.com${path}`, { headers: { ...UA, ...(t ? { authorization: `Bearer ${t}` } : {}) } });
}

/** The newest release that looks like an image set (has SHA256SUMS and boot.img). */
export async function latestReleaseSet(repo: string): Promise<ReleaseSet | null> {
  const r = await gh(`/repos/${repo}/releases?per_page=10`);
  if (!r.ok) throw new Error(r.status === 404 ? `${repo}: no access or no releases` : `GitHub ${r.status}`);
  const list = (await r.json()) as { tag_name: string; name: string | null; published_at: string; html_url: string; draft: boolean; assets: { name: string; size: number; url: string }[] }[];
  for (const rel of list) {
    if (rel.draft || !/^[A-Za-z0-9._-]+$/.test(rel.tag_name)) continue;
    const names = rel.assets.map((a) => a.name);
    if (!names.includes('SHA256SUMS') || !names.includes('boot.img')) continue;
    return {
      tag: rel.tag_name, name: rel.name ?? rel.tag_name, publishedAt: rel.published_at, url: rel.html_url,
      bytes: rel.assets.reduce((n, a) => n + a.size, 0), assets: rel.assets.map((a) => ({ name: a.name, size: a.size, url: a.url })),
    };
  }
  return null;
}

export async function startDownload(cfg: UpdateConfig & { releaseRepo: string }): Promise<Job> {
  if (job?.state === 'running' || starting) throw new Error('A build or download is already running.');
  starting = true;
  try {
    return await startDownloadClaimed(cfg);
  } finally {
    starting = false;
  }
}

async function startDownloadClaimed(cfg: UpdateConfig & { releaseRepo: string }): Promise<Job> {
  if (!validRepo(cfg.releaseRepo)) throw new Error(`Not a GitHub repo name: ${cfg.releaseRepo}`);
  const rel = await latestReleaseSet(cfg.releaseRepo);
  if (!rel) throw new Error(`No image set release in ${cfg.releaseRepo}.`);
  const setDir = join(cfg.flashDir, `flash-images-${rel.tag}`);
  if (existsSync(join(setDir, 'SHA256SUMS'))) throw new Error(`flash/flash-images-${rel.tag} already exists.`);
  job = {
    id: `${Date.now()}`, sha: '', tag: rel.tag, subject: rel.name, state: 'running', startedAt: Date.now(),
    stages: ([['download', `Download from ${cfg.releaseRepo}`], ['verify', 'Check hashes']] as [StageId, string][]).map(([id, label]) => ({ id, label, status: 'pending', detail: '' })),
    log: [],
  };
  emit();
  void runDownload(rel, setDir).catch(() => undefined);
  return job;
}

async function runDownload(rel: ReleaseSet, setDir: string): Promise<void> {
  const { mkdir, rename, rm } = await import('node:fs/promises');
  const { createWriteStream } = await import('node:fs');
  const part = `${setDir}.part`;
  let current: StageId = 'download';
  try {
    stage('download', { status: 'active', detail: `${rel.assets.length} files · ${(rel.bytes / 1e9).toFixed(2)} GB` });
    await rm(part, { recursive: true, force: true });
    await mkdir(part, { recursive: true });
    const t = await token();
    let done = 0;
    let lastEmit = 0;
    for (const a of rel.assets) {
      if (!/^[A-Za-z0-9._-]+$/.test(a.name)) throw new JobError(`Odd file name in the release: ${a.name}`);
      // The asset API URL with octet-stream redirects to the storage CDN (works for private repos with a token).
      const r = await fetch(a.url, { headers: { 'user-agent': UA['user-agent'], accept: 'application/octet-stream', ...(t ? { authorization: `Bearer ${t}` } : {}) } });
      if (!r.ok || !r.body) throw new JobError(`${a.name}: HTTP ${r.status}`);
      const out = createWriteStream(join(part, a.name));
      for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
        if (job?.state === 'cancelled') { out.destroy(); throw new JobError('Stopped by you.'); }
        if (!out.write(chunk)) await new Promise((res) => out.once('drain', res));
        done += chunk.length;
        if (Date.now() - lastEmit > 1000) { lastEmit = Date.now(); stage('download', { detail: `${a.name} · ${(done / 1e9).toFixed(2)} of ${(rel.bytes / 1e9).toFixed(2)} GB` }); }
      }
      await new Promise<void>((res, rej) => out.end((e?: Error | null) => (e ? rej(e) : res())));
      logLine(`${a.name} ${a.size} bytes`);
    }
    stage('download', { status: 'done', detail: `${rel.assets.length} files · ${(rel.bytes / 1e9).toFixed(2)} GB` });
    current = 'verify';
    stage('verify', { status: 'active', detail: 'SHA256SUMS' });
    const sums = await readFile(join(part, 'SHA256SUMS'), 'utf8');
    let n = 0;
    for (const line of sums.split('\n')) {
      const m = line.match(/^([0-9a-f]{64})\s+\*?(\S+)$/);
      if (!m) continue;
      const h = createHash('sha256');
      for await (const b of createReadStream(join(part, m[2]!), { highWaterMark: 4 << 20 })) h.update(b as Buffer);
      if (h.digest('hex') !== m[1]) throw new JobError(`${m[2]} doesn't match SHA256SUMS (download damaged?).`);
      n++;
    }
    if (!n) throw new JobError('SHA256SUMS lists no files.');
    await rename(part, setDir);
    stage('verify', { status: 'done', detail: `${n} files match SHA256SUMS` });
    job!.state = 'done';
    job!.endedAt = Date.now();
    statusCache = null;
    emit();
  } catch (e) {
    await rm(part, { recursive: true, force: true }).catch(() => undefined);
    const msg = e instanceof Error ? e.message : String(e);
    if (job!.state !== 'cancelled') { job!.state = 'failed'; job!.error = msg; job!.endedAt = Date.now(); }
    stage(current, { status: 'failed', detail: msg.slice(0, 200) });
  }
}
