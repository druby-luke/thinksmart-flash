// GPT parsing and validation (read-only: the tool has no way to write a partition table).

import { crc32 } from '../core/crc32.ts';
import type { GptEntry } from '../core/types.ts';

export interface GptHeader {
  currentLba: number;
  backupLba: number;
  firstUsableLba: number;
  lastUsableLba: number;
  entriesLba: number;
  entryCount: number;
  entrySize: number;
  headerCrcOk: boolean;
  entriesCrc: number;
}

export interface ParsedGpt {
  header: GptHeader;
  entries: GptEntry[];
  entriesCrcOk: boolean;
}

/** Parses a header sector ("EFI PART"). Returns null when the signature is missing. */
export function parseHeader(sector: Uint8Array): GptHeader | null {
  const sig = String.fromCharCode(...sector.subarray(0, 8));
  if (sig !== 'EFI PART') return null;
  const v = new DataView(sector.buffer, sector.byteOffset, sector.byteLength);
  const size = v.getUint32(12, true);
  const copy = sector.slice(0, size);
  new DataView(copy.buffer).setUint32(16, 0, true);
  const u64 = (o: number) => Number(v.getBigUint64(o, true));
  return {
    currentLba: u64(24),
    backupLba: u64(32),
    firstUsableLba: u64(40),
    lastUsableLba: u64(48),
    entriesLba: u64(72),
    entryCount: v.getUint32(80, true),
    entrySize: v.getUint32(84, true),
    headerCrcOk: crc32(copy) === v.getUint32(16, true),
    entriesCrc: v.getUint32(88, true),
  };
}

export function parseEntries(header: GptHeader, raw: Uint8Array): ParsedGpt {
  const table = raw.subarray(0, header.entryCount * header.entrySize);
  const entries: GptEntry[] = [];
  const v = new DataView(table.buffer, table.byteOffset, table.byteLength);
  for (let i = 0; i < header.entryCount; i++) {
    const o = i * header.entrySize;
    if (table.subarray(o, o + 16).every((b) => b === 0)) continue; // unused slot
    const first = Number(v.getBigUint64(o + 32, true));
    const last = Number(v.getBigUint64(o + 40, true));
    let name = '';
    for (let c = 0; c < 36; c++) {
      const ch = v.getUint16(o + 56 + c * 2, true);
      if (!ch) break;
      name += String.fromCharCode(ch);
    }
    entries.push({ name, firstLba: first, sectors: last - first + 1 });
  }
  return { header, entries, entriesCrcOk: crc32(table) === header.entriesCrc };
}

/** Sectors that hold the entry array (128 entries × 128 bytes = 32 sectors on this device). */
export const entrySectors = (h: GptHeader, sectorBytes = 512) => Math.ceil((h.entryCount * h.entrySize) / sectorBytes);
