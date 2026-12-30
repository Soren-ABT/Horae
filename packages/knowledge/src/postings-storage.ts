import * as zlib from 'node:zlib';

// HKB1 remains the canonical representation. HKZ1 is a storage envelope for
// exactly one HKB1 segment with delta-coded dictionary offsets. Its 12 byte
// header contains the magic, decoded length and compressed length (uint32 LE).
// Keeping the storage version separate preserves block identities and scores.
const header = 12;
const maxBytes = 24 * 1024 * 1024;
const maxTerms = 180_000;
const windowLog = 23;
const c = zlib.constants;

function canDecode() {
  return typeof zlib.zstdDecompressSync === 'function' && Number.isInteger(c.ZSTD_d_windowLogMax);
}

/** Check the claimed size before allocating, including on a warm cache hit. */
export function postingSize(stored: Buffer, remaining: number): number {
  if (stored.length < 16 || stored.length > maxBytes) throw Error('INVALID_POSTING_SIZE');
  const magic = stored.toString('latin1', 0, 4);
  const decoded = magic === 'HKB1' ? stored.length : stored.readUInt32LE(4);
  if (magic !== 'HKB1') {
    if (magic !== 'HKZ1' || !canDecode()) throw Error('UNSUPPORTED_POSTING_STORAGE');
    if (decoded <= stored.length || stored.readUInt32LE(8) !== stored.length - header)
      throw Error('INVALID_POSTING_SIZE');
  }
  if (!Number.isSafeInteger(remaining) || decoded > maxBytes || decoded > remaining)
    throw Error('POSTING_BUDGET_EXCEEDED');
  return decoded;
}

// The first offset stays absolute. Validate both table and body boundaries
// before using any entry. A length difference is positive even for empty TF.
function transformOffsets(bytes: Buffer, restore: boolean) {
  if (bytes.length < 16 || bytes.toString('latin1', 0, 4) !== 'HKB1')
    throw Error('INVALID_POSTING_HEADER');
  const start = header + bytes.readUInt32LE(4);
  const count = bytes.readUInt32LE(8);
  let at = start + 4 * (count + 1);
  if (count > maxTerms || at > bytes.length || bytes.readUInt32LE(start) !== at)
    throw Error('INVALID_POSTING_TABLE');
  for (let i = 1; i <= count; i++) {
    const slot = start + 4 * i;
    const value = bytes.readUInt32LE(slot);
    const end = restore ? at + value : value;
    if (end <= at || end > bytes.length) throw Error('INVALID_POSTING_OFFSET');
    bytes.writeUInt32LE(restore ? end : end - at, slot);
    at = end;
  }
  if (at !== bytes.length) throw Error('INVALID_POSTING_END');
  return bytes;
}

/** Small segments and savings below one eighth keep their original representation. */
export function storePostings(raw: Buffer): Buffer {
  if (raw.length > maxBytes) throw Error('INVALID_POSTING_SIZE');
  if (raw.length < 4096 || !canDecode() || typeof zlib.zstdCompressSync !== 'function') return raw;
  const limit = Math.floor((raw.length * 7) / 8) - header;
  const delta = transformOffsets(Buffer.from(raw), false);
  let payload: Buffer;
  try {
    payload = zlib.zstdCompressSync(delta, {
      maxOutputLength: limit,
      params: {
        [c.ZSTD_c_compressionLevel]: 1,
        [c.ZSTD_c_windowLog]: windowLog,
        [c.ZSTD_c_nbWorkers]: 0,
      },
    });
  } catch {
    // zstd enforces the gain threshold before returning. A runtime that cannot
    // encode this profile can still publish and validate ordinary HKB1 bytes.
    return raw;
  }
  if (payload.length > limit) return raw;
  const out = Buffer.allocUnsafe(header + payload.length);
  out.write('HKZ1', 0);
  out.writeUInt32LE(raw.length, 4);
  out.writeUInt32LE(payload.length, 8);
  payload.copy(out, header);
  return out;
}

/** Accept raw segments from earlier generations without re-encoding them.
 * The caller must verify the outer artifact hash and check the grant first. */
export function loadPostings(stored: Buffer, remaining: number): Buffer {
  const length = postingSize(stored, remaining);
  if (length === stored.length) return stored;
  // @types/node's synchronous overload omits the info:true return variant.
  const result: unknown = zlib.zstdDecompressSync(stored.subarray(header), {
    maxOutputLength: length,
    // The decoded length was checked above. Avoid concatenating dozens of
    // small native output chunks, but bound a single allocation to one MiB.
    chunkSize: Math.max(64, Math.min(length + 1, 1024 * 1024)),
    params: { [c.ZSTD_d_windowLogMax]: windowLog },
    info: true,
  });
  if (
    !result ||
    typeof result !== 'object' ||
    !('buffer' in result) ||
    !Buffer.isBuffer(result.buffer) ||
    result.buffer.length !== length ||
    !('engine' in result) ||
    !result.engine ||
    typeof result.engine !== 'object' ||
    !('bytesWritten' in result.engine) ||
    result.engine.bytesWritten !== stored.length - header
  )
    throw Error('INVALID_POSTING_LENGTH');
  return transformOffsets(result.buffer, true);
}
