// Companion server (PLAN.md §9): serves the app on 127.0.0.1 and does what a page can't —
// read flash/ and backups/, read the loader from disk, fetch GitHub releases, write reports.
// It never talks to the device; all USB traffic stays in the browser.

import { createHash, type Hash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import { BACKUP_PARTITIONS } from '../src/core/device-profile.ts';
import type { BackupSummary } from '../src/host/host.ts';
import { ensureApk, latestRelease, type ApkKey } from './apk.ts';
import { findBackup, listSets, readLoader, setDir } from './catalog.ts';
import { cancelBuild, currentJob, onJob, startBuild, startDownload, updateStatus, validBranch, validRepo } from './update.ts';
import { listUnits, recordInstall, updateUnit } from './units.ts';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpServer } from '../mcp/tools.ts';

/** Where the app's own files live: dist/ (the built page), and the default config next to it. */
let ROOT = '';
let DEV = false;
let PORT = 8787;

export interface Config {
  port: number;
  flashDir: string;
  backupsDir: string;
  simBackupsDir: string;
  loaderPath: string;
  /** Where downloaded APKs are kept (ks/<ver>, shizuku/<ver>), shared with the skill. */
  apkDir: string;
  /** Optional: a Markdown log that gets one line per real (not simulated) run. */
  sessionLog?: string | null;
  /** Update mode: the device tree on GitHub and the project's tools/ folder (remote.sh + local.env). */
  updateRepo?: string;
  updateBranch?: string;
  buildTools?: string | null;
  /** Update mode, release source: GitHub repo whose releases are image sets. */
  releaseRepo?: string | null;
  /** The app serves its MCP tools at /mcp (Settings → MCP server). Off unless switched on. */
  mcpEnabled?: boolean;
}

/** Keys a person may change from the settings screen. */
export const EDITABLE = ['flashDir', 'backupsDir', 'loaderPath', 'apkDir', 'sessionLog', 'updateRepo', 'updateBranch', 'buildTools', 'releaseRepo'] as const;

export interface ServerOptions {
  /** The folder with dist/ (the built page) and, in browser mode, flashtool.config.json. */
  root: string;
  /** Defaults; the local file overrides them and is where the settings screen saves. */
  defaults: Partial<Config>;
  localConfigPath: string;
  /** Simulator files (backups, reports) go here, never into the real folders. */
  simDir: string;
  /** 0 = any free port. */
  port?: number;
  dev?: boolean;
}

let OPTS: ServerOptions;
const expand = (p: string) => resolve(ROOT, p.replace(/^~(?=\/|$)/, homedir()));

async function loadConfig(): Promise<Config> {
  const local = await readFile(OPTS.localConfigPath, 'utf8').then((t) => JSON.parse(t) as Partial<Config>, () => ({}));
  const c = { ...OPTS.defaults, ...local } as Config;
  return {
    ...c, port: OPTS.port ?? c.port ?? 8787,
    flashDir: expand(c.flashDir), backupsDir: expand(c.backupsDir), simBackupsDir: join(OPTS.simDir, 'backups'),
    loaderPath: expand(c.loaderPath), apkDir: expand(c.apkDir ?? '~/ThinkSmartView'), sessionLog: c.sessionLog ? expand(c.sessionLog) : null,
    updateRepo: c.updateRepo ?? 'druby-luke/tsv-lineage', updateBranch: c.updateBranch ?? 'auto', buildTools: c.buildTools ? expand(c.buildTools) : null, releaseRepo: c.releaseRepo ?? null,
  };
}

let config: Config;

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function body<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as T;
}

/** One path segment: safe characters only, and never "." or ".." (those would leave the folder). */
const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 120).replace(/^\.*$/, '_');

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

  // ---- the MCP server switch (Settings → MCP server)
  if (url.pathname === '/api/mcp') {
    if (req.method === 'PUT') {
      const { enabled } = await body<{ enabled?: unknown }>(req);
      if (typeof enabled !== 'boolean') return send(res, 400, { error: 'enabled must be true or false' }), true;
      const local: Record<string, unknown> = await readFile(OPTS.localConfigPath, 'utf8').then((t) => JSON.parse(t) as Record<string, unknown>, () => ({}));
      if (enabled) local.mcpEnabled = true;
      else delete local.mcpEnabled;
      // A fresh start shows only this session's clients.
      if (enabled && !config.mcpEnabled) Object.assign(mcpStats, { requests: 0, connections: 0, lastAt: null, lastClient: null });
      await mkdir(dirname(OPTS.localConfigPath), { recursive: true });
      await writeFile(OPTS.localConfigPath, JSON.stringify(local, null, 2) + '\n');
      config = await loadConfig();
    }
    if (req.method === 'GET' || req.method === 'PUT') return send(res, 200, mcpInfo()), true;
  }
  if (req.method === 'GET' && url.pathname === '/api/config') {
    send(res, 200, { ...Object.fromEntries(EDITABLE.map((k) => [k, config[k] ?? null])), dev: DEV, configFile: OPTS.localConfigPath });
    return true;
  }
  if (req.method === 'PUT' && url.pathname === '/api/config') {
    const patch = await body<Partial<Record<(typeof EDITABLE)[number], string | null>>>(req);
    // These end up in GitHub URLs and in a shell command on the build host.
    for (const k of ['updateRepo', 'releaseRepo'] as const) {
      const v = patch[k]?.trim();
      if (v && !validRepo(v)) return send(res, 400, { error: `${k}: expected owner/name, got "${v}"` }), true;
    }
    const br = patch.updateBranch?.trim();
    if (br && br !== 'auto' && !validBranch(br)) return send(res, 400, { error: `updateBranch: not a usable branch name: "${br}"` }), true;
    const local: Record<string, unknown> = await readFile(OPTS.localConfigPath, 'utf8').then((t) => JSON.parse(t) as Record<string, unknown>, () => ({}));
    for (const k of EDITABLE) {
      if (!(k in patch)) continue;
      const v = patch[k];
      if (v === null || v === '') delete local[k];
      else if (typeof v === 'string' && v.length < 1024) local[k] = v.trim();
    }
    await mkdir(dirname(OPTS.localConfigPath), { recursive: true });
    await writeFile(OPTS.localConfigPath, JSON.stringify(local, null, 2) + '\n');
    config = await loadConfig();
    send(res, 200, { ok: true });
    return true;
  }
  // Loader option B, remembered: a picked loader is saved at the configured path when none is there yet.
  if (req.method === 'PUT' && url.pathname === '/api/loader') {
    const have = await readLoader(config.loaderPath);
    if (have) return send(res, 409, { error: 'a loader is already configured' }), true;
    const bytes = await rawBody(req);
    if (bytes.length > 8 << 20) return send(res, 413, { error: 'too large' }), true;
    await mkdir(dirname(config.loaderPath), { recursive: true });
    await writeFile(config.loaderPath, bytes);
    send(res, 200, await readLoader(config.loaderPath));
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
  // ---- units registry (PLAN.md §11): next to the backups; the simulator has its own
  if (parts[1] === 'units') {
    const unitsPath = sim ? join(OPTS.simDir, 'units.json') : join(config.backupsDir, 'units.json');
    try {
      if (req.method === 'GET' && parts.length === 2) return send(res, 200, await listUnits(unitsPath)), true;
      if (req.method === 'PUT' && parts.length === 3) return send(res, 200, await updateUnit(unitsPath, parts[2]!, await body(req))), true;
      if (req.method === 'POST' && parts.length === 4 && parts[3] === 'installed') return send(res, 200, await recordInstall(unitsPath, parts[2]!, await body(req))), true;
    } catch (e) {
      return send(res, 400, { error: e instanceof Error ? e.message : String(e) }), true;
    }
  }
  // ---- update mode (PLAN.md §11)
  if (parts[1] === 'update') {
    const ucfg = { repo: config.updateRepo!, branch: config.updateBranch!, buildTools: config.buildTools ?? null, flashDir: config.flashDir, releaseRepo: config.releaseRepo ?? null };
    if (req.method === 'GET' && parts[2] === 'status') return send(res, 200, await updateStatus(ucfg, url.searchParams.get('fresh') === '1')), true;
    if (req.method === 'GET' && parts[2] === 'job') return send(res, 200, currentJob()), true;
    if (req.method === 'GET' && parts[2] === 'events') {
      // Server-sent events: the job's state on every change; the page reattaches after a reload.
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      const push = (j: unknown) => res.write(`data: ${JSON.stringify(j)}\n\n`);
      push(currentJob());
      const off = onJob(push);
      const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
      req.on('close', () => { off(); clearInterval(ping); });
      return true;
    }
    if (req.method === 'POST' && parts[2] === 'build') {
      if (sim) return send(res, 403, { error: 'The simulator never builds.' }), true;
      const { sha, allowResync } = await body<{ sha: string; allowResync?: boolean }>(req);
      try {
        return send(res, 200, await startBuild(ucfg, sha, { allowResync })), true;
      } catch (e) {
        return send(res, 409, { error: e instanceof Error ? e.message : String(e) }), true;
      }
    }
    if (req.method === 'POST' && parts[2] === 'download') {
      if (sim) return send(res, 403, { error: 'The simulator never downloads image sets.' }), true;
      if (!ucfg.releaseRepo) return send(res, 409, { error: 'No release repo configured.' }), true;
      try {
        return send(res, 200, await startDownload({ ...ucfg, releaseRepo: ucfg.releaseRepo })), true;
      } catch (e) {
        return send(res, 409, { error: e instanceof Error ? e.message : String(e) }), true;
      }
    }
    if (req.method === 'POST' && parts[2] === 'cancel') return send(res, 200, { cancelled: cancelBuild() }), true;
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
      send(res, 200, await findBackup(backupsDir, parts[2]!, { simulated: sim }));
      return true;
    }
    if (req.method === 'POST' && parts.length === 2) {
      const { serial, label } = await body<{ serial: string; label: string }>(req);
      // A second backup the same day gets its own folder: rewriting the first one's backup.json as incomplete
      // would make a good backup stop counting if the new one fails.
      const baseDir = `${new Date().toISOString().slice(0, 10)}-${safeName(serial)}-${safeName(label)}${sim ? '-sim' : ''}`;
      let dir = baseDir;
      for (let n = 2; await stat(join(backupsDir, dir)).then(() => true, () => false); n++) dir = `${baseDir}-${n}`;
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
        // Complete = every partition of the backup list is there, with the size it was read with.
        const have = new Map(meta.files.map((f) => [f.name, f]));
        const missing = [];
        for (const p of BACKUP_PARTITIONS) {
          const f = have.get(`${p}.img`);
          // The simulator records metadata only (no bytes on disk).
          const size = f && !sim ? await stat(join(backupsDir, dir, f.name)).then((x) => x.size, () => -1) : f?.bytes ?? -1;
          if (!f || size !== f.bytes) missing.push(p);
        }
        meta.complete = missing.length === 0;
        if (missing.length) console.warn(`backup ${dir}: incomplete, missing ${missing.join(', ')}`);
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
    const dir = sim ? join(OPTS.simDir, 'reports') : join(config.flashDir, safeName(tag));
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
  // Stay inside dist/ (separator-independent: Windows paths use backslashes).
  const rel = relative(dist, p);
  if (rel.startsWith('..') || isAbsolute(rel)) return send(res, 403, { error: 'forbidden' });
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

/**
 * Only this machine's own page may talk to the server. Binding to 127.0.0.1 keeps other computers out;
 * checking Host (and Origin on writes) keeps other websites out, including via DNS rebinding, since the
 * API hands out backups, image files and the loader.
 */
// ---- MCP over Streamable HTTP (stateless: a fresh server + transport per request; every tool calls this
// server's own /api, so there is no second copy of any state). Same Host/Origin check as everything else.
const mcpStats = { requests: 0, connections: 0, lastAt: null as string | null, lastClient: null as string | null };

function mcpInfo() {
  return { enabled: !!config.mcpEnabled, url: `http://127.0.0.1:${PORT}/mcp`, ...mcpStats };
}

async function selfApi<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(`http://127.0.0.1:${PORT}${path}`, { ...init, headers: { 'content-type': 'application/json', ...init?.headers } });
  const j = (await r.json().catch(() => null)) as T & { error?: string };
  if (!r.ok) throw new Error(j?.error ?? `${r.status} ${r.statusText}`);
  return j;
}

async function handleMcp(req: IncomingMessage, res: ServerResponse) {
  // 503 with a JSON-RPC error: MCP clients show its message as is (a 404 reads as "wrong URL").
  if (!config.mcpEnabled) return send(res, 503, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'The MCP server is off. Switch it on in ThinkSmart Flash: Settings → MCP server → Start.' } });
  // Stateless server: no session to resume and no server-initiated stream.
  if (req.method !== 'POST') return send(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
  let parsed: unknown;
  try {
    parsed = JSON.parse((await rawBody(req)).toString('utf8') || 'null');
  } catch {
    return send(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
  }
  mcpStats.requests++;
  mcpStats.lastAt = new Date().toISOString();
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  const client = (first as { method?: string; params?: { clientInfo?: { name?: unknown } } } | null);
  if (client?.method === 'initialize') {
    mcpStats.connections++;
    if (typeof client.params?.clientInfo?.name === 'string') mcpStats.lastClient = client.params.clientInfo.name.slice(0, 80);
  }
  const server = createMcpServer(selfApi, () => `http://127.0.0.1:${PORT}`);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { void transport.close(); void server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, parsed);
}

function trusted(req: IncomingMessage): boolean {
  const ok = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
  if (!ok.has(req.headers.host ?? '')) return false;
  const origin = req.headers.origin;
  if (origin && !ok.has(origin.replace(/^https?:\/\//, ''))) return false;
  return true;
}

export interface RunningServer {
  url: string;
  port: number;
  config: Config;
  close(): Promise<void>;
}

export async function startServer(opts: ServerOptions): Promise<RunningServer> {
  OPTS = opts;
  ROOT = opts.root;
  DEV = !!opts.dev;
  config = await loadConfig();
  const vite = DEV ? await (await import('vite')).createServer({ root: ROOT, server: { middlewareMode: true }, appType: 'spa' }) : null;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (!trusted(req)) {
      console.warn(`403: host=${req.headers.host ?? '-'} origin=${req.headers.origin ?? '-'} port=${PORT} ${req.method} ${url.pathname}`);
      return send(res, 403, { error: 'forbidden' });
    }
    try {
      if (url.pathname === '/mcp') return void (await handleMcp(req, res));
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
  await new Promise<void>((res, rej) => {
    server.once('error', rej);
    server.listen(config.port, '127.0.0.1', () => res());
  });
  PORT = (server.address() as { port: number }).port;
  config.port = PORT;
  return {
    // 127.0.0.1, not "localhost": on Windows localhost may resolve to ::1 first.
    url: `http://127.0.0.1:${PORT}`,
    port: PORT,
    config,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); void vite?.close(); }),
  };
}
