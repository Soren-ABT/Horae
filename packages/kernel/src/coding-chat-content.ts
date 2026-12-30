import { createHash } from 'node:crypto';
import type { ContextSourceRef } from '../../contracts/src/context-runtime.js';
import { ProjectToolCallSchema, ProjectToolResultSchema } from '../../contracts/src/project.js';
import {
  WorkspaceToolCallSchema,
  WorkspaceToolResultSchema,
} from '../../contracts/src/workspace.js';
import { canonicalJson } from '../../contracts/src/canonical-json.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import { chatFormat, record, type Row } from './coding-chat-packets.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const key = (id: unknown, hash: unknown) => JSON.stringify([chatFormat, 'payload', id, hash]);

// A literal, contiguous byte range of the original snapshot receipt. Never
// normalize file text, move fields within it, or merge data from two tools.
function payloadRange(content: string) {
  if (!content.includes('"payload":{')) return;
  let body: unknown;
  try {
    body = JSON.parse(content);
  } catch {
    return;
  }
  if (!record(body) || !record(body.payload) || JSON.stringify(body) !== content) return;
  const text = JSON.stringify(body.payload);
  const field = '"payload":';
  const start = content.indexOf(field + text);
  if (start < 0) return;
  return { body, text, offsetBytes: Buffer.byteLength(content.slice(0, start + field.length)) };
}

// Project tools read the immutable manifest already named by the first packet.
// Preserve the complete payload and the file digest. Only the scoped sequence
// below can point to a previous, literal pair of workspace identifiers.
function checkedSnapshot(row: Row, args: unknown, refs?: Set<string>) {
  const workspace = row.name === 'workspace.read' || row.name === 'workspace.list';
  if (
    (!workspace && row.name !== 'project.list' && row.name !== 'project.read') ||
    row.status !== 'OK' ||
    typeof row.content !== 'string' ||
    (workspace
      ? typeof row.workspaceId !== 'string' || row.resultRevisionHash !== row.revisionHash
      : row.workspaceId !== undefined ||
        row.revisionHash !== undefined ||
        row.resultRevisionHash !== undefined) ||
    row.authority !== 'untrusted-source-evidence' ||
    row.recalled !== false ||
    'contentReference' in row ||
    sha(row.content) !== row.resultArtifactHash
  )
    return;
  const source = payloadRange(row.content);
  if (!source) return;
  const observed = (workspace ? WorkspaceToolResultSchema : ProjectToolResultSchema).safeParse(
    source.body,
  );
  const call = (workspace ? WorkspaceToolCallSchema : ProjectToolCallSchema).safeParse({
    name: row.name,
    arguments: args,
  });
  if (!observed.success || !call.success) return;
  if (
    workspace &&
    (source.body.workspaceId !== row.workspaceId ||
      source.body.revisionHash !== row.revisionHash ||
      canonicalJson(source.body) !== row.content)
  )
    return;
  const {
    snapshotId,
    manifestHash,
    status,
    payload,
    sourceRefs,
    truncated,
    nextCursor,
    nextOffsetBytes,
    scannedBytes,
  } = observed.data;
  if (
    status !== 'OK' ||
    truncated ||
    nextCursor !== null ||
    nextOffsetBytes !== null ||
    snapshotId !== row.snapshotId ||
    manifestHash !== row.manifestHash
  )
    return;
  if (
    payload.kind === 'list' &&
    (call.data.name === 'project.list' || call.data.name === 'workspace.list')
  ) {
    if (
      scannedBytes !== 0 ||
      call.data.arguments.cursor !== 0 ||
      payload.entries.length > call.data.arguments.limit ||
      payload.entries.length !== sourceRefs.length ||
      payload.entries.some((entry, i) => {
        const ref = sourceRefs[i]!;
        return (
          entry.path !== ref.path ||
          entry.artifactHash !== ref.artifactHash ||
          ref.lengthBytes !== undefined ||
          ref.offsetBytes !== undefined
        );
      })
    )
      return;
  } else if (
    payload.kind === 'read' &&
    (call.data.name === 'project.read' || call.data.name === 'workspace.read')
  ) {
    const ref = sourceRefs[0];
    const { path, offsetBytes, maxBytes } = call.data.arguments;
    if (
      !ref ||
      sourceRefs.length !== 1 ||
      path !== payload.path ||
      ref.path !== path ||
      offsetBytes !== 0 ||
      payload.offsetBytes !== 0 ||
      ref.offsetBytes !== 0 ||
      payload.bytesRead !== Buffer.byteLength(payload.text) ||
      payload.bytesRead > maxBytes ||
      payload.bytesRead !== scannedBytes ||
      payload.bytesRead !== ref.lengthBytes ||
      sha(payload.text) !== ref.artifactHash
    )
      return;
  } else return;
  refs?.add(key(row.requestId, row.resultArtifactHash));
  return {
    status,
    ...(workspace && { manifestHash, revisionHash: row.revisionHash }),
    payload: source.body.payload,
    ...(payload.kind === 'read' && { sourceRefs: source.body.sourceRefs }),
    truncated,
  };
}

export function snapshotContent(row: Row, args: unknown, refs?: Set<string>) {
  const data = checkedSnapshot(row, args, refs);
  return data && JSON.stringify(data);
}

// A verified whole-file read has one path, byte range and file digest.
// Keep the digest at sourceRefs[0].artifactHash for edit and recovery callers.
// The literal payload supplies path, offsetBytes and bytesRead in this same
// result. Old range markers and explicit bounds must still match byte for byte.
function renderSnapshot(data: Row, issued?: string) {
  const payload = data.payload;
  const ref =
    Array.isArray(data.sourceRefs) && data.sourceRefs.length === 1 ? data.sourceRefs[0] : undefined;
  if (
    record(payload) &&
    payload.kind === 'read' &&
    record(ref) &&
    Object.keys(ref).length === 4 &&
    ref.path === payload.path &&
    ref.offsetBytes === payload.offsetBytes &&
    ref.lengthBytes === payload.bytesRead
  ) {
    const artifactHash = ref.artifactHash;
    const compact = JSON.stringify({ ...data, sourceRefs: [{ artifactHash }] });
    if (issued === undefined || issued === compact) return compact;
    const previous = JSON.stringify({
      ...data,
      sourceRefs: [{ artifactHash, pathAndRangeFrom: 'payload' }],
    });
    if (issued === previous) return previous;
  }
  return JSON.stringify(data);
}

// One anchor per committed revision. Only complete reads and listings
// validated above may establish a new anchor. Neither a sameAs receipt nor
// a write pin can do so. The decoder recomputes the only legal target and
// also accepts the older literal envelope, without following any user text.
export function snapshotSequence(
  start: Row,
  scope: Row,
  fullRevision: boolean,
  refs?: Set<string>,
) {
  type Anchor = { revisionHash: unknown; manifestHash: unknown; index: number; requestId?: string };
  let anchor: Anchor | undefined = {
    revisionHash: start.revisionHash,
    manifestHash: start.manifestHash,
    index: -1,
  };
  return {
    advance() {
      anchor = undefined;
    },
    render(row: Row, args: unknown, index: number, issued?: string) {
      const data = checkedSnapshot(row, args, refs);
      if (!data) return;
      const { manifestHash, revisionHash, ...rest } = data;
      const chat = scope.mode === 'coding' && !scope.scopeId && record(scope.rootAuthority);
      const encode = (value: Row) => (chat ? renderSnapshot(value, issued) : JSON.stringify(value));
      if (
        !fullRevision &&
        manifestHash &&
        revisionHash &&
        Number.isSafeInteger(index) &&
        index >= 0 &&
        typeof row.requestId === 'string' &&
        row.requestId &&
        row.workspaceId === start.id &&
        row.snapshotId === start.snapshotId &&
        row.authorizationVersion === start.authorizationVersion &&
        row.inputVersion === scope.inputVersion &&
        row.contractVersion === scope.contractVersion
      ) {
        if (!anchor) {
          // While decoding, a valid snapshot in the private ledger could
          // have been sent as sameAs. It then disclosed no head of its own.
          const literal = encode(data);
          if (issued !== undefined && issued !== literal) return;
          anchor = { manifestHash, revisionHash, index, requestId: row.requestId };
          return literal;
        } else if (
          anchor.index < index &&
          anchor.requestId !== row.requestId &&
          anchor.manifestHash === manifestHash &&
          anchor.revisionHash === revisionHash
        ) {
          // A new head must first appear as two literal digests. Only a
          // later read of that very revision can point back to its index.
          // Keep the initial workspaceAccess link and old issued forms.
          if (chat && anchor.index >= 0) {
            const short = renderSnapshot({ ...rest, headFrom: anchor.index });
            if (issued === undefined || issued === short) return short;
          }
          const manifestHashAndRevisionHashFrom =
            anchor.index < 0 ? 'workspaceAccess' : 'projectToolObservations[' + anchor.index + ']';
          const shared = encode({ ...rest, manifestHashAndRevisionHashFrom });
          if (issued === undefined || issued === shared) return shared;
        }
      }
      return encode(data);
    },
  };
}

// The immutable input view keeps the original envelope for replay. The
// disclosure view records exactly the payload range seen by the model.
export function snapshotDisclosure(
  source: ContextSourceRef,
  refs: ReadonlySet<string>,
  artifacts?: Pick<ArtifactStore, 'read' | 'put'>,
): ContextSourceRef | undefined {
  if (
    source.kind !== 'tool' ||
    source.exposure !== 'CONTENT' ||
    source.contentHash !== source.artifactHash ||
    !refs.has(key(source.id, source.artifactHash))
  )
    return;
  const content = artifacts?.read(source.artifactHash).toString('utf8');
  const literal =
    content && sha(content) === source.artifactHash ? payloadRange(content) : undefined;
  if (!literal || !artifacts) throw new Error('CODING_PAYLOAD_MISMATCH');
  return {
    ...source,
    offsetBytes: literal.offsetBytes,
    lengthBytes: Buffer.byteLength(literal.text),
    contentHash: artifacts.put(literal.text).hash,
  };
}
