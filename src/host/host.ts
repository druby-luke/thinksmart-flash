// The host boundary: everything that needs local files or the network.
// BrowserHost talks to the companion server (server/index.ts); ElectronHost (P8) will use IPC.

import { FlashError } from '../core/errors.ts';
import type { ImageFile, ImageSet, LoaderInfo } from '../core/types.ts';
import type { Installed, Unit } from '../core/units.ts';
import type { Job, UpdateStatus } from '../core/update.ts';
import { sha256 } from '@noble/hashes/sha2.js';
import { hashBytes, readableChunks, toHex, type ByteSource } from '../image/stream.ts';

export interface BackupSummary {
  dir: string;
  serial: string;
  created: string;
  complete: boolean;
  files: { name: string; bytes: number; sha256: string }[];
}

export interface BackupFileSink {
  write(chunk: Uint8Array): Promise<void>;
  /** The host re-reads the saved file and checks it against what the device read. */
  close(bytes: number, sha256: string): Promise<void>;
}

export interface BackupWriter {
  readonly dir: string;
  /** Metadata only (the simulator's reads have no bytes). */
  addFile(name: string, bytes: number, sha256: string): Promise<void>;
  /** Real reads: the bytes go to disk. */
  openFile?(name: string): BackupFileSink;
  finish(): Promise<BackupSummary>;
}

export type ApkKey = 'kiosk-satellite' | 'shizuku';

export type SettingKey = 'flashDir' | 'backupsDir' | 'loaderPath' | 'apkDir' | 'sessionLog' | 'updateRepo' | 'updateBranch' | 'buildTools' | 'releaseRepo';
export type Settings = Record<SettingKey, string | null> & { configFile: string };

export interface ApkRelease {
  version: string;
  name: string;
  bytes: number;
  sha256: string | null;
  url: string;
}

export interface McpInfo {
  enabled: boolean;
  /** http://127.0.0.1:<port>/mcp */
  url: string;
  requests: number;
  /** MCP sessions started (initialize calls) since the server was switched on. */
  connections: number;
  lastAt: string | null;
  /** clientInfo.name of the last client that connected, e.g. "claude-code". */
  lastClient: string | null;
}

export interface Host {
  listSets(): Promise<ImageSet[]>;
  getLoader(): Promise<LoaderInfo | null>;
  getLoaderBytes(info: LoaderInfo): Promise<Uint8Array>;
  /** Update mode: newest tsv-dev on GitHub vs. the local sets, and the build job. */
  updateStatus?(fresh?: boolean): Promise<UpdateStatus>;
  startBuild?(sha: string, allowResync?: boolean): Promise<void>;
  cancelBuild?(): Promise<void>;
  /** Release source: download the newest image-set release into flash/ (a job, like a build). */
  startDownload?(): Promise<void>;
  /** Calls back with the job on every change (null = none yet); returns a stop function. */
  watchBuild?(cb: (job: Job | null) => void): () => void;
  /** The units registry (units.json): names, roles, installed builds. */
  listUnits?(): Promise<Unit[]>;
  updateUnit?(serial: string, patch: { name?: string; role?: 'test' | 'normal' }): Promise<Unit>;
  recordInstall?(serial: string, run: Installed & { adbSerial?: string }): Promise<Unit>;
  /** Folders and files the tool uses (settings screen). */
  getSettings?(): Promise<Settings>;
  /** The app's own MCP endpoint (/mcp): state, and the switch. */
  getMcp?(): Promise<McpInfo>;
  setMcp?(enabled: boolean): Promise<McpInfo>;
  saveSettings?(patch: Partial<Record<SettingKey, string | null>>): Promise<void>;
  /** Keeps a picked loader at the configured path (only when none is there yet). */
  rememberLoader?(bytes: Uint8Array): Promise<void>;
  /** Loader option B: a file the person picked replaces the configured one for this session. */
  setLoaderOverride?(loader: { info: LoaderInfo; bytes: Uint8Array } | null): void;
  findBackup(serial: string): Promise<BackupSummary | null>;
  createBackup(serial: string, label: string): Promise<BackupWriter>;
  apkRelease(key: ApkKey): Promise<ApkRelease | null>;
  /**
   * The APK bytes, checked in the page against the release's sha256 before they are returned.
   * The companion server downloads and caches it first (progress phase 'download'), then the page loads it.
   */
  fetchApk?(key: ApkKey, onProgress: (done: number, total: number, phase: 'download' | 'load') => void, signal?: AbortSignal): Promise<{ release: ApkRelease; data: Uint8Array }>;
  /** The bytes of one image file as stored (sparse files stay sparse; src/image expands them). */
  openImage?(set: ImageSet, file: ImageFile, signal?: AbortSignal): Promise<ByteSource>;
  saveReport(tag: string, report: unknown): Promise<string>;
}

/** Checks an image file against its catalog hash before any write (P2 adds the real streaming hash). */
export interface ImageVerifier {
  verify(set: ImageSet, file: ImageFile, onProgress: (done: number, total: number) => void, signal?: AbortSignal): Promise<string>;
}

export class BrowserHost implements Host {
  private override: { info: LoaderInfo; bytes: Uint8Array } | null = null;
  constructor(private readonly opts: { sim: boolean }) {}

  setLoaderOverride(loader: { info: LoaderInfo; bytes: Uint8Array } | null) {
    this.override = loader;
  }

  updateStatus(fresh = false): Promise<UpdateStatus> {
    return this.json<UpdateStatus>(`/api/update/status${fresh ? '?fresh=1' : ''}`);
  }

  async startBuild(sha: string, allowResync = false): Promise<void> {
    const r = await fetch(`/api/update/build${this.q()}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sha, allowResync }) });
    if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `build: ${r.status}`);
  }

  async startDownload(): Promise<void> {
    const r = await fetch(`/api/update/download${this.q()}`, { method: 'POST' });
    if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `download: ${r.status}`);
  }

  async cancelBuild(): Promise<void> {
    await fetch('/api/update/cancel', { method: 'POST' });
  }

  watchBuild(cb: (job: Job | null) => void): () => void {
    // Server-sent events; EventSource reconnects by itself (e.g. after a server restart).
    const es = new EventSource('/api/update/events');
    es.onmessage = (e) => cb(JSON.parse(e.data as string) as Job | null);
    return () => es.close();
  }

  listUnits(): Promise<Unit[]> {
    return this.json<Unit[]>(`/api/units${this.q()}`);
  }

  updateUnit(serial: string, patch: { name?: string; role?: 'test' | 'normal' }): Promise<Unit> {
    return this.json<Unit>(`/api/units/${encodeURIComponent(serial)}${this.q()}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) });
  }

  recordInstall(serial: string, run: Installed & { adbSerial?: string }): Promise<Unit> {
    return this.json<Unit>(`/api/units/${encodeURIComponent(serial)}/installed${this.q()}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(run) });
  }

  getSettings(): Promise<Settings> {
    return this.json<Settings>('/api/config');
  }

  getMcp(): Promise<McpInfo> {
    return this.json<McpInfo>('/api/mcp');
  }

  setMcp(enabled: boolean): Promise<McpInfo> {
    return this.json<McpInfo>('/api/mcp', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled }) });
  }

  async saveSettings(patch: Partial<Record<SettingKey, string | null>>): Promise<void> {
    await this.json('/api/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) });
  }

  async rememberLoader(bytes: Uint8Array): Promise<void> {
    await this.json('/api/loader', { method: 'PUT', body: new Blob([bytes as BlobPart]) });
  }

  private async json<T>(url: string, init?: RequestInit): Promise<T> {
    const r = await fetch(url, init);
    if (!r.ok) throw new Error(`${init?.method ?? 'GET'} ${url}: ${r.status} ${await r.text()}`);
    return (await r.json()) as T;
  }

  private q(): string {
    return this.opts.sim ? '?sim=1' : '';
  }

  listSets(): Promise<ImageSet[]> {
    return this.json<ImageSet[]>('/api/sets');
  }

  getLoader(): Promise<LoaderInfo | null> {
    if (this.override) return Promise.resolve(this.override.info);
    return this.json<LoaderInfo | null>('/api/loader');
  }

  async getLoaderBytes(info: LoaderInfo): Promise<Uint8Array> {
    if (this.override && this.override.info.sha256 === info.sha256) return this.override.bytes;
    const r = await fetch('/api/loader/bytes');
    if (!r.ok) throw new Error(`loader: ${r.status}`);
    return new Uint8Array(await r.arrayBuffer());
  }

  findBackup(serial: string): Promise<BackupSummary | null> {
    return this.json<BackupSummary | null>(`/api/backups/${encodeURIComponent(serial)}${this.q()}`);
  }

  async createBackup(serial: string, label: string): Promise<BackupWriter> {
    const { dir } = await this.json<{ dir: string }>(`/api/backups${this.q()}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serial, label }),
    });
    const files: BackupSummary['files'] = [];
    const post = (body: unknown, path: string) =>
      this.json<BackupSummary>(`/api/backups/${encodeURIComponent(dir)}/${path}${this.q()}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const base = `/api/backups/${encodeURIComponent(dir)}`;
    const openFile = (name: string) => {
      let offset = 0;
      let pending: Uint8Array[] = [];
      let pendingBytes = 0;
      const flush = async () => {
        if (!pendingBytes) return;
        const blob = new Blob(pending as BlobPart[]);
        const r = await fetch(`${base}/chunk/${encodeURIComponent(name)}?offset=${offset}${this.opts.sim ? '&sim=1' : ''}`, { method: 'POST', body: blob });
        if (!r.ok) throw new Error(`backup ${name}: ${r.status} ${await r.text()}`);
        offset += pendingBytes;
        pending = [];
        pendingBytes = 0;
      };
      return {
        write: async (chunk: Uint8Array) => {
          pending.push(chunk);
          pendingBytes += chunk.length;
          if (pendingBytes >= 16 << 20) await flush();
        },
        close: async (bytes: number, sha256: string) => {
          await flush();
          const r = await fetch(`${base}/close/${encodeURIComponent(name)}${this.q()}`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ bytes, sha256 }),
          });
          if (!r.ok) throw new FlashError('backup-required', `The saved copy of ${name} doesn't match what was read from the device.`, 'untouched', { response: await r.text() });
          files.push({ name, bytes, sha256 });
        },
      };
    };
    return {
      dir,
      openFile,
      addFile: async (name, bytes, sha256) => {
        files.push({ name, bytes, sha256 });
        await post({ name, bytes, sha256 }, 'file');
      },
      finish: () => post({ files }, 'finish'),
    };
  }

  async openImage(set: ImageSet, file: ImageFile, signal?: AbortSignal): Promise<ByteSource> {
    const r = await fetch(`/api/sets/${encodeURIComponent(set.tag)}/files/${encodeURIComponent(file.name)}`, { signal });
    if (!r.ok || !r.body) throw new FlashError('image-set-invalid', `${file.name} can’t be read from ${set.tag} (${r.status}).`, 'untouched');
    return readableChunks(r.body, signal);
  }

  apkRelease(key: ApkKey): Promise<ApkRelease | null> {
    return this.json<ApkRelease | null>(`/api/releases/${key}`);
  }

  async fetchApk(key: ApkKey, onProgress: (done: number, total: number, phase: 'download' | 'load') => void, signal?: AbortSignal) {
    // 1. The server downloads (once) and verifies; poll its progress.
    for (;;) {
      signal?.throwIfAborted();
      const st = await this.json<{ release: ApkRelease; state: string; bytesDone: number; error: string | null }>(`/api/apk/${key}/status`);
      if (st.state === 'failed') throw new FlashError('setup-failed', st.error ?? `Downloading ${key} failed.`, 'written-verified');
      onProgress(st.bytesDone, st.release.bytes, 'download');
      if (st.state === 'ready') break;
      await new Promise((r) => setTimeout(r, 500));
    }
    // 2. Load it into the page and check the hash here too: what gets installed is what was verified.
    const r = await fetch(`/api/apk/${key}`, { signal });
    if (!r.ok || !r.body) throw new FlashError('setup-failed', `Loading the ${key} APK failed (${r.status}).`, 'written-verified');
    const release = (await this.apkRelease(key))!;
    const parts: Uint8Array[] = [];
    let n = 0;
    const h = sha256.create();
    for await (const c of readableChunks(r.body, signal)) {
      parts.push(c);
      h.update(c);
      n += c.length;
      onProgress(n, release.bytes, 'load');
    }
    const got = toHex(h.digest());
    if (got !== release.sha256 || n !== release.bytes) {
      throw new FlashError('setup-failed', `${release.name} doesn't match its published sha256.`, 'written-verified', { expected: release.sha256, got });
    }
    const data = new Uint8Array(n);
    let o = 0;
    for (const p of parts) { data.set(p, o); o += p.length; }
    return { release, data };
  }

  async saveReport(tag: string, report: unknown): Promise<string> {
    const r = await this.json<{ path: string }>(`/api/reports${this.q()}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tag, report }),
    });
    return r.path;
  }
}

/** Hashes the stored file (as in SHA256SUMS) through the host, in the page itself. */
export class StreamingVerifier implements ImageVerifier {
  constructor(private readonly host: Host) {}

  async verify(set: ImageSet, file: ImageFile, onProgress: (done: number, total: number) => void, signal?: AbortSignal): Promise<string> {
    if (!this.host.openImage) throw new Error('This host can’t read image files.');
    const src = await this.host.openImage(set, file, signal);
    const r = await hashBytes(src, (n) => onProgress(n, file.bytes), signal);
    if (r.bytes !== file.bytes) {
      throw new FlashError('image-corrupt', `${file.name} is ${r.bytes} bytes, expected ${file.bytes}.`, 'untouched', { file: file.name });
    }
    return r.sha256;
  }
}
