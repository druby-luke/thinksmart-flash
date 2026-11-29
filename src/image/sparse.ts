// Android sparse image → raw bytes, streaming. Written from the libsparse format description
// (sparse_format.h): a 28-byte file header, then chunks with a 12-byte header each:
//   RAW (0xCAC1) data follows · FILL (0xCAC2) a 4-byte pattern · DONT_CARE (0xCAC3) nothing · CRC32 (0xCAC4) 4 bytes
// DONT_CARE is expanded to zeros: FLASHING.md requires the wipe images to land on the eMMC exactly as
// simg2img writes them, and EXPANDED.tsv hashes that zero-filled output.
//
// Output pieces may be views into the input or into shared fill/zero buffers: consume or copy them
// before asking for the next piece.

export const SPARSE_MAGIC = 0xed26ff3a;
const CHUNK = { raw: 0xcac1, fill: 0xcac2, dontCare: 0xcac3, crc32: 0xcac4 } as const;
const PIECE = 1 << 20;
const ZEROS = new Uint8Array(PIECE);

export class SparseError extends Error {}

export interface SparseHeader {
  blockSize: number;
  totalBlocks: number;
  totalChunks: number;
  /** Bytes after expansion. */
  expandedBytes: number;
}

export function isSparse(head: Uint8Array): boolean {
  return head.length >= 4 && new DataView(head.buffer, head.byteOffset, 4).getUint32(0, true) === SPARSE_MAGIC;
}

export function parseSparseHeader(b: Uint8Array): SparseHeader & { fileHeaderBytes: number; chunkHeaderBytes: number } {
  if (b.length < 28 || !isSparse(b)) throw new SparseError('Not an Android sparse image.');
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const major = v.getUint16(4, true);
  if (major !== 1) throw new SparseError(`Unsupported sparse format version ${major}.`);
  const fileHeaderBytes = v.getUint16(8, true);
  const chunkHeaderBytes = v.getUint16(10, true);
  const blockSize = v.getUint32(12, true);
  if (fileHeaderBytes < 28 || chunkHeaderBytes < 12 || blockSize === 0 || blockSize % 4) throw new SparseError('Damaged sparse header.');
  const totalBlocks = v.getUint32(16, true);
  return { fileHeaderBytes, chunkHeaderBytes, blockSize, totalBlocks, totalChunks: v.getUint32(20, true), expandedBytes: totalBlocks * blockSize };
}

type State =
  | { at: 'file-header' }
  | { at: 'chunk-header' }
  | { at: 'raw'; left: number }
  | { at: 'fill-value'; bytes: number }
  | { at: 'crc'; }
  | { at: 'done' };

export class SparseExpander {
  header: SparseHeader | null = null;
  private chunkHeaderBytes = 12;
  private state: State = { at: 'file-header' };
  /** Header bytes that arrived split across input chunks. */
  private pending = new Uint8Array(0);
  private chunksSeen = 0;
  private blocksOut = 0;
  /** Bytes still to skip after a header (larger header sizes than we parse). */
  private skip = 0;

  /** Feeds input; yields expanded output pieces in order. */
  *push(input: Uint8Array): Generator<Uint8Array> {
    let o = 0;
    while (o < input.length) {
      if (this.skip) {
        const n = Math.min(this.skip, input.length - o);
        this.skip -= n;
        o += n;
        continue;
      }
      const st = this.state;
      if (st.at === 'done') throw new SparseError('Data after the last sparse chunk.');
      if (st.at === 'raw') {
        const n = Math.min(st.left, input.length - o);
        yield input.subarray(o, o + n);
        o += n;
        st.left -= n;
        if (st.left === 0) this.endChunk();
        continue;
      }
      // Fixed-size items: collect exactly `need` bytes.
      const need = st.at === 'file-header' ? 28 : st.at === 'chunk-header' ? 12 : 4;
      const take = Math.min(need - this.pending.length, input.length - o);
      const buf = new Uint8Array(this.pending.length + take);
      buf.set(this.pending);
      buf.set(input.subarray(o, o + take), this.pending.length);
      o += take;
      if (buf.length < need) {
        this.pending = buf;
        continue;
      }
      this.pending = new Uint8Array(0);
      yield* this.item(buf);
    }
  }

  private *item(b: Uint8Array): Generator<Uint8Array> {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const st = this.state;
    if (st.at === 'file-header') {
      const h = parseSparseHeader(b);
      this.header = h;
      this.chunkHeaderBytes = h.chunkHeaderBytes;
      this.skip = h.fileHeaderBytes - 28;
      this.state = h.totalChunks === 0 ? { at: 'done' } : { at: 'chunk-header' };
      return;
    }
    const bs = this.header!.blockSize;
    if (st.at === 'chunk-header') {
      const type = v.getUint16(0, true);
      const blocks = v.getUint32(4, true);
      const total = v.getUint32(8, true);
      const bytes = blocks * bs;
      this.skip = this.chunkHeaderBytes - 12;
      const hdr = this.chunkHeaderBytes;
      const expectTotal = type === CHUNK.raw ? hdr + bytes : type === CHUNK.fill || type === CHUNK.crc32 ? hdr + 4 : hdr;
      if (type !== CHUNK.raw && type !== CHUNK.fill && type !== CHUNK.dontCare && type !== CHUNK.crc32) {
        throw new SparseError(`Unknown sparse chunk type 0x${type.toString(16)} (chunk ${this.chunksSeen + 1}).`);
      }
      if (total !== expectTotal) throw new SparseError(`Sparse chunk ${this.chunksSeen + 1} has a wrong size field.`);
      if (this.blocksOut + blocks > this.header!.totalBlocks) throw new SparseError('Sparse image expands beyond its declared size.');
      this.blocksOut += blocks;
      if (type === CHUNK.raw) {
        this.state = bytes ? { at: 'raw', left: bytes } : this.nextAfterChunk();
        if (!bytes) this.countChunk();
      } else if (type === CHUNK.fill) this.state = { at: 'fill-value', bytes };
      else if (type === CHUNK.crc32) this.state = { at: 'crc' };
      else {
        yield* repeat(ZEROS, bytes);
        this.endChunk();
      }
      return;
    }
    if (st.at === 'fill-value') {
      const pattern = new Uint8Array(PIECE);
      for (let i = 0; i < PIECE; i += 4) pattern.set(b, i);
      yield* repeat(pattern, st.bytes);
      this.endChunk();
      return;
    }
    if (st.at === 'crc') {
      // The checksum chunk carries no data; libsparse's own reader checks it only on request, and our
      // write path verifies the result by readback hash instead.
      this.endChunk();
    }
  }

  private countChunk() {
    this.chunksSeen++;
  }

  private nextAfterChunk(): State {
    return this.chunksSeen + 1 >= this.header!.totalChunks ? { at: 'done' } : { at: 'chunk-header' };
  }

  private endChunk() {
    this.state = this.nextAfterChunk();
    this.countChunk();
  }

  /** Call at end of input. Throws when the image was cut short. */
  finish(): SparseHeader {
    if (!this.header || this.state.at !== 'done' || this.pending.length || this.skip) throw new SparseError('The sparse image ends early.');
    if (this.blocksOut !== this.header.totalBlocks) throw new SparseError(`Sparse image covers ${this.blocksOut} of ${this.header.totalBlocks} blocks.`);
    return this.header;
  }
}

function* repeat(buf: Uint8Array, bytes: number): Generator<Uint8Array> {
  for (let left = bytes; left > 0; left -= buf.length) yield left >= buf.length ? buf : buf.subarray(0, left);
}
