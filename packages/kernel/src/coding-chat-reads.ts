import { WorkspaceToolCallSchema } from '../../contracts/src/workspace.js';
import { completeFilePayload } from './coding-checkpoint.js';
import type { Row } from './coding-chat-packets.js';

// Bound to a single transcript, in tool-result order. The first eligible
// output is always literal. Never follow a reference to another reference.
export function identicalReads(
  anchors?: Map<number, number>,
  literalRead?: (row: Row, file: { path: string; text: string }) => void,
) {
  const literal = new Map<string, { row: Row; index: number }>();
  return (row: Row, index: number, args: unknown) => {
    if (
      row.name !== 'workspace.read' ||
      row.status !== 'OK' ||
      row.recalled !== false ||
      'contentReference' in row ||
      typeof row.resultArtifactHash !== 'string' ||
      row.resultRevisionHash !== row.revisionHash ||
      typeof row.revisionHash !== 'string' ||
      typeof row.workspaceId !== 'string' ||
      typeof row.requestId !== 'string' ||
      !row.requestId ||
      row.authority !== 'untrusted-source-evidence'
    )
      return;
    const read = WorkspaceToolCallSchema.safeParse({ name: row.name, arguments: args });
    if (!read.success || read.data.name !== 'workspace.read') return;
    const { path, offsetBytes, maxBytes } = read.data.arguments;
    const file = completeFilePayload(row);
    if (!file || offsetBytes !== 0 || path !== file.path || Buffer.byteLength(file.text) > maxBytes)
      return;
    const anchor = literal.get(row.resultArtifactHash);
    if (!anchor) {
      literalRead?.(row, file);
      literal.set(row.resultArtifactHash, { row, index });
      return;
    }
    const old = anchor.row;
    if (
      anchor.index >= index ||
      old.requestId === row.requestId ||
      old.content !== row.content ||
      old.workspaceId !== row.workspaceId ||
      old.revisionHash !== row.revisionHash ||
      old.manifestHash !== row.manifestHash ||
      old.snapshotId !== row.snapshotId ||
      old.inputVersion !== row.inputVersion ||
      old.contractVersion !== row.contractVersion ||
      old.authorizationVersion !== row.authorizationVersion
    )
      return;
    // Only the transport that actually substitutes a result may retarget
    // a recovery index. Never parse a pointer supplied in file content.
    anchors?.set(index, anchor.index);
    return JSON.stringify({
      status: 'OK',
      sameAs: 'projectToolObservations[' + anchor.index + ']',
    });
  };
}
