import { createHash } from 'node:crypto';
import type { ContextSourceRef } from '../../contracts/src/context-runtime.js';
import { verifiedWholeFiles } from './coding-checkpoint.js';
import { layoutObservations } from './coding-observation-layout.js';
import { codingRecallLayout } from './coding-recall-layout.js';
import { recallTools } from './coding-chat-edit-tool.js';
import { codingWorkspaceInstructions } from './root-instructions.js';
import { replayObservations } from './native-agent-md-history.js';
import { codingTail, factorHistoricalResults, orderObservationIds } from './coding-wire-tail.js';
import type { ProviderRequest } from '../../providers/src/types.js';

type Row = Record<string, unknown>;

// The session replays the full immutable prompt, while this particular wire
// view may factor repeated reads. Preserve ownSources for later replay.
export function markWireReferences(sources: ContextSourceRef[], refs?: ReadonlySet<string>) {
  if (!refs?.size) return;
  for (const [index, source] of sources.entries()) {
    if (
      source.kind === 'tool' &&
      source.contentHash === source.artifactHash &&
      refs.has(JSON.stringify(['read', source.id, source.artifactHash]))
    )
      sources[index] = { ...source, exposure: 'REFERENCE' };
  }
}
type Binding = {
  id: string;
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
};
const record = (value: unknown): value is Row =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const schemaKeys = [
  'availableExperienceActionSchema',
  'availableMemoryApplicationSchema',
  'availableMemoryFeedbackSchema',
  'availableMemoryUpdateSchema',
  'availableProcedureProposalSchema',
];

// Match the order shared by live and replayed packets. Historical packets
// may omit guidance or refer to its current version. Keep those fields late
// in mixed windows, ahead of growing observations in current-only windows.
function orderedPacket(packet: Row, currentOnly: boolean, fromStart: boolean, transcript: boolean) {
  const keys = new Set([
    'contractVersion',
    'inputVersion',
    'taskId',
    ...schemaKeys,
    ...(transcript && packet.turnOrdinal === 1 && schemaKeys.every((k) => k in packet)
      ? ['memoryPolicy']
      : []),
    'executionAccess',
    'knowledgeAccess',
    'mode',
    'version',
    'projectInstructions',
    'projectMemory',
    'taskMemory',
    'recalledMessageIds',
    'recalledToolRequestIds',
    'stageHistory',
    'stageRecallPages',
    ...(currentOnly
      ? ['agentMd', 'delegationProtocol', 'memoryPolicy', 'rootAuthority', 'skills']
      : []),
    // An uncut transcript replays the very same turn next time. Put its
    // identical revision and page fields before any new read references.
    // Sliding windows instead compare different turns at the same position.
    ...(fromStart ? [] : ['projectToolObservations']),
    'projectSnapshotAccess',
    'workspaceAccess',
    'historyPages',
    'objects',
    'turnId',
    'turnOrdinal',
    'omittedAssistantMessages',
    'omittedToolObservations',
    ...(fromStart ? ['projectToolObservations'] : []),
    'untrustedFrontierProposal',
    'messageDefaults',
    ...Object.keys(packet),
  ]);
  return Object.fromEntries(
    [...keys].filter((key) => Object.hasOwn(packet, key)).map((key) => [key, packet[key]]),
  );
}

// At a current-only cut the last retired note can repeat the current
// assistant's empty continuation proposal. Share that literal by value,
// never its identity or authority. No older note can borrow this shortcut.
function compactRetiredNotes(history: unknown, packet: Row, wrapped: boolean) {
  if (
    !record(history) ||
    history.authority !== 'public-history-extract-not-new-evidence' ||
    Object.keys(history).length !== 4 ||
    !Array.isArray(history.notes) ||
    !history.notes.length ||
    history.notes.length > 4 ||
    !Array.isArray(history.recallable) ||
    !Number.isSafeInteger(history.retiredCount) ||
    Number(history.retiredCount) < history.recallable.length
  )
    return history;
  const note: unknown = history.notes.at(-1),
    last: unknown = history.recallable.at(-1);
  const proposal = packet.untrustedFrontierProposal;
  if (
    !record(note) ||
    !record(last) ||
    !record(proposal) ||
    Object.keys(note).length !== 3 ||
    typeof note.turnId !== 'string' ||
    !note.turnId ||
    note.turnId !== last.turnId ||
    typeof note.sourceArtifactHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(note.sourceArtifactHash) ||
    history.recallable.filter((item) => record(item) && item.turnId === last.turnId).length !== 1 ||
    history.notes.filter((item) => record(item) && item.turnId === last.turnId).length !== 1 ||
    !Array.isArray(packet.messages) ||
    typeof proposal.sourceMessageId !== 'string' ||
    !proposal.sourceMessageId
  )
    return history;
  const { sourceMessageId, ...frontier } = proposal;
  const expected = JSON.stringify({
    nextSteps: [],
    summary: 'Continue the current work.',
    unresolved: [],
  });
  if (JSON.stringify(note.frontier) !== expected || JSON.stringify(frontier) !== expected)
    return history;
  const current: unknown = packet.messages.at(-1),
    defaults = packet.messageDefaults;
  if (
    !record(current) ||
    current.id !== sourceMessageId ||
    typeof current.text !== 'string' ||
    !record(defaults) ||
    defaults.role !== 'assistant' ||
    defaults.authority !== 'untrusted-assistant-work' ||
    defaults.currentVersion !== true ||
    defaults.inputVersion !== packet.inputVersion ||
    defaults.contractVersion !== packet.contractVersion ||
    Object.keys(defaults).some((k) => k in current) ||
    packet.messages.filter((item) => record(item) && item.id === sourceMessageId).length !== 1 ||
    !Array.isArray(packet.recalledMessageIds) ||
    packet.recalledMessageIds.includes(sourceMessageId) ||
    createHash('sha256').update(current.text).digest('hex') !== current.artifactHash
  )
    return history;
  // Share a long ID in the outer envelope. In flat windows keep direct
  // note identities: their variable token lengths otherwise shift costs
  // between consecutive edits even when the payload is unchanged.
  const direct = { turnId: note.turnId };
  const ref = { turnIdFrom: 'recallable[' + (history.recallable.length - 1) + '].turnId' };
  const shareId =
    wrapped &&
    typeof last.operationId === 'string' &&
    !!last.operationId &&
    [last.promptHash, last.completionHash].every(
      (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v),
    ) &&
    Buffer.byteLength(JSON.stringify(ref)) < Buffer.byteLength(JSON.stringify(direct));
  const summary = {
    frontierFrom: 'untrustedFrontierProposal',
    sourceArtifactHash: note.sourceArtifactHash,
    ...(shareId ? ref : direct),
  };
  return { ...history, notes: [...history.notes.slice(0, -1), summary] };
}

function parseUser(content: string, binding: Binding, last: boolean) {
  try {
    const raw: unknown = JSON.parse(content);
    if (!record(raw)) return;
    const wrapped =
      last &&
      typeof raw.currentPacket === 'string' &&
      record(raw.retiredHistory) &&
      raw.retiredHistory.authority === 'public-history-extract-not-new-evidence';
    const packet: unknown = wrapped ? JSON.parse(String(raw.currentPacket)) : raw;
    if (
      !record(packet) ||
      packet.mode !== 'coding' ||
      packet.version !== 1 ||
      packet.taskId !== binding.id ||
      packet.inputVersion !== binding.inputVersion ||
      packet.contractVersion !== binding.contractVersion ||
      ('authorizationVersion' in packet &&
        packet.authorizationVersion !== binding.authorizationVersion) ||
      !record(packet.rootAuthority) ||
      packet.scopeId ||
      packet.readOnly ||
      packet.reasoning ||
      packet.ongoingDiscussion ||
      packet.dialogueReports ||
      packet.protocolReference ||
      'currentWorkspaceReadDefaults' in packet ||
      'earlierMessages' in packet ||
      'observationFieldsFromContent' in packet ||
      !Number.isSafeInteger(packet.turnOrdinal) ||
      !record(packet.workspaceAccess) ||
      packet.workspaceAccess.state !== 'ACTIVE' ||
      packet.workspaceAccess.authorizationVersion !== binding.authorizationVersion ||
      !Array.isArray(packet.workspaceAccess.allowedTools) ||
      !packet.workspaceAccess.allowedTools.includes('workspace.edit') ||
      !packet.workspaceAccess.allowedTools.includes('workspace.read') ||
      (packet.projectSnapshotAccess != null &&
        (!record(packet.projectSnapshotAccess) ||
          packet.projectSnapshotAccess.authorizationVersion !== binding.authorizationVersion))
    )
      return;
    return {
      packet,
      singleCut:
        wrapped &&
        Object.keys(raw).length === 2 &&
        record(raw.retiredHistory) &&
        Number.isSafeInteger(raw.retiredHistory.retiredCount) &&
        Array.isArray(raw.retiredHistory.recallable) &&
        Array.isArray(raw.retiredHistory.notes),
      encode: (value = packet, inlineNotes = false, shareNotes = false) => {
        if (!wrapped) return JSON.stringify(value);
        const retiredHistory = shareNotes
          ? compactRetiredNotes(raw.retiredHistory, packet, !inlineNotes)
          : raw.retiredHistory;
        // Keep the original envelope for storage and replay. On a retained
        // suffix only, avoid quoting the entire current user packet twice.
        if (
          inlineNotes &&
          Object.keys(raw).length === 2 &&
          record(raw.retiredHistory) &&
          Number.isSafeInteger(raw.retiredHistory.retiredCount) &&
          Array.isArray(raw.retiredHistory.recallable) &&
          Array.isArray(raw.retiredHistory.notes) &&
          !('retiredHistory' in value) &&
          !('currentPacket' in value)
        )
          return JSON.stringify({ ...value, retiredHistory });
        return JSON.stringify({ ...raw, retiredHistory, currentPacket: JSON.stringify(value) });
      },
    };
  } catch {
    return;
  }
}

function uniqueRows(rows: unknown, key: string) {
  const map = new Map<string, Row | null>();
  if (Array.isArray(rows))
    for (const row of rows) {
      if (!record(row)) continue;
      const id = row[key];
      if (typeof id === 'string' && id) map.set(id, map.has(id) ? null : row);
    }
  return map;
}

// When the retained history is empty, an identical complete read can still
// occur many times inside the current packet. Only share the byte string,
// never an observation identity, revision, receipt or execution outcome.
function factorReads(packet: Row, ws: Row, refs: Set<string>) {
  const rows = packet.projectToolObservations;
  if (
    !Array.isArray(rows) ||
    rows.length < 2 ||
    typeof ws.revisionHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(ws.revisionHash)
  )
    return;
  const ids = replayObservations(packet);
  const reads = verifiedWholeFiles(packet, rows, ws).filter(
    ({ row }) =>
      typeof row.requestId === 'string' &&
      ids.get(row.requestId) === row &&
      (row.required === undefined || typeof row.required === 'boolean'),
  );
  // Preserve the first replay of a newly required read. Replacing that
  // earlier copy immediately can break a long, otherwise identical prefix.
  // In the single recovery turn prefer freeing room for the next action.
  // Keep required bytes inline even when they supply an optional copy.
  const recovering =
    record(packet.readRecovery) &&
    packet.readRecovery.reason === 'READ_ALREADY_VISIBLE' &&
    packet.readRecovery.executed === false;
  const optional = new Map<unknown, number>();
  for (const { row } of reads)
    if (row.required !== true)
      optional.set(row.resultArtifactHash, (optional.get(row.resultArtifactHash) ?? 0) + 1);
  const copies = new Map<string, { index: number; content: string }>();
  for (const { row } of reads.reverse()) {
    if (
      (row.required === true && !recovering && (optional.get(row.resultArtifactHash) ?? 0) < 2) ||
      typeof row.content !== 'string' ||
      typeof row.resultArtifactHash !== 'string'
    )
      continue;
    const key = JSON.stringify([
      row.name,
      row.workspaceId,
      row.snapshotId,
      row.manifestHash,
      row.revisionHash,
      row.resultArtifactHash,
    ]);
    const anchor = copies.get(key);
    if (!anchor) {
      copies.set(key, { index: rows.indexOf(row), content: row.content });
    } else if (row.required !== true && row.content === anchor.content) {
      // A required read can supply the bytes to an older optional copy.
      // Its own bytes and all recalled evidence must remain inline.
      refs.add(JSON.stringify(['read', row.requestId, row.resultArtifactHash]));
      delete row.content;
      row.contentReference = 'projectToolObservations[' + anchor.index + '].content';
    }
  }
}

// Historical reads already point to the current packet. Collapse only their
// duplicate metadata. The current packet remains the complete evidence anchor.
function historicalCopies(current: Row) {
  const messages = uniqueRows(current.messages, 'id');
  const reads = uniqueRows(current.projectToolObservations, 'requestId');
  const recalled = (p: Row) =>
    p.recalledMessageIds === undefined || Array.isArray(p.recalledMessageIds)
      ? new Set(p.recalledMessageIds)
      : undefined;
  const activeRecall = recalled(current);
  return (old: Row, offset: number, refs: Set<string>) => {
    const priorRecall = recalled(old);
    if (Array.isArray(old.messages) && activeRecall && priorRecall) {
      const original = uniqueRows(old.messages, 'id');
      old.messages = old.messages.map((row: unknown) => {
        if (
          !record(row) ||
          row.role !== 'assistant' ||
          row.currentVersion !== true ||
          row.authority !== 'untrusted-assistant-work' ||
          typeof row.id !== 'string' ||
          original.get(row.id) !== row ||
          priorRecall.has(row.id) ||
          activeRecall.has(row.id) ||
          typeof row.text !== 'string' ||
          row.inputVersion !== current.inputVersion ||
          row.contractVersion !== current.contractVersion ||
          createHash('sha256').update(row.text).digest('hex') !== row.artifactHash ||
          JSON.stringify(messages.get(row.id)) !== JSON.stringify(row)
        )
          return row;
        refs.add(JSON.stringify([offset, row.id, row.artifactHash]));
        return {
          id: row.id,
          role: row.role,
          authority: row.authority,
          textReference: 'currentPacket.messages by id',
        };
      });
    }
    if (Array.isArray(old.projectToolObservations))
      old.projectToolObservations = old.projectToolObservations.map((row: unknown) => {
        if (
          !record(row) ||
          typeof row.requestId !== 'string' ||
          row.contentReference !== 'currentPacket.projectToolObservations by requestId' ||
          'content' in row
        )
          return row;
        const full = reads.get(row.requestId);
        if (!full || typeof full.content !== 'string' || 'contentReference' in full) return row;
        const { content, ...rest } = full;
        if (
          JSON.stringify({ ...rest, contentReference: row.contentReference }) !==
          JSON.stringify(row)
        )
          return row;
        return { requestId: row.requestId, contentReference: row.contentReference };
      });
    for (const field of [
      'rootAuthority',
      'skills',
      'delegationProtocol',
      'projectSnapshotAccess',
    ]) {
      const value = old[field];
      if (
        value &&
        JSON.stringify(value) === JSON.stringify(current[field]) &&
        JSON.stringify(value).length > 100
      )
        old[field] = { reference: 'currentPacket.' + field };
    }
  };
}

// Move only guidance that is identical across the selected exchange. In
// particular never hoist authority, live grants, agent instructions or goals.
function initialGuidance(header: Row, prior: { packet: Row }[], current: Row) {
  const before = Buffer.byteLength(JSON.stringify(JSON.stringify(header)));
  const builtin = (card: unknown) =>
    record(card) && card.owner === 'BUILTIN' && card.scope === null;
  for (const key of ['memoryPolicy', 'delegationProtocol', 'skills']) {
    const value = current[key];
    if (!value || (typeof value !== 'object' && typeof value !== 'string')) continue;
    // Project skills depend on the last observed paths. A directory change
    // must not put outdated instructions ahead of every retained turn.
    if (
      key === 'skills' &&
      (!record(value) ||
        !Array.isArray(value.catalog) ||
        !value.catalog.every(builtin) ||
        (value.active !== null && (!record(value.active) || !builtin(value.active.card))) ||
        prior.some(({ packet }) => !(key in packet)))
    )
      continue;
    const reference = JSON.stringify({ reference: 'currentPacket.' + key });
    const exact = JSON.stringify(value);
    if (
      prior.some(
        ({ packet }) => key in packet && ![reference, exact].includes(JSON.stringify(packet[key])),
      )
    )
      continue;
    header[key] = value;
    delete current[key];
    for (const { packet } of prior)
      if (JSON.stringify(packet[key]) === reference)
        packet[key] = { reference: 'initialPacket.' + key };
  }
  const added = Buffer.byteLength(JSON.stringify(JSON.stringify(header))) - before;
  if (added > 0)
    current.protocolReference =
      'See initialPacket for schemas and guidance. Only current tools and grants apply.';
  return added;
}

function hasWorkspaceTools(tools: unknown) {
  return (
    Array.isArray(tools) &&
    ['workspace_read', 'workspace_edit'].every((name) =>
      tools.some((t) => record(t) && t.type === 'function' && t.name === name),
    )
  );
}

function recallSurface(body: Row, packet: Row) {
  body.tools = recallTools(body.tools);
  if (typeof body.instructions === 'string')
    body.instructions = codingWorkspaceInstructions(body.instructions, packet);
}

/** One transport view per fitted suffix. Never mutate the immutable session
 * packets, tools, replies or receipts. A prefix belongs to this request only. */
export function compactCodingWire(
  request: ProviderRequest,
  binding: Binding,
  projected?: WeakMap<ProviderRequest, Set<string>>,
  layout: 'compact' | 'incremental' | 'transcript' | 'recall' = 'compact',
): ProviderRequest {
  const native = request.native;
  if (native?.provider !== 'openai' || !Array.isArray(native.body.input)) return request;
  if (!hasWorkspaceTools(native.body.tools)) return request;
  const items: unknown[] = native.body.input;
  if (
    !items.length ||
    !binding.id ||
    ![binding.authorizationVersion, binding.inputVersion, binding.contractVersion].every(
      Number.isSafeInteger,
    )
  )
    return request;
  const users = [];
  let ordinal = -1;
  for (const [i, item] of items.entries()) {
    if (!record(item)) return request;
    if (item.role !== 'user') continue;
    if (typeof item.content !== 'string') return request;
    const view = parseUser(item.content, binding, i === items.length - 1);
    if (!view || Number(view.packet.turnOrdinal) <= ordinal) return request;
    ordinal = Number(view.packet.turnOrdinal);
    users.push({ ...view, item, i });
  }
  const latest = users.at(-1);
  if (!latest || latest.i !== items.length - 1 || users[0]!.i !== 0) return request;
  const prior = users.slice(0, -1);
  const current = latest.packet;
  const ws = current.workspaceAccess as Row;
  if (
    typeof ws.id !== 'string' ||
    !ws.id ||
    prior.some(({ packet }) => (packet.workspaceAccess as Row).id !== ws.id)
  )
    return request;
  const transcript = layout === 'transcript' || layout === 'recall';
  const shorten = historicalCopies(current);
  const refs = new Set<string>();
  if (!prior.length) factorReads(current, ws, refs);
  // Keep the actual snapshot descriptors for validation. Never interpret
  // a pointer in the input as permission to read a file.
  const grants = transcript ? prior.map((u) => u.packet.projectSnapshotAccess) : undefined;
  prior.forEach((user, offset) => shorten(user.packet, offset, refs));
  // Keep the model-facing machine schemas ahead of per-turn metadata. They
  // remain user-level, never system instructions. A differing old protocol
  // blocks the split. Permissions and the current goal always stay at the tail.
  const stable: Row = {};
  const changedProtocol = prior.some(({ packet }) => schemaKeys.some((key) => key in packet));
  const incompatible =
    changedProtocol &&
    prior.some(({ packet }) =>
      schemaKeys.some(
        (key) => key in packet && JSON.stringify(packet[key]) !== JSON.stringify(current[key]),
      ),
    );
  if (incompatible) return request;
  for (const key of schemaKeys) {
    if (changedProtocol || !record(current[key])) continue;
    stable[key] = current[key];
    delete current[key];
  }
  const input = [...items];
  if (!Object.keys(stable).length && !prior.length && !refs.size) return request;
  const split = prior.length > 0 && Object.keys(stable).length > 0;
  const header = {
    contractVersion: binding.contractVersion,
    inputVersion: binding.inputVersion,
    taskId: binding.id,
    ...stable,
  };
  if (split)
    current.protocolReference =
      'The first user message contains the current action schemas. Only currently offered tools and permissions apply.';
  const incremental = layout !== 'compact';
  const credit = transcript && split ? initialGuidance(header, prior, current) : 0;
  const first = prior[0]?.packet;
  const fromStart =
    incremental &&
    first?.turnOrdinal === 1 &&
    Array.isArray(first.projectToolObservations) &&
    first.projectToolObservations.length === 0;
  if (incremental) {
    const packets = grants
      ? prior.map(({ packet }, i) => ({ packet: { ...packet, projectSnapshotAccess: grants[i] } }))
      : prior;
    factorHistoricalResults(
      current,
      packets,
      refs,
      fromStart ? items : [],
      transcript ? { items, credit: fromStart ? credit : 0 } : undefined,
    );
    codingTail(current, prior);
    if (prior.length) for (const user of users) orderObservationIds(user.packet);
  }
  const share =
    transcript &&
    (prior.length
      ? prior.some(
          ({ packet }) =>
            Array.isArray(packet.projectToolObservations) &&
            packet.projectToolObservations.some(
              (row) =>
                record(row) &&
                row.contentReference === 'currentPacket.projectToolObservations by requestId',
            ),
        )
      : latest.singleCut);
  const body = { ...native.body, input };
  for (const u of users) {
    const packet = orderedPacket(
      u === latest && !split ? { ...header, ...current } : u.packet,
      !prior.length,
      fromStart,
      transcript,
    );
    // A standalone recall has already fixed its own window. Canonicalize
    // eligible records together before considering the fallback split.
    const page = layout === 'recall' && !prior.length ? codingRecallLayout(packet) : undefined;
    if (page) recallSurface(body, packet);
    const compact =
      !page && share && u === latest ? layoutObservations(packet, !prior.length) : undefined;
    const view = page ?? compact?.packet ?? packet;
    input[u.i] = {
      ...u.item,
      content: u.encode(
        view,
        incremental && (prior.length > 0 || !!compact?.inline || !!page),
        transcript && !prior.length && u.singleCut,
      ),
    };
  }
  if (split) input.unshift({ role: 'user', content: JSON.stringify(header) });
  if (
    Buffer.byteLength(JSON.stringify(input)) + (split ? 100 : 0) >
    Buffer.byteLength(JSON.stringify(items))
  )
    return request;
  const result = { ...request, native: { ...native, body } };
  if (refs.size) projected?.set(result, refs);
  return result;
}

/** Apply the latest-packet layout only after the history window is fixed. */
export function projectCodingWire(
  request: ProviderRequest,
  binding: Binding,
  projected?: WeakMap<ProviderRequest, Set<string>>,
) {
  return compactCodingWire(request, binding, projected, 'incremental');
}

/** The live coding view. Select the immutable session suffix before projecting. */
export function projectCodingTranscript(
  request: ProviderRequest,
  binding: Binding,
  projected?: WeakMap<ProviderRequest, Set<string>>,
  recall = false,
) {
  return compactCodingWire(request, binding, projected, recall ? 'recall' : 'transcript');
}
