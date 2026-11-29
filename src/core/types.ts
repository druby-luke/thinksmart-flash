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
  /** flash-summary.txt ended with VERIFY OK on the test unit. */
  verifiedOnTestUnit: boolean;
  modified: string;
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
