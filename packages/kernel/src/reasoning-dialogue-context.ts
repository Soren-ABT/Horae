import { dialogueInstructions } from './reasoning-dialogue-prompts.js';
import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import type { AttachmentAssociation } from '../../contracts/src/attachments.js';
import type { HistoryImportReport } from '../../contracts/src/history-import.js';
import type { KnowledgeBinding } from '../../contracts/src/knowledge.js';
import type { DialogueRecall } from '../../contracts/src/reasoning-dialogue.js';
import type {
  UserMessageRecord,
  UserProjectGrant,
  UserTaskRoot,
  UserToolRequest,
  UserWorkspace,
} from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { readContextRange } from './context-candidates.js';
import { KnowledgeAuthority } from './knowledge-state.js';
import { orderedScopeToolResults } from './scope-tool-history.js';
import { findToolVeto } from './tool-rule-matching.js';
import { toolRuleView } from './tool-rule-state.js';
import { currentScope, type ToolDisclosable } from './reasoning-dialogue-history.js';
import {
  describeDialogueImage,
  type DialogueImagePage,
  type DialogueUnavailablePage,
} from './reasoning-dialogue-media.js';

export { freezeDialogueHistory } from './reasoning-dialogue-history.js';

const INDEX_PAGE_SIZE = 12;
const hashText = (value: string) => createHash('sha256').update(value).digest('hex');

export interface DialogueHistoryEntry {
  id: string;
  kind: 'message' | 'tool' | 'attachment' | 'report' | 'material' | 'scope';
  artifactHash: string | null;
  label: string;
  sequence: number | null;
  role?: UserMessageRecord['role'];
  associationId?: string;
  originalArtifactHash?: string;
  knowledge?: { binding: KnowledgeBinding; documentId: string };
  scopedToolId?: string;
}

export interface DialogueHistorySnapshot {
  version: 1;
  taskId: string;
  authorizationVersion: number;
  ruleFingerprint: string;
  root: Pick<UserTaskRoot, 'goal' | 'hardConstraints' | 'acceptanceCriteria'>;
  entries: DialogueHistoryEntry[];
  materials: DialogueHistoryEntry[];
  project: { workspaceId?: string; snapshotId?: string; manifestHash: string } | null;
  scope?: { id: string; planId: string; epoch: number; packetHash: string };
  importGaps: Array<
    Pick<
      HistoryImportReport,
      'state' | 'omittedToolBlocks' | 'missingParents' | 'omittedAttachments'
    >
  >;
}

export interface DialogueHistoryProjection {
  root: DialogueHistorySnapshot['root'];
  total: number;
  entries: Array<
    DialogueHistoryIndexEntry & {
      content?: string;
      excerpts?: Array<{ offsetBytes: number; content: string }>;
      totalBytes?: number;
      unavailable?: boolean;
      mediaType?: 'image/jpeg';
    }
  >;
  hasMore: boolean;
  nextOffset: number | null;
  visibleSourceIds: string[];
  materialCount: number;
  importGaps: DialogueHistorySnapshot['importGaps'];
}

type DialogueHistoryIndexEntry = Omit<
  DialogueHistoryEntry,
  'knowledge' | 'associationId' | 'scopedToolId'
>;

function indexEntry({
  knowledge: _knowledge,
  associationId: _link,
  scopedToolId: _scopedTool,
  ...entry
}: DialogueHistoryEntry): DialogueHistoryIndexEntry {
  return entry;
}

export type DialogueHistoryRead = DialogueRecall;

export type DialogueHistoryPage =
  | {
      kind: 'history';
      offset: number;
      total: number;
      nextOffset: number | null;
      entries: Array<DialogueHistoryIndexEntry & { matchOffsetBytes?: number }>;
    }
  | ({
      kind: 'source';
      id: string;
      artifactHash: string;
    } & ReturnType<typeof readContextRange>)
  | DialogueImagePage
  | DialogueUnavailablePage;

export function assertLiveSnapshot(store: Store, task: Task, snapshot: DialogueHistorySnapshot) {
  const current = store.getRecord<Task>('task', task.id) ?? task;
  if (
    snapshot.version !== 1 ||
    snapshot.taskId !== task.id ||
    snapshot.authorizationVersion !== current.authorizationVersion ||
    task.authorizationVersion !== current.authorizationVersion ||
    current.status === 'CANCELLED'
  )
    throw new HoraeError('REASONING_HISTORY_STALE', 'The shared history authorization has changed');
  if (snapshot.ruleFingerprint !== toolRuleView(store, task.id).fingerprint)
    throw new HoraeError(
      'REASONING_HISTORY_STALE',
      'The earlier sources are no longer currently authorized under the same tool rules',
    );
  if (snapshot.scope) {
    const scope = currentScope(store, current, snapshot.scope.id);
    if (
      scope.planId !== snapshot.scope.planId ||
      scope.epoch !== snapshot.scope.epoch ||
      scope.packetArtifactHash !== snapshot.scope.packetHash
    )
      throw new HoraeError('REASONING_HISTORY_STALE', 'The original work package changed');
  }
}

export function createSourceAccess(
  store: Store,
  artifacts: ArtifactStore,
  task: Task,
  snapshot: DialogueHistorySnapshot,
  disclosable?: ToolDisclosable,
) {
  const rules = toolRuleView(store, task.id);
  const workspace = store.getRecord<UserWorkspace>('user-workspace', task.id);
  const grant = store.getRecord<UserProjectGrant>('user-project-grant', task.id);
  const projectTool = snapshot.project?.workspaceId ? 'workspace' : 'project';
  const projectAccess = snapshot.project?.workspaceId
    ? task.allowedCapabilities.includes('workspace.read') &&
      workspace?.state === 'ACTIVE' &&
      workspace.authorizationVersion === task.authorizationVersion &&
      workspace.id === snapshot.project.workspaceId
    : task.allowedCapabilities.includes('project.read') &&
      grant?.state === 'ACTIVE' &&
      grant.authorizationVersion === task.authorizationVersion &&
      grant.snapshotId === snapshot.project?.snapshotId &&
      grant.manifestHash === snapshot.project?.manifestHash;
  let bindings: KnowledgeBinding[] | undefined;
  let scopeTools: ReturnType<typeof orderedScopeToolResults> | undefined;
  const toolAccess = (name: string, path: string, pathPrefix = false) =>
    task.allowedCapabilities.includes(name) &&
    !findToolVeto(rules, { name, arguments: pathPrefix ? { pathPrefix: path } : { path } });
  return (entry: DialogueHistoryEntry, operation: 'read' | 'list' | 'search' = 'read') => {
    if (!entry.artifactHash) return false;
    if (entry.scopedToolId) {
      if (!snapshot.scope) return false;
      scopeTools ??= orderedScopeToolResults(store, snapshot.scope.id);
      const result = scopeTools.find((tool) => tool.resultId === entry.scopedToolId);
      if (
        !result ||
        result.artifactHash !== entry.artifactHash ||
        (result.call &&
          (!task.allowedCapabilities.includes(result.call.name) ||
            findToolVeto(rules, result.call)))
      )
        return false;
      if (
        result.knowledge &&
        !new KnowledgeAuthority(store, artifacts).bindingAuthorized(task.id, result.knowledge)
      )
        return false;
    }
    if (entry.knowledge) {
      if (!toolAccess('knowledge.read', entry.label)) return false;
      if (operation === 'search' && !toolAccess('knowledge.search', entry.label, true))
        return false;
      const link = entry.associationId
        ? store.getRecord<AttachmentAssociation>('task-attachment', entry.associationId)
        : undefined;
      if (entry.associationId && link?.state !== 'ACTIVE') return false;
      bindings ??= new KnowledgeAuthority(store, artifacts).authorizedBindings(task.id);
      const { binding, documentId } = entry.knowledge;
      return bindings.some(
        (current) =>
          current.collectionId === binding.collectionId &&
          current.generationHash === binding.generationHash &&
          current.catalogHash === binding.catalogHash &&
          (!current.documentIds || current.documentIds.includes(documentId)),
      );
    }
    if (entry.kind === 'material')
      return (
        projectAccess &&
        toolAccess(projectTool + '.read', entry.label) &&
        (operation === 'read' || toolAccess(projectTool + '.' + operation, entry.label, true))
      );
    if (entry.kind === 'tool') {
      const request = store.getRecord<UserToolRequest>('user-tool-request', entry.id.slice(5));
      return (
        request?.resultArtifactHash === entry.artifactHash &&
        !findToolVeto(rules, request.call) &&
        (disclosable?.(task, request) ?? true)
      );
    }
    return true;
  };
}

function readEntry(artifacts: ArtifactStore, hash: string): Buffer | null {
  try {
    return artifacts.read(hash);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Check an earlier reading pointer against this request's frozen grant without loading its body. */
export function dialogueReadingAccess(
  store: Store,
  artifacts: ArtifactStore,
  task: Task,
  snapshot: DialogueHistorySnapshot,
  disclosable?: ToolDisclosable,
) {
  const readable = createSourceAccess(store, artifacts, task, snapshot, disclosable);
  const entries = new Map(
    [...snapshot.entries, ...snapshot.materials].map((entry) => [entry.id, entry]),
  );
  return (id: string, hash: string | null) => {
    const entry = entries.get(id);
    return (
      !!entry &&
      entry.artifactHash === hash &&
      (hash === null ? visibleHistoryGap(entry) : readable(entry))
    );
  };
}

// An unretained import is an explicit gap in the chat, with no protected document behind it.
function visibleHistoryGap(entry: DialogueHistoryEntry) {
  return (
    entry.kind === 'attachment' &&
    !entry.artifactHash &&
    entry.id.startsWith('imported-attachment-')
  );
}

function textBody(bytes: Buffer) {
  try {
    if (bytes.includes(0)) return null;
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function dialogueHistoryIndex(snapshot: DialogueHistorySnapshot): DialogueHistoryProjection {
  return {
    root: snapshot.root,
    total: snapshot.entries.length,
    entries: [],
    hasMore: true,
    nextOffset: snapshot.entries.length ? 0 : null,
    visibleSourceIds: [],
    materialCount: snapshot.materials.length,
    importGaps: snapshot.importGaps,
  };
}

export function projectDialogueHistory(
  store: Store,
  artifacts: ArtifactStore,
  task: Task,
  snapshot: DialogueHistorySnapshot,
  maxBytes: number,
  toolDisclosable?: ToolDisclosable,
): DialogueHistoryProjection {
  assertLiveSnapshot(store, task, snapshot);
  const readable = createSourceAccess(store, artifacts, task, snapshot, toolDisclosable);
  const result = dialogueHistoryIndex(snapshot);
  const entries = snapshot.entries.filter((entry) => readable(entry) || visibleHistoryGap(entry));
  result.total = entries.length;
  result.materialCount = snapshot.materials.reduce(
    (count, entry) => count + Number(readable(entry, 'list')),
    0,
  );
  const byteLength = (value: unknown) => Buffer.byteLength(canonicalJson(value));
  let remaining = maxBytes - byteLength(result);
  if (remaining < 0)
    throw new HoraeError(
      'CONTEXT_LIMIT',
      'The dialogue question and shared history index exceed capacity',
    );
  const position = new Map(entries.map((entry, index) => [entry.id, index]));
  const newestFirst = [...entries].reverse();
  const prioritized = [
    ...newestFirst.filter((entry) => entry.id.startsWith('scope-packet-')),
    ...newestFirst.filter((entry) => entry.role === 'user'),
    ...newestFirst.filter(
      (entry) => entry.role !== 'user' && !entry.id.startsWith('scope-packet-'),
    ),
  ];
  for (const entry of prioritized) {
    const metadata = indexEntry(entry);
    // Even an index-only row costs this much. Older originals stay available by directory or id.
    if (byteLength(metadata) + 1 > remaining) continue;
    const bytes = entry.artifactHash ? readEntry(artifacts, entry.artifactHash) : null;
    const content = bytes && bytes.length <= remaining ? textBody(bytes) : null;
    const image =
      bytes && entry.artifactHash && bytes[0] === 0xff
        ? describeDialogueImage(entry.id, entry.artifactHash, bytes)
        : null;
    let projected: DialogueHistoryProjection['entries'][number] =
      content === null
        ? {
            ...metadata,
            ...(!bytes ? { unavailable: true } : {}),
            ...(image ? { mediaType: image.mimeType } : {}),
          }
        : { ...metadata, content };
    // Keep the opening and the latest qualification of long user messages individually
    // addressable. Never splice them into a single quotation, or mark the intervening text read.
    if (
      entry.role === 'user' &&
      bytes &&
      (bytes.length > remaining || byteLength(projected) + byteLength(entry.id) + 2 > remaining)
    ) {
      const size = Math.min(768, Math.floor(remaining / 8), Math.floor((bytes.length - 1) / 2));
      if (size >= 64 && !bytes.includes(0) && isUtf8(bytes)) {
        let end = size;
        let start = bytes.length - size;
        while ((bytes[end]! & 0xc0) === 0x80) end--;
        while ((bytes[start]! & 0xc0) === 0x80) start++;
        const excerpt = {
          ...metadata,
          totalBytes: bytes.length,
          excerpts: [
            { offsetBytes: 0, content: bytes.subarray(0, end).toString('utf8') },
            { offsetBytes: start, content: bytes.subarray(start).toString('utf8') },
          ],
        };
        if (byteLength(excerpt) + byteLength(entry.id) + 2 <= remaining) projected = excerpt;
      }
    }
    const shown = content !== null || !!projected.excerpts;
    const charge = byteLength(projected) + (shown ? byteLength(entry.id) + 1 : 0) + 1;
    if (charge > remaining) continue;
    remaining -= charge;
    result.entries.push(projected);
    if (shown) result.visibleSourceIds.push(entry.id);
  }
  result.entries.sort((a, b) => position.get(a.id)! - position.get(b.id)!);
  result.visibleSourceIds.sort((a, b) => position.get(a)! - position.get(b)!);
  result.hasMore =
    result.entries.length < entries.length ||
    result.entries.some((entry) => entry.content === undefined && !entry.unavailable);
  // The complete directory is pageable from zero, even when the first packet includes a prefix.
  result.nextOffset = result.hasMore ? 0 : null;
  return result;
}

export function readDialogueHistory(
  store: Store,
  artifacts: ArtifactStore,
  task: Task,
  snapshot: DialogueHistorySnapshot,
  request: DialogueHistoryRead,
  toolDisclosable?: ToolDisclosable,
): DialogueHistoryPage {
  assertLiveSnapshot(store, task, snapshot);
  const readable = createSourceAccess(store, artifacts, task, snapshot, toolDisclosable);
  const all = [...snapshot.entries, ...snapshot.materials];
  if (request.kind === 'history') {
    const query = request.query?.trim().toLowerCase();
    const matchOffsets = new Map<string, number>();
    const phrase = request.query?.trim();
    const literal = phrase && new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
    const entries = query
      ? all.filter((entry) => {
          if (!readable(entry)) return false;
          if (entry.id.toLowerCase() === query || entry.label.toLowerCase() === query) return true;
          if (readable(entry, 'list') && entry.label.toLowerCase().includes(query)) return true;
          if (!readable(entry, 'search')) return false;
          const body = entry.artifactHash && readEntry(artifacts, entry.artifactHash);
          if (!body || !literal) return false;
          const original = textBody(body);
          if (!original) return false;
          const match = literal.exec(original);
          if (!match) return false;
          matchOffsets.set(entry.id, Buffer.byteLength(original.slice(0, match.index)));
          return true;
        })
      : [
          ...snapshot.entries.filter((entry) => readable(entry) || visibleHistoryGap(entry)),
          ...snapshot.materials.filter((entry) => readable(entry, 'list')),
        ];
    const offset = request.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > entries.length)
      throw new HoraeError(
        'REASONING_HISTORY_RANGE',
        'The history page offset is outside the index',
      );
    const end = Math.min(offset + INDEX_PAGE_SIZE, entries.length);
    return {
      kind: 'history',
      offset,
      total: entries.length,
      nextOffset: end < entries.length ? end : null,
      entries: entries.slice(offset, end).map((entry) => {
        const matchOffsetBytes = matchOffsets.get(entry.id);
        return matchOffsetBytes === undefined
          ? indexEntry(entry)
          : { ...indexEntry(entry), matchOffsetBytes };
      }),
    };
  }
  const entry = all.find((item) => item.id === request.id);
  if (!entry || entry.artifactHash !== request.expectedArtifactHash || !readable(entry))
    throw new HoraeError(
      'REASONING_HISTORY_DENIED',
      'The source is outside the currently authorized history',
    );
  const bytes = readEntry(artifacts, request.expectedArtifactHash);
  if (!bytes || textBody(bytes) === null) {
    if (bytes && request.offsetBytes === 0) {
      const image = describeDialogueImage(entry.id, request.expectedArtifactHash, bytes);
      if (image) return image;
    }
    return {
      kind: 'unavailable',
      id: entry.id,
      artifactHash: request.expectedArtifactHash,
      reason: bytes ? 'UNSUPPORTED_MEDIA' : 'MISSING_ORIGINAL',
    };
  }
  const block = {
    blockId: entry.id,
    kind: entry.kind,
    label: entry.label,
    artifactHash: request.expectedArtifactHash,
    required: true,
    offsetBytes: 0,
    lengthBytes: bytes.length,
  };
  const range = readContextRange(
    artifacts,
    block,
    request.offsetBytes ?? 0,
    request.maxBytes ?? 8192,
  );
  // Buffer decoding preserves a BOM present in the authorized source bytes.
  const content = bytes
    .subarray(range.offsetBytes, range.offsetBytes + range.lengthBytes)
    .toString('utf8');
  return {
    kind: 'source',
    id: entry.id,
    artifactHash: request.expectedArtifactHash,
    ...range,
    content,
    contentHash: hashText(content),
  };
}

export * from './reasoning-dialogue-prompts.js';

type DialogueVerificationSource = Pick<
  Extract<DialogueRecall, { kind: 'source' }>,
  'id' | 'expectedArtifactHash' | 'offsetBytes' | 'maxBytes'
>;

/** A verifier sees only the submitted originals and exact object being verified. */
export function buildBlindDialogueContext(
  store: Store,
  artifacts: ArtifactStore,
  task: Task,
  snapshot: DialogueHistorySnapshot,
  input: {
    question: string;
    sources: DialogueVerificationSource[];
    target?: DialogueVerificationSource;
    outputInstruction: string;
    maxBytes: number;
  },
  toolDisclosable?: ToolDisclosable,
) {
  const catalogue = new Map(
    [...snapshot.entries, ...snapshot.materials].map((entry) => [entry.id, entry]),
  );
  const exposed = (source: DialogueVerificationSource) => {
    const entry = catalogue.get(source.id);
    return (
      entry?.role === 'assistant' ||
      entry?.kind === 'report' ||
      source.id.startsWith('scope-stage-') ||
      source.id.startsWith('scope-message-')
    );
  };
  const project = (source: DialogueVerificationSource) => {
    const page = readDialogueHistory(
      store,
      artifacts,
      task,
      snapshot,
      { kind: 'source', ...source },
      toolDisclosable,
    );
    if (page.kind !== 'source')
      throw new HoraeError(
        'REASONING_HISTORY_SOURCE_UNAVAILABLE',
        'The independent check requires readable text originals',
      );
    return { source: indexEntry(catalogue.get(source.id)!), page };
  };
  for (const source of [...input.sources, ...(input.target ? [input.target] : [])]) {
    if (!catalogue.has(source.id))
      throw new HoraeError(
        'REASONING_HISTORY_DENIED',
        'The verifier source is outside the frozen grant',
      );
  }
  if (input.sources.some(exposed))
    throw new HoraeError(
      'REASONING_BLIND_SOURCE_INVALID',
      'An earlier judgment must be bound as the exact object under verification',
    );
  const instructions = dialogueInstructions('blind', input.outputInstruction);
  const packet = canonicalJson({
    question: input.question,
    originals: input.sources.map(project),
    ...(input.target
      ? {
          target: project(input.target),
          exposedToPreviouslyPublishedJudgment: exposed(input.target),
        }
      : {}),
  });
  if (Buffer.byteLength(instructions) + Buffer.byteLength(packet) > input.maxBytes)
    throw new HoraeError('CONTEXT_LIMIT', 'The independent check cannot fit the selected evidence');
  return {
    instructions,
    packet,
    visibleSourceIds: [
      ...new Set([
        ...input.sources.map((source) => source.id),
        ...(input.target ? [input.target.id] : []),
      ]),
    ],
  };
}
