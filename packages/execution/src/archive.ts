import { createHash } from 'node:crypto';
import { EXECUTION_LIMITS } from '../../contracts/src/execution.js';
import { ProjectPathSchema, type ProjectEntry } from '../../contracts/src/project.js';

const BLOCK = 512;
const hash = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
function octal(header: Buffer, start: number, length: number, value: number): void {
  const text = value.toString(8).padStart(length - 1, '0');
  if (text.length >= length) throw new Error('TAR_NUMBER_OVERFLOW');
  header.write(text, start, length - 1, 'ascii');
}
function header(name: string, size: number, kind: '0' | '5' | 'x'): Buffer {
  const bytes = Buffer.alloc(BLOCK);
  bytes.write(name, 0, 100, 'utf8');
  octal(bytes, 100, 8, kind === '5' ? 0o755 : 0o644);
  octal(bytes, 108, 8, 1000);
  octal(bytes, 116, 8, 1000);
  octal(bytes, 124, 12, size);
  octal(bytes, 136, 12, 0);
  bytes.fill(32, 148, 156);
  bytes.write(kind, 156);
  bytes.write('ustar\0', 257);
  bytes.write('00', 263);
  octal(
    bytes,
    148,
    7,
    bytes.reduce((n, b) => n + b, 0),
  );
  bytes[155] = 32;
  return bytes;
}
function paxPath(path: string): Buffer {
  const payload = ` path=${path}\n`;
  let length = Buffer.byteLength(payload) + 1;
  while (String(length).length + Buffer.byteLength(payload) !== length)
    length = String(length).length + Buffer.byteLength(payload);
  return Buffer.from(`${length}${payload}`);
}
function record(name: string, content: Buffer, kind: '0' | '5'): Buffer[] {
  const records: Buffer[] = [];
  if (Buffer.byteLength(name) > 100) {
    const pax = paxPath(name);
    records.push(
      header('PaxHeader', pax.length, 'x'),
      pax,
      Buffer.alloc((BLOCK - (pax.length % BLOCK)) % BLOCK),
    );
  }
  records.push(
    header(Buffer.byteLength(name) > 100 ? 'PaxFile' : name, content.length, kind),
    content,
    Buffer.alloc((BLOCK - (content.length % BLOCK)) % BLOCK),
  );
  return records;
}
/** Only validated immutable regular files are encoded. No host directory is traversed. */
export function createInputArchive(
  entries: ProjectEntry[],
  read: (hash: string) => Buffer,
): Buffer {
  const dirs = new Set<string>();
  for (const entry of entries) {
    ProjectPathSchema.parse(entry.path);
    const pieces = entry.path.split('/');
    for (let i = 1; i < pieces.length; i++) dirs.add(pieces.slice(0, i).join('/'));
  }
  const chunks = record('.', Buffer.alloc(0), '5');
  for (const dir of [...dirs].sort()) chunks.push(...record(`${dir}/`, Buffer.alloc(0), '5'));
  for (const entry of entries) {
    const content = read(entry.artifactHash);
    if (content.length !== entry.size || hash(content) !== entry.artifactHash)
      throw new Error('INPUT_CONTENT_MISMATCH');
    chunks.push(...record(entry.path, content, '0'));
  }
  chunks.push(Buffer.alloc(BLOCK * 2));
  const size = chunks.reduce((n, b) => n + b.length, 0);
  if (size > EXECUTION_LIMITS.archiveBytes) throw new Error('INPUT_ARCHIVE_LIMIT');
  return Buffer.concat(chunks, size);
}
function field(bytes: Buffer, start: number, size: number): string {
  const range = bytes.subarray(start, start + size);
  const end = range.indexOf(0);
  return new TextDecoder('utf-8', { fatal: true }).decode(end < 0 ? range : range.subarray(0, end));
}
function number(bytes: Buffer, start: number, size: number): number {
  const text = field(bytes, start, size).trim();
  if (!/^[0-7]+$/.test(text)) throw new Error('INVALID_TAR_NUMBER');
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value)) throw new Error('INVALID_TAR_NUMBER');
  return value;
}
function pax(bytes: Buffer): Record<string, string> {
  let offset = 0;
  const result: Record<string, string> = {};
  while (offset < bytes.length) {
    const space = bytes.indexOf(32, offset);
    if (space < 0) throw new Error('INVALID_PAX');
    const lengthText = bytes.subarray(offset, space).toString('ascii');
    if (!/^[1-9][0-9]*$/.test(lengthText)) throw new Error('INVALID_PAX');
    const length = Number(lengthText);
    if (
      length < space - offset + 4 ||
      offset + length > bytes.length ||
      bytes[offset + length - 1] !== 10
    )
      throw new Error('INVALID_PAX');
    const item = new TextDecoder('utf-8', { fatal: true }).decode(
      bytes.subarray(space + 1, offset + length - 1),
    );
    const equals = item.indexOf('=');
    const key = item.slice(0, equals),
      value = item.slice(equals + 1);
    if (!['path', 'mtime', 'atime', 'ctime'].includes(key) || Object.hasOwn(result, key))
      throw new Error('UNSUPPORTED_PAX');
    result[key] = value;
    offset += length;
  }
  return result;
}
/** Read-back validation only: never extracts daemon-controlled archive onto the host. */
export function verifyInputArchive(bytes: Buffer, entries: ProjectEntry[], root = 'input'): void {
  if (bytes.length > EXECUTION_LIMITS.archiveBytes || bytes.length % BLOCK !== 0)
    throw new Error('INVALID_TAR_SIZE');
  const expected = new Map(entries.map((e) => [e.path, e]));
  const expectedDirs = new Set<string>(['']);
  for (const e of entries) {
    const parts = e.path.split('/');
    for (let i = 1; i < parts.length; i++) expectedDirs.add(parts.slice(0, i).join('/'));
  }
  const seen = new Set<string>();
  let offset = 0;
  let pending: Record<string, string> | null = null;
  while (offset + BLOCK <= bytes.length) {
    const block = bytes.subarray(offset, offset + BLOCK);
    if (block.every((b) => b === 0)) {
      if (
        pending ||
        bytes.length - offset < BLOCK * 2 ||
        !bytes.subarray(offset).every((b) => b === 0)
      )
        throw new Error('INVALID_TAR_END');
      if ([...expected.keys()].some((p) => !seen.has(`f:${p}`)))
        throw new Error('MISSING_INPUT_FILE');
      return;
    }
    const checksum = number(block, 148, 8);
    const actual = block.reduce((n, b, i) => n + (i >= 148 && i < 156 ? 32 : b), 0);
    if (checksum !== actual) throw new Error('INVALID_TAR_CHECKSUM');
    const size = number(block, 124, 12);
    const end = offset + BLOCK + size;
    if (end > bytes.length) throw new Error('INVALID_TAR_LENGTH');
    const body = bytes.subarray(offset + BLOCK, end);
    const kind = String.fromCharCode(block[156]!);
    const prefix = field(block, 345, 155);
    let path = pending?.path ?? `${prefix ? `${prefix}/` : ''}${field(block, 0, 100)}`;
    offset += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    if (kind === 'x') {
      if (pending || size > 16384) throw new Error('INVALID_PAX');
      pending = pax(body);
      continue;
    }
    pending = null;
    if (kind !== '0' && kind !== '\0' && kind !== '5') throw new Error('UNSAFE_TAR_ENTRY');
    if (field(block, 157, 100)) throw new Error('UNSAFE_TAR_LINK');
    path = path.endsWith('/') ? path.slice(0, -1) : path;
    if (path === root || path === '.') path = '';
    else if (path.startsWith(`${root}/`)) path = path.slice(root.length + 1);
    else if (root !== '.') throw new Error('INVALID_TAR_ROOT');
    if (path) ProjectPathSchema.parse(path);
    const key = `${kind === '5' ? 'd' : 'f'}:${path}`;
    if (seen.has(key)) throw new Error('DUPLICATE_TAR_ENTRY');
    seen.add(key);
    if (kind === '5') {
      if (size !== 0 || !expectedDirs.has(path)) throw new Error('UNEXPECTED_TAR_DIRECTORY');
    } else {
      const entry = expected.get(path);
      if (!entry || size !== entry.size || hash(body) !== entry.artifactHash)
        throw new Error('INPUT_CONTENT_MISMATCH');
    }
  }
  throw new Error('MISSING_TAR_END');
}
