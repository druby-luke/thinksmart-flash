// Image bytes as async streams: from fetch/file chunks, through sparse expansion, into a hash.
// The same functions feed the pre-write check (P2) and the writer (P3), so what is hashed is what is written.

import { sha256 } from '@noble/hashes/sha2.js';
import { isSparse, SparseExpander, type SparseHeader } from './sparse.ts';

export type ByteSource = AsyncIterable<Uint8Array>;

export const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** A fetch body (or any ReadableStream) as an async iterable of chunks. */
export async function* readableChunks(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): ByteSource {
  const reader = stream.getReader();
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) return;
      if (value.length) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * The bytes that end up on the eMMC: sparse images expanded (DONT_CARE as zeros), raw images unchanged.
 * `onHeader` reports the sparse header (expanded size) as soon as it is parsed.
 */
export async function* deviceBytes(src: ByteSource, onHeader?: (h: SparseHeader | null) => void): ByteSource {
  let expander: SparseExpander | null | undefined;
  for await (const chunk of src) {
    if (expander === undefined) {
      expander = isSparse(chunk) ? new SparseExpander() : null;
      if (!expander) onHeader?.(null);
    }
    if (!expander) {
      yield chunk;
      continue;
    }
    const hadHeader = !!expander.header;
    for (const piece of expander.push(chunk)) yield piece;
    if (!hadHeader && expander.header) onHeader?.(expander.header);
  }
  expander?.finish();
}

/** Hashes a stream; returns hex sha256 and the byte count. */
export async function hashBytes(src: ByteSource, onProgress?: (bytes: number) => void, signal?: AbortSignal): Promise<{ sha256: string; bytes: number }> {
  const h = sha256.create();
  let n = 0;
  let last = 0;
  for await (const c of src) {
    signal?.throwIfAborted();
    h.update(c);
    n += c.length;
    if (onProgress && n - last >= 8 << 20) {
      last = n;
      onProgress(n);
    }
  }
  onProgress?.(n);
  return { sha256: toHex(h.digest()), bytes: n };
}
