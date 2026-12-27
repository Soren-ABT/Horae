import type { ProjectManifest } from '../../contracts/src/project.js';
import type { WorkspaceChange, WorkspaceRevision } from '../../contracts/src/workspace.js';
import { projectPathExclusion } from '../../projects/src/index.js';

export function assertWorkspaceAncestor(
  head: WorkspaceRevision,
  target: WorkspaceRevision,
  targetHash: string,
  read: (hash: string) => WorkspaceRevision,
): void {
  const reject = () => new Error('WORKSPACE_REVERT_NOT_ANCESTOR');
  if (target.sequence >= head.sequence) throw reject();
  let current = head;
  while (current.parentRevisionHash) {
    const hash = current.parentRevisionHash;
    const parent = read(hash);
    if (parent.sequence + 1 !== current.sequence || parent.workspaceId !== head.workspaceId)
      throw reject();
    if (parent.sequence === target.sequence) {
      if (hash !== targetHash) throw reject();
      return;
    }
    current = parent;
  }
  throw reject();
}

export function namespace(manifest: ProjectManifest): void {
  const paths = new Set(manifest.entries.map((entry) => entry.path.toLowerCase()));
  const spelling = new Map<string, string>();
  for (const entry of manifest.entries) {
    if (projectPathExclusion(entry.path)) throw new Error('WORKSPACE_EXCLUDED_PATH');
    const segments = entry.path.toLowerCase().split('/');
    for (let i = 1; i < segments.length; i++)
      if (paths.has(segments.slice(0, i).join('/'))) throw new Error('WORKSPACE_PATH_COLLISION');
    const original = entry.path.split('/');
    for (let i = 1; i <= original.length; i++) {
      const path = original.slice(0, i).join('/'),
        lower = path.toLowerCase();
      if (spelling.has(lower) && spelling.get(lower) !== path)
        throw new Error('WORKSPACE_PATH_COLLISION');
      spelling.set(lower, path);
    }
  }
}
export function diff(before: ProjectManifest, after: ProjectManifest): WorkspaceChange[] {
  // Both validated snapshots have strictly increasing paths. Merging them
  // preserves change order without building or sorting a union of file names.
  const changes: WorkspaceChange[] = [];
  let i = 0,
    j = 0;
  while (i < before.entries.length || j < after.entries.length) {
    const a = before.entries[i],
      b = after.entries[j];
    if (a && (!b || a.path < b.path)) {
      changes.push({ path: a.path, beforeHash: a.artifactHash, afterHash: null });
      i++;
    } else if (b && (!a || b.path < a.path)) {
      changes.push({ path: b.path, beforeHash: null, afterHash: b.artifactHash });
      j++;
    } else {
      if (a!.artifactHash !== b!.artifactHash)
        changes.push({ path: a!.path, beforeHash: a!.artifactHash, afterHash: b!.artifactHash });
      i++;
      j++;
    }
  }
  return changes;
}
export function text(bytes: Uint8Array): string {
  const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (value.includes('\0')) throw new Error('WORKSPACE_BINARY_TEXT');
  return value;
}
/** Normalize only the supplied text. The old bytes of an append stay intact, even for mixed EOLs. */
export function styledText(value: string, previousText: string): string {
  if (value.charCodeAt(0) === 0xfeff) value = value.slice(1);
  const crlf = previousText.includes('\r\n') && !/[^\r]\n/.test(previousText);
  value = value.replace(/\r\n/g, '\n');
  return crlf ? value.replace(/\n/g, '\r\n') : value;
}
/** Preserve the original BOM and dominant line ending before hashing edited bytes. */
export function preserveFileStyle(next: Buffer, previous: Buffer): Buffer {
  const original = previous.toString('utf8');
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
  return Buffer.from(bom + styledText(next.toString('utf8'), original), 'utf8');
}
