// Update mode (PLAN.md §11): shared by the companion server (server/update.ts) and the page.

export interface Commit { sha: string; short: string; subject: string; date: string; url: string }

export interface UpdateStatus {
  repo: string;
  branch: string;
  /** The branch setting is "auto": `branch` is the highest bNN branch found. */
  branchAuto?: boolean;
  head: (Commit & { tag: string }) | null;
  /** A local flash/ set built from exactly that commit. */
  localSet: string | null;
  /** The newest local set and its commit, the base of the commit list. */
  newestLocal: { tag: string; short: string } | null;
  /** Commits from the newest local set to HEAD (newest first), when the base is known on GitHub. */
  commits: Commit[];
  canBuild: boolean;
  buildHost: string | null;
  error: string | null;
  /** The release source: the newest image-set release (null = none, or no release repo set). */
  release: { tag: string; name: string; publishedAt: string; url: string; bytes: number; local: boolean } | null;
  releaseRepo: string | null;
  releaseError: string | null;
}

export type StageId = 'check' | 'fetch' | 'sync' | 'build' | 'images' | 'download' | 'verify';
export interface Stage { id: StageId; label: string; status: 'pending' | 'active' | 'done' | 'skipped' | 'failed'; detail: string; startedAt?: number; endedAt?: number }
export interface Job {
  id: string;
  sha: string;
  tag: string;
  subject: string;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  startedAt: number;
  endedAt?: number;
  stages: Stage[];
  log: string[];
  error?: string;
  /** Where to look on the build host when something fails. */
  logPath?: string;
}

