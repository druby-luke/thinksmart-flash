import type { WritablePartition } from './device-profile.ts';

/** One file of an image set, as listed by the companion server. */
export interface ImageFile {
  name: string;
  bytes: number;
  sha256: string;
  /** Sparse wipe images: length and hash after expansion (EXPANDED.tsv). */
  expanded?: { bytes: number; sha256: string };
}

/** A flash/flash-images-<tag> folder. */
export interface ImageSet {
  tag: string;
  /** b33 from "flash-images-build33", null when the tag has no build number. */
  build: number | null;
  kind: 'clean' | 'update';
  commit: { sha: string; subject: string } | null;
  files: ImageFile[];
  /** flash-summary.txt ended with VERIFY OK on the test unit, and the test pipeline didn't reject the build. */
  verifiedOnTestUnit: boolean;
  /** The newest test-pipeline verdict for this set (tests/reports/<run>-<tag>/verdict.md), if there is one. */
  verdict?: Verdict | null;
  /** Not a plain buildNN / buildNN-clean set (an A/B or experiment variant). Never the default choice. */
  experiment?: boolean;
  /** When the images were made (SHA256SUMS time). */
  modified: string;
}

export interface Verdict {
  result: 'PASS' | 'WARN' | 'FAIL';
  /** Report folder name, e.g. 2026-12-01_1013-build46. */
  run: string;
  /** The FAIL rows (for a FAIL verdict) or WARN rows, e.g. "app_crashes 62 (limit 3)". */
  problems: string[];
}

export interface SaharaInfo {
  hwid: string;
  pkHash: string;
  serial: string;
}

export interface StorageInfo {
  totalSectors: number;
  sectorBytes: number;
  memory: 'eMMC';
}

export interface GptEntry {
  name: string;
  firstLba: number;
  sectors: number;
}

export interface AndroidInfo {
  release: string;
  lineageVersion: string;
  abi: string;
  /** ro.tsv.device_commit when the build has it. */
  deviceCommit: string | null;
  fingerprint: string;
  serial: string;
}

export interface LoaderInfo {
  fileName: string;
  bytes: number;
  sha256: string;
  /** sha256 of the root certificate in the signature chain. */
  rootCertSha256: string;
  isArmElf32: boolean;
  segments: number;
  certificates: number;
  source: 'configured-path' | 'dropped-file' | 'stock-zip' | 'simulated';
}

export interface WritePlanItem {
  partition: WritablePartition;
  file: ImageFile;
  /** Bytes that end up on the eMMC (expanded size for sparse images). */
  writtenBytes: number;
  expectedSha256: string;
}

export type InstallMode = 'update' | 'clean';
