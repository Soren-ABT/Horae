import { lstatSync } from 'node:fs';
import { setTimeout } from 'node:timers';
import {
  PROJECT_LIMITS,
  projectReadWindowBytes,
  type ProjectEntry,
} from '../../contracts/src/project.js';
import type { ArtifactStore } from '../../storage/src/artifacts.js';

// Eight verified artifacts per executor, each bounded to one project file.
// Never cache live paths, authorization, manifests, failures or unverified ranges.
const files = new Map<string, { identity: string; content: Buffer; expiry: NodeJS.Timeout }>();
const maxFiles = 8;
const lifetime = 30_000;

function forget(key: string) {
  const file = files.get(key);
  if (!file) return;
  clearTimeout(file.expiry);
  files.delete(key);
}

/** Metadata invalidates a cached copy; it can never authenticate new bytes. */
function identity(path: string) {
  const info = lstatSync(path, { bigint: true });
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('UNSAFE_ARTIFACT');
  return [
    info.dev,
    info.ino,
    info.size,
    info.birthtimeNs,
    info.mtimeNs,
    info.ctimeNs,
    info.nlink,
  ].join(':');
}

export function decode(bytes: Uint8Array): string {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (text.includes('\0')) throw new Error('BINARY_OR_INVALID_UTF8');
  return text;
}

/** The caller has already resolved the path in its own verified manifest.
 * A cold read verifies the entire immutable artifact. A warm read copies only
 * the requested window plus at most one byte for UTF-8 boundary checks.
 * No open/check/reopen sequence can supply unauthenticated file bytes. */
export function verifiedPage(
  store: ArtifactStore,
  entry: ProjectEntry,
  { offsetBytes, maxBytes }: { offsetBytes: number; maxBytes: number },
) {
  const key = store.pathFor(entry.artifactHash);
  const stamp = identity(key);
  const cached = files.get(key);
  const end = offsetBytes + projectReadWindowBytes(entry.size, { offsetBytes, maxBytes });
  // Offset zero starts a new traversal and always verifies its source afresh.
  if (offsetBytes > 0 && cached && cached.identity === stamp) {
    if (cached.content.length !== entry.size) throw new Error('PROJECT_ENTRY_SIZE_MISMATCH');
    const window = Buffer.from(cached.content.subarray(offsetBytes, end));
    return { window, scannedBytes: window.length };
  }
  forget(key);
  const content = store.read(entry.artifactHash, PROJECT_LIMITS.fileBytes);
  if (content.length !== entry.size) throw new Error('PROJECT_ENTRY_SIZE_MISMATCH');
  decode(content);
  if (entry.size > maxBytes && stamp === identity(key)) {
    if (files.size >= maxFiles) forget(files.keys().next().value!);
    files.set(key, {
      identity: stamp,
      content,
      expiry: setTimeout(() => forget(key), lifetime).unref(),
    });
  }
  return { window: Buffer.from(content.subarray(offsetBytes, end)), scannedBytes: content.length };
}
