const CAPACITY = 256 * 1024;
const PAGE_BYTES = 32 * 1024;

export class PtyOutput {
  private readonly buffer = Buffer.alloc(CAPACITY);
  end = 0;

  private copy(bytes: Buffer, absolute: number) {
    const index = absolute % CAPACITY;
    const first = Math.min(bytes.length, CAPACITY - index);
    bytes.copy(this.buffer, index, 0, first);
    bytes.copy(this.buffer, 0, first);
  }

  append(chunk: string | Buffer) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    this.end += bytes.length;
    const clipped = bytes.subarray(Math.max(0, bytes.length - CAPACITY));
    this.copy(clipped, this.end - clipped.length);
  }

  page(after: number) {
    const from = Math.max(Math.min(after, this.end), this.end - CAPACITY);
    const to = Math.min(this.end, from + PAGE_BYTES);
    const length = to - from;
    const offset = from % CAPACITY;
    const first = Math.min(length, CAPACITY - offset);
    const result = Buffer.alloc(length);
    this.buffer.copy(result, 0, offset, offset + first);
    this.buffer.copy(result, first, 0, length - first);
    return { from, to, truncated: from !== after, dataBase64: result.toString('base64') };
  }
}
