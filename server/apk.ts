// APKs for the setup step: the newest Kiosk Satellite arm64-v8a build (sha256 = GitHub's asset digest)
// and the pinned Shizuku build. The page can't download GitHub release assets itself (no CORS), so the
// companion server downloads each once into the same folders the skill uses (~/ThinkSmartView/ks/<ver>,
// ~/ThinkSmartView/shizuku/<ver>), checks the hash before keeping it, and serves it to the page.

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { SHIZUKU_APK } from '../src/core/device-profile.ts';
import type { ApkRelease } from '../src/host/host.ts';

export type ApkKey = 'kiosk-satellite' | 'shizuku';

const UA = { 'user-agent': 'thinksmart-flash', accept: 'application/vnd.github+json' };
const releaseCache = new Map<ApkKey, { at: number; value: ApkRelease | null }>();

export async function latestRelease(key: ApkKey): Promise<ApkRelease | null> {
  if (key === 'shizuku') return { ...SHIZUKU_APK };
  const hit = releaseCache.get(key);
  if (hit && Date.now() - hit.at < 3600_000) return hit.value;
  const r = await fetch('https://api.github.com/repos/jxlarrea/kiosk-satellite/releases/latest', { headers: UA });
  if (!r.ok) throw new Error(`GitHub ${r.status}`);
  const rel = (await r.json()) as { tag_name: string; assets: { name: string; size: number; digest?: string; browser_download_url: string }[] };
  const a = rel.assets.find((x) => x.name.endsWith('.arm64-v8a.apk'));
  const value = a
    ? { version: rel.tag_name, name: a.name, bytes: a.size, sha256: a.digest?.replace(/^sha256:/, '') ?? null, url: a.browser_download_url }
    : null;
  releaseCache.set(key, { at: Date.now(), value });
  return value;
}

export interface ApkState {
  release: ApkRelease;
  state: 'missing' | 'downloading' | 'ready' | 'failed';
  bytesDone: number;
  error?: string;
  path: string;
}

const jobs = new Map<string, ApkState>();

const fileFor = (root: string, key: ApkKey, rel: ApkRelease) =>
  join(root, key === 'kiosk-satellite' ? 'ks' : 'shizuku', rel.version.replace(/[^\w.-]/g, '-'), rel.name.replace(/[^\w.-]/g, '-'));

async function sha256File(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const c of createReadStream(path, { highWaterMark: 4 << 20 })) h.update(c as Buffer);
  return h.digest('hex');
}

/** Status, starting a download when the file isn't cached yet. Poll until 'ready'. */
export async function ensureApk(root: string, key: ApkKey): Promise<ApkState> {
  const rel = await latestRelease(key);
  if (!rel) throw new Error(`No ${key} release found.`);
  if (!rel.sha256) throw new Error(`${rel.name} has no published sha256; refusing to use it unverified.`);
  const path = fileFor(root, key, rel);
  const id = path;
  const job = jobs.get(id);
  if (job && job.state !== 'failed') return job;
  try {
    const st = await stat(path);
    if (st.size === rel.bytes && (await sha256File(path)) === rel.sha256) {
      const ready: ApkState = { release: rel, state: 'ready', bytesDone: rel.bytes, path };
      jobs.set(id, ready);
      return ready;
    }
  } catch { /* not cached */ }
  const s: ApkState = { release: rel, state: 'downloading', bytesDone: 0, path };
  jobs.set(id, s);
  void download(s).catch((e) => {
    s.state = 'failed';
    s.error = e instanceof Error ? e.message : String(e);
  });
  return s;
}

async function download(s: ApkState): Promise<void> {
  const { release: rel, path } = s;
  await mkdir(join(path, '..'), { recursive: true });
  const part = `${path}.part`;
  const r = await fetch(rel.url, { headers: { 'user-agent': 'thinksmart-flash' }, redirect: 'follow' });
  if (!r.ok || !r.body) throw new Error(`download ${rel.name}: HTTP ${r.status}`);
  const h = createHash('sha256');
  const counted = Readable.fromWeb(r.body as never).on('data', (c: Buffer) => {
    h.update(c);
    s.bytesDone += c.length;
  });
  await pipeline(counted, createWriteStream(part));
  const got = h.digest('hex');
  if (s.bytesDone !== rel.bytes || got !== rel.sha256) {
    await rm(part, { force: true });
    throw new Error(`${rel.name} doesn't match its published sha256 (got ${got.slice(0, 12)}…, ${s.bytesDone} bytes).`);
  }
  await rename(part, path);
  s.state = 'ready';
}
