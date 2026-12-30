import { posix } from 'node:path';
import { createHash } from 'node:crypto';
import { PROJECT_LIMITS } from '../../contracts/src/project.js';
import { WorkspaceToolResultSchema } from '../../contracts/src/workspace.js';
import { canonicalJson } from '../../contracts/src/canonical-json.js';
type Row = Record<string, unknown>;

// These names can only block an ambiguous TypeScript link. A page, listing
// or search match never supplies file bytes, export names or edit evidence.
export function alternatePaths(row: Row, edit: Row, ws: Row): string[] {
  if (
    (row.name !== 'workspace.list' &&
      row.name !== 'workspace.search' &&
      row.name !== 'workspace.read') ||
    !Array.isArray(ws.allowedTools) ||
    !ws.allowedTools.includes(row.name) ||
    row.currentVersion !== true ||
    row.status !== 'OK' ||
    row.recalled !== false ||
    'contentReference' in row ||
    row.authority !== 'untrusted-source-evidence' ||
    row.authorizationVersion !== ws.authorizationVersion ||
    row.inputVersion !== edit.inputVersion ||
    row.contractVersion !== edit.contractVersion ||
    row.workspaceId !== ws.id ||
    row.snapshotId !== ws.snapshotId ||
    row.manifestHash !== ws.manifestHash ||
    row.revisionHash !== ws.revisionHash ||
    row.resultRevisionHash !== ws.revisionHash ||
    typeof row.receiptArtifactHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(row.receiptArtifactHash) ||
    typeof row.content !== 'string' ||
    Buffer.byteLength(row.content) > PROJECT_LIMITS.resultBytes ||
    createHash('sha256').update(row.content).digest('hex') !== row.resultArtifactHash
  )
    return [];
  try {
    const parsed = WorkspaceToolResultSchema.safeParse(JSON.parse(row.content));
    if (!parsed.success) return [];
    const value = parsed.data;
    if (
      canonicalJson(value) !== row.content ||
      value.status !== 'OK' ||
      value.workspaceId !== ws.id ||
      value.snapshotId !== ws.snapshotId ||
      value.manifestHash !== ws.manifestHash ||
      value.revisionHash !== ws.revisionHash ||
      row.name !== 'workspace.' + value.payload.kind
    )
      return [];
    const {
      sourceRefs: refs,
      payload,
      scannedBytes,
      truncated,
      nextOffsetBytes,
      nextCursor,
    } = value;
    if (payload.kind === 'read') {
      const { offsetBytes, bytesRead, path, text } = payload;
      const ref = refs[0];
      if (
        !ref ||
        refs.length !== 1 ||
        ref.path !== path ||
        ref.offsetBytes !== offsetBytes ||
        ref.lengthBytes !== bytesRead ||
        nextCursor !== null ||
        nextOffsetBytes !== (truncated ? offsetBytes + bytesRead : null) ||
        (!offsetBytes && !truncated) ||
        bytesRead !== Buffer.byteLength(text) ||
        /[\0\p{Surrogate}]/u.test(text) ||
        scannedBytes < bytesRead ||
        (!offsetBytes && scannedBytes <= bytesRead)
      )
        return [];
      return [path];
    }
    if (
      nextOffsetBytes !== null ||
      truncated !== (nextCursor !== null) ||
      (nextCursor !== null && nextCursor < refs.length)
    )
      return [];
    const items =
      payload.kind === 'list' && scannedBytes === 0
        ? payload.entries
        : payload.kind === 'search'
          ? payload.matches
          : undefined;
    if (
      !items ||
      items.length !== refs.length ||
      items.some((e, i) => {
        const ref = refs[i]!;
        return (
          e.path !== ref.path ||
          e.artifactHash !== ref.artifactHash ||
          ref.offsetBytes !== undefined ||
          ref.lengthBytes !== undefined
        );
      })
    )
      return [];
    return items.map((e) => e.path);
  } catch {
    return [];
  }
}

// Additional project directories appear under virtual root-N prefixes.
// Their relative positions on disk are unknown. Resolve inside the current
// virtual root and abstain when the import could cross a physical boundary.
export function relativeSource(caller: string, spec: string, projectDirectory: boolean) {
  // URL resolution keeps empty segments until dot segments have been
  // processed. posix.join would erase them too early, e.g. a//../b.mjs.
  if (
    !/^\.\.?\//.test(spec) ||
    spec.includes('//') ||
    /[?#%\\\t\n\r]|[\x00-\x20]$/.test(spec) ||
    /\/\.{0,2}$/.test(spec)
  )
    return;
  const root = /^root-[1-9]\d*\//;
  const prefix = projectDirectory ? (root.exec(caller)?.[0] ?? '') : '';
  const local = posix.join(posix.dirname(caller.slice(prefix.length)), spec);
  if (
    local === '..' ||
    local.startsWith('../') ||
    posix.isAbsolute(local) ||
    (projectDirectory && !prefix && root.test(local))
  )
    return;
  const target = prefix + local;
  if (target !== caller) return target;
}
