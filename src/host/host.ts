// The host boundary: everything that needs local files or the network.
// BrowserHost talks to the companion server (server/index.ts); ElectronHost (P8) will use IPC.

import type { ImageFile, ImageSet, LoaderInfo } from '../core/types.ts';

export interface BackupSummary {
  dir: string;
  serial: string;
  created: string;
  complete: boolean;
  files: { name: string; bytes: number; sha256: string }[];
}

export interface BackupWriter {
  readonly dir: string;
  /** P0: metadata only (simulated reads). P1 streams the partition bytes to disk. */
  addFile(name: string, bytes: number, sha256: string): Promise<void>;
  finish(): Promise<BackupSummary>;
}

export interface ApkRelease {
  version: string;
  name: string;
  bytes: number;
  sha256: string | null;
  url: string;
}

export interface Host {
  listSets(): Promise<ImageSet[]>;
  getLoader(): Promise<LoaderInfo | null>;
  findBackup(serial: string): Promise<BackupSummary | null>;
  createBackup(serial: string, label: string): Promise<BackupWriter>;
  kioskSatelliteRelease(): Promise<ApkRelease | null>;
  saveReport(tag: string, report: unknown): Promise<string>;
}

/** Checks an image file against its catalog hash before any write (P2 adds the real streaming hash). */
export interface ImageVerifier {
  verify(set: ImageSet, file: ImageFile, onProgress: (done: number, total: number) => void, signal?: AbortSignal): Promise<string>;
}

export class BrowserHost implements Host {
  constructor(private readonly opts: { sim: boolean }) {}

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
    return this.json<LoaderInfo | null>('/api/loader');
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
    return {
      dir,
      addFile: async (name, bytes, sha256) => {
        files.push({ name, bytes, sha256 });
        await post({ name, bytes, sha256 }, 'file');
      },
      finish: () => post({ files }, 'finish'),
    };
  }

  kioskSatelliteRelease(): Promise<ApkRelease | null> {
    return this.json<ApkRelease | null>('/api/releases/kiosk-satellite');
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
