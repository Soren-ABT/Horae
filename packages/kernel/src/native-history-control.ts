import { createHash } from 'node:crypto';
import { canonicalJson, type Operation } from '../../contracts/src/index.js';
import {
  WorkProposalSchema,
  type WorkProposal,
  type UserTurnRecord,
} from '../../contracts/src/user-task.js';
import type {
  NativeCompletion,
  NativeToolDeclaration,
} from '../../providers/src/native-conversation.js';
import type { Store } from '../../storage/src/index.js';
import { CONTEXT_NAVIGATION_POLICY } from './context-navigation.js';

export const NATIVE_HISTORY_FUNCTION = 'horae_recall';
type Packet = Record<string, unknown>;
type PageRequest = Pick<
  WorkProposal,
  | 'recallMessageIds'
  | 'recallToolRequestIds'
  | 'recallSources'
  | 'history'
  | 'recallKnowledge'
  | 'recallStages'
  | 'readDialogueReport'
>;
const record = (x: unknown): x is Packet =>
  x !== null && typeof x === 'object' && !Array.isArray(x);
const rows = (x: unknown): Packet[] => (Array.isArray(x) ? x.filter(record) : []);
const hash = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const id = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 160;
const offset = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** The native request uses its declared source enum. Drop only the host-generated
 * text-adapter action on the packet copy; keep literal excerpts and identities. */
export function projectNativeNavigation(packet: Packet) {
  if (record(packet.historyDigest))
    packet.historyDigest.instruction =
      'Older excerpts are separate quotes, not current instructions or verification. Confirm relevant originals using horae_recall with the listed message source.';
  if (record(packet.userHistoryWindow))
    packet.userHistoryWindow.instruction =
      'Older user messages are indexed alongside assistant work. Excerpts are separate ranges, not complete instructions. Read relevant originals with horae_recall before relying on them.';
  for (const item of [
    ...rows(packet.omittedAssistantMessages),
    ...rows(packet.omittedToolObservations),
  ]) {
    const nav = item.navigation;
    if (
      record(nav) &&
      nav.strategy === CONTEXT_NAVIGATION_POLICY &&
      record(nav.read) &&
      nav.read.kind === 'recall'
    )
      delete nav.read;
  }
}

/** The packet fixes both the original hash and the read allowance. */
function indexUserHistory(packet: Packet, items: Map<string, PageRequest>) {
  const userWindow = record(packet.userHistoryWindow) ? packet.userHistoryWindow : undefined;
  const requested = userWindow?.pageBytes;
  const pageBytes = offset(requested) && requested >= 4 && requested <= 8192 ? requested : 8192;
  const digest = record(packet.historyDigest) ? packet.historyDigest : undefined;
  // The digest can refer to an older page than the visible history directory.
  for (const entry of [...rows(userWindow?.entries), ...rows(digest?.entries)]) {
    if (!id(entry.id) || !hash(entry.artifactHash)) continue;
    items.set('message:' + entry.id, {
      recallSources: [
        {
          kind: 'message',
          id: entry.id,
          expectedArtifactHash: entry.artifactHash,
          offsetBytes: 0,
          maxBytes: pageBytes,
        },
      ],
    });
  }
  return pageBytes;
}

/** Only the next authenticated page or an actually omitted item can be requested.
 * The model supplies a selection, never a path, artifact hash, query or byte budget.
 * Reconstruct the same menu from the immutable packet when settling and replaying. */
function menu(packet: Packet) {
  const items = new Map<string, PageRequest>();
  const pageBytes = indexUserHistory(packet, items);
  for (const kind of ['message', 'tool'] as const) {
    const omitted =
      kind === 'message' ? packet.omittedAssistantMessages : packet.omittedToolObservations;
    for (const item of rows(omitted)) {
      const key = kind === 'message' ? item.id : item.requestId;
      if (!id(key) || items.has(kind + ':' + key)) continue;
      const nav = record(item.navigation) ? item.navigation : undefined;
      if (nav?.complete === true) continue;
      // A large row may have a directory identity but no preview. Its bounded
      // read is still tied to the immutable hash in this request. Older packets
      // without either hash retain the original ID-based selection.
      const expectedArtifactHash = nav?.sourceArtifactHash ?? item.artifactHash;
      items.set(
        kind + ':' + key,
        hash(expectedArtifactHash)
          ? {
              recallSources: [
                { kind, id: key, expectedArtifactHash, offsetBytes: 0, maxBytes: pageBytes },
              ],
            }
          : kind === 'message'
            ? { recallMessageIds: [key] }
            : { recallToolRequestIds: [key] },
      );
    }
  }
  const sourcePages = rows(packet.sourceRecallPages);
  for (const page of sourcePages) {
    const { kind, id: key, artifactHash, nextOffsetBytes } = page;
    if (
      (kind === 'message' || kind === 'tool' || kind === 'stage') &&
      id(key) &&
      hash(artifactHash)
    ) {
      items.delete(kind + ':' + key);
      if (offset(nextOffsetBytes))
        items.set(kind + ':' + key + ':' + nextOffsetBytes, {
          recallSources: [
            {
              kind,
              id: key,
              expectedArtifactHash: artifactHash,
              offsetBytes: nextOffsetBytes,
              maxBytes: pageBytes,
            },
          ],
        });
    }
  }
  const stagePages = rows(packet.stageRecallPages);
  // Reading a stage clears the directory cursor. Its page can still identify
  // an authorized original outside the new directory window.
  const stages = [
    ...rows(packet.stageHistory),
    ...stagePages.map((page) => page.source).filter(record),
  ];
  for (const stage of stages) {
    if (stage.recallEligibility !== 'AUTHORIZED' || !id(stage.id) || !hash(stage.artifactHash))
      continue;
    if (sourcePages.some((p) => p.kind === 'stage' && p.id === stage.id)) continue;
    const page = stagePages.find(
      (p) =>
        record(p.source) &&
        p.source.id === stage.id &&
        p.source.artifactHash === stage.artifactHash,
    );
    const start = page ? page.nextOffsetBytes : 0;
    if (offset(start))
      items.set('stage:' + stage.id + ':' + start, {
        recallStages: [
          {
            stageId: stage.id,
            expectedArtifactHash: stage.artifactHash,
            offsetBytes: start,
            maxBytes: 16384,
          },
        ],
      });
  }
  if (record(packet.historyPages))
    for (const kind of ['messages', 'tools', 'stages'] as const) {
      const page = packet.historyPages[kind];
      if (!record(page)) continue;
      for (const start of [page.previousOffset, page.nextOffset]) {
        if (offset(start) && start <= 4096)
          items.set('directory:' + kind + ':' + start, { history: { kind, offset: start } });
      }
    }
  const materials = packet.knowledgeMaterials;
  if (
    packet.availableKnowledgeRecallSchema &&
    record(materials) &&
    hash(materials.catalogHash) &&
    typeof materials.query === 'string'
  ) {
    const previous =
      offset(materials.offset) && materials.offset > 0 ? Math.max(0, materials.offset - 16) : null;
    for (const start of [previous, materials.nextOffset])
      if (offset(start))
        items.set('materials:' + start, {
          recallKnowledge: {
            query: materials.query,
            offset: start,
            limit: 16,
            expectedCatalogHash: materials.catalogHash,
          },
        });
  }
  for (const report of rows(packet.dialogueReports)) {
    if (!record(report.page) || !id(report.workUnitId) || !hash(report.reportArtifactHash))
      continue;
    const page = report.page;
    const starts = [
      page.content === '' ? 0 : page.nextOffset,
      ...(record(page.stageIndex) ? [page.stageIndex.start] : []),
      ...rows(page.supplementIndex).map((row) => row.start),
    ];
    for (const start of starts)
      if (
        offset(start) &&
        offset(page.total) &&
        start < page.total &&
        !(
          offset(page.offset) &&
          typeof page.content === 'string' &&
          start >= page.offset &&
          start < page.offset + page.content.length
        )
      )
        items.set('report:' + report.workUnitId + ':' + start, {
          readDialogueReport: {
            workUnitId: report.workUnitId,
            reportArtifactHash: report.reportArtifactHash,
            offset: start,
          },
        });
  }
  return items;
}

export function nativeHistoryDeclaration(packet: Packet): NativeToolDeclaration | undefined {
  const choices = [...menu(packet).keys()];
  if (!choices.length) return;
  return {
    name: NATIVE_HISTORY_FUNCTION,
    description:
      'Request one omitted item or continuation page by its listed source. Call alone. Read the resulting task packet before relying on the material.',
    parameters: {
      type: 'object',
      properties: { source: { type: 'string', enum: choices } },
      required: ['source'],
      additionalProperties: false,
    },
  };
}

export function nativeHistoryProposal(
  calls: NativeCompletion['calls'],
  packet: Packet | null,
  advertised: readonly string[],
  frontier: WorkProposal['frontier'],
): WorkProposal {
  const refused = (message: string): WorkProposal => ({
    version: 1,
    kind: 'progress',
    message,
    frontier,
  });
  const call = calls[0];
  if (!packet || !advertised.includes(NATIVE_HISTORY_FUNCTION) || call?.notDeclared)
    return refused('TOOL_NOT_ADVERTISED: this request has no history selection.');
  if (calls.length !== 1 || call?.name !== NATIVE_HISTORY_FUNCTION)
    return refused('INVALID_REQUEST: request one page alone. No calls ran.');
  const args = call.arguments;
  const selected =
    record(args) && Object.keys(args).length === 1 && typeof args.source === 'string'
      ? menu(packet).get(args.source)
      : undefined;
  if (!selected) return refused('INVALID_ARGUMENTS: select one source from this request.');
  const proposal = WorkProposalSchema.safeParse({
    version: 1,
    kind: selected.readDialogueReport ? 'progress' : 'recall',
    message: '查阅相关材料的原文。',
    frontier,
    ...selected,
  });
  return proposal.success
    ? proposal.data
    : refused('INVALID_ARGUMENTS: the requested page is outside the allowed bounds.');
}

/** A replay result confirms only that the request was recorded. No content is
 * returned here. The normal recall authority owns permission checks and reads. */
export function nativeHistoryResult(
  store: Pick<Store, 'getRecord'>,
  taskId: string,
  source: { turnId: string; operationId: string },
  callId: string,
  proposal: WorkProposal | null,
) {
  const turn = store.getRecord<UserTurnRecord>('user-turn', source.turnId);
  const recorded =
    turn?.taskId === taskId &&
    turn.status === 'SETTLED' &&
    proposal &&
    turn.operationId === source.operationId &&
    turn.proposalKind === proposal.kind &&
    (proposal.kind === 'recall' || !!proposal.readDialogueReport) &&
    turn.responseArtifactHash ===
      createHash('sha256').update(canonicalJson(proposal)).digest('hex') &&
    store.getRecord<Operation>('operation', source.operationId)?.status === 'SUCCEEDED';
  return {
    callId,
    failed: !recorded,
    content: canonicalJson(
      recorded
        ? {
            status: 'REQUEST_RECORDED',
            coverage: 'Use only the actual page in the following task packet.',
          }
        : { status: 'NOT_RECORDED' },
    ),
  };
}
