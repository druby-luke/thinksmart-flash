// Companion server (PLAN.md §9): serves the app on 127.0.0.1 and does what a page can't —
// read flash/ and backups/, read the loader from disk, fetch GitHub releases, write reports.
// It never talks to the device; all USB traffic stays in the browser.

import { createHash, type Hash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';
import type { BackupSummary } from '../src/host/host.ts';
import { ensureApk, latestRelease, type ApkKey } from './apk.ts';
import { findBackup, listSets, readLoader, setDir } from './catalog.ts';

const ROOT = resolve(import.meta.dirname, '..');
const DEV = process.argv.includes('--dev');

interface Config {
  port: number;
  flashDir: string;
  backupsDir: string;
  simBackupsDir: string;
  loaderPath: string;
  /** Where downloaded APKs are kept (ks/<ver>, shizuku/<ver>), shared with the skill. */
  apkDir: string;
  /** Optional: a Markdown log that gets one line per real (not simulated) run. */
  sessionLog?: string | null;
}

const expand = (p: string) => resolve(ROOT, p.replace(/^~(?=\/|$)/, homedir()));

async function loadConfig(): Promise<Config> {
  const base = JSON.parse(await readFile(join(ROOT, 'flashtool.config.json'), 'utf8')) as Config;
  const local = await readFile(join(ROOT, 'flashtool.config.local.json'), 'utf8').then((t) => JSON.parse(t) as Partial<Config>, () => ({}));
  const c = { ...base, ...local };
  return { ...c, flashDir: expand(c.flashDir), backupsDir: expand(c.backupsDir), simBackupsDir: expand(c.simBackupsDir), loaderPath: expand(c.loaderPath), apkDir: expand(c.apkDir ?? '~/ThinkSmartView'), sessionLog: c.sessionLog ? expand(c.sessionLog) : null };
}

const config = await loadConfig();

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function body<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as T;
}

const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 120);

async function rawBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

async function hashFile(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const c of createReadStream(path, { highWaterMark: 4 << 20 })) h.update(c as Buffer);
  return h.digest('hex');
}

/** Backup files being uploaded: bytes so far + running hash, keyed by "<dir>/<name>". */
const uploads = new Map<string, { bytes: number; hash: Hash }>();

async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const sim = url.searchParams.get('sim') === '1';
  const backupsDir = sim ? config.simBackupsDir : config.backupsDir;
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); // ['api', ...]

  if (req.method === 'GET' && url.pathname === '/api/config') {
    send(res, 200, { flashDir: config.flashDir, backupsDir: config.backupsDir, loaderPath: config.loaderPath, dev: DEV });
    return true;
  }
  // One image file of a set, streamed (Range supported). Only names listed in the set's SHA256SUMS.
  if (req.method === 'GET' && parts[1] === 'sets' && parts.length === 5 && parts[3] === 'files') {
    const dir = setDir(config.flashDir, parts[2]!);
    const set = dir ? (await listSets(config.flashDir)).find((x) => x.tag === parts[2]) : null;
    const file = set?.files.find((f) => f.name === parts[4]);
    if (!dir || !file) return send(res, 404, { error: 'no such image' }), true;
    const path = join(dir, file.name);
    const size = (await stat(path)).size;
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const start = range ? Number(range[1]) : 0;
    const end = range && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start > end && size > 0) return send(res, 416, { error: 'bad range' }), true;
    res.writeHead(range ? 206 : 200, {
      'content-type': 'application/octet-stream', 'content-length': String(end - start + 1), 'accept-ranges': 'bytes',
      'cache-control': 'no-store', ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
    });
    createReadStream(path, { start, end, highWaterMark: 4 << 20 }).pipe(res);
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/sets') {
    send(res, 200, await listSets(config.flashDir));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/loader') {
    send(res, 200, await readLoader(config.loaderPath));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/loader/bytes') {
    // Only to this machine's own page (127.0.0.1); the file never leaves the computer.
    const bytes = await readFile(config.loaderPath);
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(bytes);
    return true;
  }
  const apkKey = (k: string | undefined): ApkKey | null => (k === 'kiosk-satellite' || k === 'shizuku' ? k : null);
  if (req.method === 'GET' && parts[1] === 'releases' && parts.length === 3 && apkKey(parts[2])) {
    try {
      send(res, 200, await latestRelease(apkKey(parts[2])!));
    } catch (e) {
      send(res, 200, null);
      console.warn(`${parts[2]} release:`, e instanceof Error ? e.message : e);
    }
    return true;
  }
  // APKs: /api/apk/<key>/status starts the (verified) download and reports progress; /api/apk/<key> serves it.
  if (req.method === 'GET' && parts[1] === 'apk' && apkKey(parts[2])) {
    const key = apkKey(parts[2])!;
    try {
      const st = await ensureApk(config.apkDir, key);
      if (parts[3] === 'status') {
        send(res, 200, { release: st.release, state: st.state, bytesDone: st.bytesDone, error: st.error ?? null });
        return true;
      }
      if (st.state !== 'ready') return send(res, 409, { error: `not ready (${st.state})` }), true;
      res.writeHead(200, { 'content-type': 'application/vnd.android.package-archive', 'content-length': String(st.release.bytes), 'cache-control': 'no-store' });
      createReadStream(st.path).pipe(res);
    } catch (e) {
      send(res, 502, { error: e instanceof Error ? e.message : String(e) });
    }
    return true;
  }
  if (parts[1] === 'backups') {
    if (req.method === 'GET' && parts.length === 3) {
      send(res, 200, await findBackup(backupsDir, parts[2]!));
      return true;
    }
    if (req.method === 'POST' && parts.length === 2) {
      const { serial, label } = await body<{ serial: string; label: string }>(req);
      const dir = `${new Date().toISOString().slice(0, 10)}-${safeName(serial)}-${safeName(label)}${sim ? '-sim' : ''}`;
      const meta: BackupSummary = { dir, serial, created: new Date().toISOString(), complete: false, files: [] };
      await mkdir(join(backupsDir, dir), { recursive: true });
      await writeFile(join(backupsDir, dir, 'backup.json'), JSON.stringify(meta, null, 2));
      send(res, 200, { dir });
      return true;
    }
    // Streaming upload of one backup file: chunks in order, then close with the hash the device read gave.
    if (req.method === 'POST' && parts.length === 5 && (parts[3] === 'chunk' || parts[3] === 'close')) {
      const dir = safeName(parts[2]!);
      const name = safeName(parts[4]!);
      const key = `${sim ? 'sim:' : ''}${dir}/${name}`;
      const part = join(backupsDir, dir, `${name}.part`);
      if (parts[3] === 'chunk') {
        const offset = Number(url.searchParams.get('offset'));
        let u = uploads.get(key);
        if (offset === 0) {
          u = { bytes: 0, hash: createHash('sha256') };
          uploads.set(key, u);
          await writeFile(part, '');
        }
        if (!u || u.bytes !== offset) return send(res, 409, { error: `expected offset ${u?.bytes ?? 0}, got ${offset}` }), true;
        const data = await rawBody(req);
        await appendFile(part, data);
        u.hash.update(data);
        u.bytes += data.length;
        send(res, 200, { bytes: u.bytes });
        return true;
      }
      const want = await body<{ bytes: number; sha256: string }>(req);
      const u = uploads.get(key);
      uploads.delete(key);
      const streamed = u?.hash.digest('hex');
      // Read the saved file back from disk: the hash must match what came off the device.
      const onDisk = await hashFile(part);
      const size = (await stat(part)).size;
      if (!u || u.bytes !== want.bytes || size !== want.bytes || streamed !== want.sha256 || onDisk !== want.sha256) {
        send(res, 422, { error: `${name}: saved file does not match the device read`, bytes: size, sha256: onDisk });
        return true;
      }
      await rename(part, join(backupsDir, dir, name));
      const path = join(backupsDir, dir, 'backup.json');
      const meta = JSON.parse(await readFile(path, 'utf8')) as BackupSummary;
      meta.files = [...meta.files.filter((f) => f.name !== name), { name, bytes: size, sha256: onDisk }];
      await writeFile(path, JSON.stringify(meta, null, 2));
      send(res, 200, { name, bytes: size, sha256: onDisk });
      return true;
    }
    if (req.method === 'POST' && parts.length === 4) {
      const dir = safeName(parts[2]!);
      const path = join(backupsDir, dir, 'backup.json');
      const meta = JSON.parse(await readFile(path, 'utf8')) as BackupSummary;
      if (parts[3] === 'file') {
        const f = await body<{ name: string; bytes: number; sha256: string }>(req);
        meta.files.push({ name: safeName(f.name), bytes: f.bytes, sha256: f.sha256 });
      } else if (parts[3] === 'finish') {
        meta.complete = meta.files.length > 0;
      }
      await writeFile(path, JSON.stringify(meta, null, 2));
      send(res, 200, { ...meta, dir });
      return true;
    }
  }
  if (req.method === 'POST' && url.pathname === '/api/reports') {
    const { tag, report } = await body<{ tag: string; report: unknown }>(req);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    // Simulated runs never write into the real flash/ folder.
    const dir = sim ? join(ROOT, '.sim', 'reports') : join(config.flashDir, safeName(tag));
    await mkdir(dir, { recursive: true });
    const path = join(dir, sim ? `${safeName(tag)}-${stamp}.json` : `flash-summary-${stamp}.json`);
    await writeFile(path, JSON.stringify(report, null, 2));
    if (!sim && config.sessionLog) await appendFile(config.sessionLog, `${sessionLine(report as Report, path)}\n`).catch((e) => console.warn('session log:', e));
    send(res, 200, { path });
    return true;
  }
  return false;
}

interface Report {
  when: string; mode: string; path: string; set: string | null; serial: string | null;
  verify?: { partition: string; ok: boolean }[] | null; bootSeconds?: number | null;
  setup?: { id: string; status: string }[] | null; backup?: string | null;
}

/** One Markdown bullet per real run, in the style of the project's SESSION-LOG.md. */
function sessionLine(r: Report, reportPath: string): string {
  const parts: string[] = [];
  if (r.path === 'flash') {
    const v = r.verify ?? [];
    parts.push(`${r.mode} ${r.set ?? '?'}`, v.length ? (v.every((x) => x.ok) ? 'VERIFY OK' : `VERIFY FAILED (${v.filter((x) => !x.ok).map((x) => x.partition).join(', ')})`) : 'not verified');
    if (r.bootSeconds) parts.push(`boot ${r.bootSeconds} s`);
  } else parts.push('setup only');
  if (r.setup?.length) {
    const failed = r.setup.filter((x) => x.status === 'failed').map((x) => x.id);
    parts.push(failed.length ? `setup: ${failed.join(', ')} failed` : 'setup verified');
  }
  return `- ${r.when.slice(0, 16).replace('T', ' ')} **ThinkSmart Flash** (${r.serial ?? 'unit ?'}): ${parts.join(', ')}. Report: ${reportPath}`;
}

// ---- static app (production) ----------------------------------------------------------------

const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.map': 'application/json', '.woff2': 'font/woff2' };

async function serveStatic(res: ServerResponse, pathname: string) {
  const dist = join(ROOT, 'dist');
  let p = normalize(join(dist, decodeURIComponent(pathname)));
  if (p !== dist && !p.startsWith(dist + '/')) return send(res, 403, { error: 'forbidden' });
  // Files are served as they are; everything else (folders, unknown paths) gets the app (SPA routing).
  const isFile = await stat(p).then((st) => st.isFile(), () => false);
  if (!isFile) p = join(dist, 'index.html');
  const stream = createReadStream(p);
  stream.on('error', () => send(res, 404, { error: 'not found (run pnpm build)' }));
  stream.once('open', () => {
    res.writeHead(200, { 'content-type': TYPES[extname(p)] ?? 'application/octet-stream' });
    stream.pipe(res);
  });
}

// ---- server -----------------------------------------------------------------------------------

const vite = DEV ? await (await import('vite')).createServer({ root: ROOT, server: { middlewareMode: true }, appType: 'spa' }) : null;

/**
 * Only this machine's own page may talk to the server. Binding to 127.0.0.1 keeps other computers out;
 * checking Host (and Origin on writes) keeps other websites out, including via DNS rebinding, since the
 * API hands out backups, image files and the loader.
 */
function trusted(req: IncomingMessage): boolean {
  const ok = new Set([`localhost:${config.port}`, `127.0.0.1:${config.port}`]);
  if (!ok.has(req.headers.host ?? '')) return false;
  const origin = req.headers.origin;
  if (origin && !ok.has(origin.replace(/^https?:\/\//, ''))) return false;
  return true;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (!trusted(req)) return send(res, 403, { error: 'forbidden' });
  try {
    if (url.pathname.startsWith('/api/')) {
      if (!(await api(req, res, url))) send(res, 404, { error: 'not found' });
      return;
    }
    if (vite) vite.middlewares(req, res);
    else await serveStatic(res, url.pathname);
  } catch (e) {
    console.error(e);
    send(res, 500, { error: e instanceof Error ? e.message : String(e) });
  }
});

// Clients may sit idle between long hashing passes; keep idle connections longer than they do (Node default: 5 s).
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.listen(config.port, '127.0.0.1', () => {
  console.log(`ThinkSmart Flash on http://localhost:${config.port}  (${DEV ? 'dev' : 'production'})`);
  console.log(`  image sets: ${config.flashDir}`);
  console.log(`  backups:    ${config.backupsDir}  (simulator: ${config.simBackupsDir})`);
});
