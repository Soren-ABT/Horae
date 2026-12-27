import { createHash } from 'node:crypto';
import { canonicalJson, type ModelExecutionRecord, type Task } from '../../contracts/src/index.js';
import type { UserToolRequest, UserTurnRecord } from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { observationBound, verifiedWholeFiles } from './coding-checkpoint.js';
import { nativeCurrentPacket } from './native-current-packet.js';
import { issuedCodingChat } from './coding-chat-receipts.js';
import { declaresNativeFunction } from './native-dialogue-control.js';
import { rootRequestId } from './native-request-id.js';
import { READ_WINDOW_TURNS } from './read-cycle.js';
import { intactReadPlan, previousReadProof, publishedReadHead } from './read-loop-evidence.js';
import { previousReadRefusal, readLoopRecords } from './task-read-ledger.js';
import { intactRootRequest } from './loop-request.js';
import type { UserResultContext } from './user-result-types.js';

export type ReadLoopRefusal = 'READ_ALREADY_VISIBLE' | 'READ_LOOP_STALLED';
type Row = Record<string, unknown>;
const record = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const MAX_RECOVERIES_PER_RUN = 2;

// The first exact reread can be reordered, but changing multiplicity still
// counts as a different batch.
function sameReads(a: readonly UserToolRequest[], b: readonly UserToolRequest[]) {
  if (a.length !== b.length) return false;
  const counts = new Map<string, number>();
  for (const { argsHash } of a) counts.set(argsHash, (counts.get(argsHash) ?? 0) + 1);
  for (const { argsHash } of b) {
    const n = counts.get(argsHash);
    if (!n) return false;
    counts.set(argsHash, n - 1);
  }
  return true;
}

function ordinary(turn: UserTurnRecord) {
  return (
    turn.status === 'SETTLED' &&
    turn.proposalKind === 'tool' &&
    !turn.reasoning &&
    !turn.reasoningAdvisory &&
    !turn.collaboration &&
    !turn.duringDialogue &&
    !turn.dialogueReportWorkUnitId &&
    !turn.legacyDialogueReportWorkUnitId
  );
}

function fromRoot(r: UserToolRequest, turn: UserTurnRecord) {
  const c = r.consumer;
  return !c || (c.taskId === turn.taskId && c.runId === turn.runId && !c.scopeId && !c.workUnitId);
}

function sameHead(a: UserToolRequest, b: UserToolRequest) {
  return (
    a.taskId === b.taskId &&
    a.inputVersion === b.inputVersion &&
    a.contractVersion === b.contractVersion &&
    a.authorizationVersion === b.authorizationVersion &&
    a.ruleFingerprint === b.ruleFingerprint &&
    a.workspaceId === b.workspaceId &&
    a.snapshotId === b.snapshotId &&
    a.manifestHash === b.manifestHash &&
    a.revisionHash === b.revisionHash
  );
}

// The final provider view can be smaller than the compiled context. Follow only
// a single local reference produced by factorReads, never arbitrary JSON paths.
function visibleReads(packet: Row, ws: Row, wantedHashes?: ReadonlySet<unknown>) {
  const rows = packet.projectToolObservations as unknown[];
  const visible = new Map<unknown, { row: Row; path: string; bytes: number }>();
  const ids = packet.recalledToolRequestIds;
  if (ids !== undefined && !Array.isArray(ids)) return visible;
  const recalled = new Set(ids);
  const unique = new Set<string>();
  const eligible = rows.map((row) => {
    if (!record(row) || typeof row.requestId !== 'string' || !row.requestId) return;
    if (unique.has(row.requestId) || (row.recalled !== undefined && row.recalled !== false))
      recalled.add(row.requestId);
    unique.add(row.requestId);
    if (
      row.name !== 'workspace.read' ||
      (wantedHashes && !wantedHashes.has(row.resultArtifactHash)) ||
      (row.required !== undefined && typeof row.required !== 'boolean') ||
      row.snapshotId !== ws.snapshotId ||
      row.manifestHash !== ws.manifestHash
    )
      return;
    return row;
  });
  const direct = eligible.map((row) =>
    row && !recalled.has(row.requestId) && !('contentReference' in row) ? row : undefined,
  );
  const anchors = new Map(
    verifiedWholeFiles(packet, direct, ws).map(({ row, path, text }) => [
      row,
      { path, bytes: Buffer.byteLength(text) },
    ]),
  );
  for (const [row, file] of anchors) visible.set(row.requestId, { row, ...file });
  for (const [i, row] of eligible.entries()) {
    if (
      !row ||
      recalled.has(row.requestId) ||
      row.required ||
      'content' in row ||
      typeof row.contentReference !== 'string'
    )
      continue;
    const index = Number(
      /^projectToolObservations\[(\d+)\]\.content$/.exec(row.contentReference)?.[1],
    );
    const anchor = direct[index];
    if (
      index <= i ||
      row.contentReference !== 'projectToolObservations[' + index + '].content' ||
      !anchor ||
      anchor.resultArtifactHash !== row.resultArtifactHash ||
      anchor.revisionHash !== row.revisionHash ||
      anchor.workspaceId !== row.workspaceId ||
      !observationBound(row, packet, ws)
    )
      continue;
    // All payload bindings match the verified anchor. Do not hash and parse
    // its entire body once per alias.
    const file = anchors.get(anchor);
    if (file) visible.set(row.requestId, { row, ...file });
  }
  return visible;
}

function refused(r: UserToolRequest) {
  return (
    r.state === 'FAILED' &&
    r.reason === 'READ_ALREADY_VISIBLE' &&
    r.call.name === 'workspace.read' &&
    r.attempt === 0 &&
    (r.scannedBytesReserved ?? 0) === 0 &&
    (r.resultBytesReserved ?? 0) === 0 &&
    !r.attemptId &&
    !r.resultStatus &&
    !r.resultArtifactHash &&
    !r.receiptArtifactHash
  );
}

function refusedBatch(turn: UserTurnRecord, group: readonly UserToolRequest[]) {
  const first = group[0];
  return (
    !!first &&
    first.taskId === turn.taskId &&
    first.inputVersion === turn.inputVersion &&
    first.contractVersion === turn.contractVersion &&
    group.every(
      (r, i) =>
        refused(r) &&
        fromRoot(r, turn) &&
        sameHead(r, first) &&
        r.sourceTurnId === turn.id &&
        r.sourceOperationId === turn.operationId &&
        r.id === rootRequestId(turn.operationId, i) &&
        (r.batchIndex ?? 0) === i &&
        r.argsHash === digest(canonicalJson(r.call)),
    )
  );
}

/** A larger byte limit is initially allowed. It stops adding information
 * after independent whole-file reads of the same bytes in two turns. Never
 * collapse offsets, intentionally shorter pages, or future read arguments. */
function matchingPrefix(batch: readonly UserToolRequest[], recent: readonly UserToolRequest[][]) {
  const last = recent[0];
  if (!last?.length) return;
  const recovering = last.every(refused);
  // Each batch extends a single proof prefix, newest first. A changed batch
  // gets a focused follow-up if the last read introduced any new arguments.
  const missing = new Set(batch.map((r) => r.argsHash));
  const fresh = new Set(recovering || sameReads(batch, last) ? [] : last.map((r) => r.argsHash));
  const rounds = new Map<string, number>();
  const supported = (r: UserToolRequest) =>
    r.call.name === 'workspace.read' &&
    Object.keys(r.call.arguments).length === 3 &&
    r.call.arguments.offsetBytes === 0 &&
    Number.isSafeInteger(r.call.arguments.maxBytes);
  let compareLimits = batch.every(supported);
  for (let i = recovering ? 1 : 0; i < recent.length; ++i) {
    const group = recent[i]!;
    const paths = new Set<string>();
    for (const r of group) {
      missing.delete(r.argsHash);
      if (i > 0) fresh.delete(r.argsHash);
      if (!supported(r) || r.call.name !== 'workspace.read') compareLimits = false;
      else paths.add(r.call.arguments.path);
    }
    for (const path of paths) rounds.set(path, (rounds.get(path) ?? 0) + 1);
    const exact = !missing.size && !fresh.size;
    const covered =
      !exact &&
      compareLimits &&
      // A previous batch with new evidence still permits a focused follow-up,
      // even if the focused file appeared in two earlier, unrelated rounds.
      (recovering ||
        last.every(
          (r) => r.call.name === 'workspace.read' && (rounds.get(r.call.arguments.path) ?? 0) >= 2,
        )) &&
      batch.every(
        (r) =>
          r.call.name === 'workspace.read' &&
          (rounds.get(r.call.arguments.path) ?? 0) >= (recovering ? 1 : 2),
      );
    if (exact || covered) return { recovering, prefix: recent.slice(0, i + 1) };
  }
}

// A ledger match is only a candidate. Require the entire supporting prefix
// in the actual provider view, and consistent full bytes for each path.
function coveredByPacket(
  packet: Row,
  ws: Row,
  batch: readonly UserToolRequest[],
  prefix: readonly UserToolRequest[][],
) {
  const reads = prefix.flat().filter((r) => !refused(r));
  const visible = visibleReads(packet, ws, new Set(reads.map((r) => r.resultArtifactHash)));
  const files = new Map<string, { bytes: number; hash: string }>();
  for (const r of reads) {
    const file = visible.get(r.id);
    if (
      r.call.name !== 'workspace.read' ||
      !file ||
      file.path !== r.call.arguments.path ||
      !(file.bytes <= r.call.arguments.maxBytes) ||
      !r.resultArtifactHash ||
      file.row.resultArtifactHash !== r.resultArtifactHash ||
      !r.receiptArtifactHash ||
      file.row.receiptArtifactHash !== r.receiptArtifactHash
    )
      return false;
    const old = files.get(file.path);
    if (old && old.hash !== r.resultArtifactHash) return false;
    files.set(file.path, { bytes: file.bytes, hash: r.resultArtifactHash });
  }
  return batch.every((r) => {
    if (r.call.name !== 'workspace.read') return false;
    const file = files.get(r.call.arguments.path);
    return !!file && file.bytes <= r.call.arguments.maxBytes;
  });
}

function candidateWorkspace(turn: UserTurnRecord, batch: readonly UserToolRequest[], packet: Row) {
  const head = batch[0],
    ws = packet.workspaceAccess;
  if (
    !head?.workspaceId ||
    !head.revisionHash ||
    head.taskId !== turn.taskId ||
    head.inputVersion !== turn.inputVersion ||
    head.contractVersion !== turn.contractVersion ||
    !ordinary(turn) ||
    packet.mode !== 'coding' ||
    !record(packet.rootAuthority) ||
    packet.readOnly ||
    packet.reasoning ||
    packet.scopeId ||
    packet.ongoingDiscussion ||
    packet.dialogueReports ||
    packet.turnId !== turn.id ||
    packet.taskId !== turn.taskId ||
    packet.turnOrdinal !== turn.ordinal ||
    packet.inputVersion !== turn.inputVersion ||
    packet.contractVersion !== turn.contractVersion ||
    !record(ws) ||
    ws.state !== 'ACTIVE' ||
    ws.id !== head.workspaceId ||
    ws.authorizationVersion !== head.authorizationVersion ||
    ws.revisionHash !== head.revisionHash ||
    ws.snapshotId !== head.snapshotId ||
    ws.manifestHash !== head.manifestHash ||
    !Array.isArray(ws.allowedTools) ||
    !ws.allowedTools.includes('workspace.edit') ||
    !ws.allowedTools.includes('workspace.read') ||
    !Array.isArray(packet.projectToolObservations) ||
    batch.some(
      (r, i) =>
        r.call.name !== 'workspace.read' ||
        !sameHead(r, head) ||
        !fromRoot(r, turn) ||
        r.state !== 'QUEUED' ||
        r.attempt !== 0 ||
        r.attemptId ||
        r.resultArtifactHash ||
        r.receiptArtifactHash ||
        r.resultStatus ||
        r.reason ||
        r.call.arguments.offsetBytes !== 0 ||
        r.sourceTurnId !== turn.id ||
        r.sourceOperationId !== turn.operationId ||
        (r.batchIndex ?? 0) !== i ||
        r.argsHash !== digest(canonicalJson(r.call)),
    )
  )
    return;
  return ws;
}

/** Only records from this root run can consume its allowance. Rebuild it from
 * the ledger so restart, compaction and a different batch order cannot reset it. */
export function readLoopHistory(
  turn: UserTurnRecord,
  turns: readonly UserTurnRecord[],
  tools: readonly UserToolRequest[],
  batch: readonly UserToolRequest[],
  packet: Row,
  checks?: {
    proposal?(): boolean;
    verify: ReturnType<typeof previousReadProof>;
    earlier: ReturnType<typeof readLoopRecords>['earlier'];
    refusal: ReturnType<typeof readLoopRecords>['refusal'];
    edit(source: UserTurnRecord, request: UserToolRequest, head: UserToolRequest): boolean;
  },
): ReadLoopRefusal | undefined {
  const head = batch[0];
  const ws = candidateWorkspace(turn, batch, packet);
  if (!head || !ws) return;
  const sources = new Map(
    turns
      .filter(
        (t) =>
          t.taskId === turn.taskId &&
          t.runId === turn.runId &&
          t.ordinal < turn.ordinal &&
          ordinary(t),
      )
      .map((t) => [t.id, t]),
  );
  const groups = new Map<number, UserToolRequest[]>();
  const used = new Map<string, UserTurnRecord>();
  let edited: { source: UserTurnRecord; request: UserToolRequest } | undefined;
  let usedOnRevision = false;
  const account = (r: UserToolRequest, source: UserTurnRecord) => {
    // Dropping one inconsistent sibling could make a mixed batch look like
    // an exact repeat. Leave the normal admission path intact in that case.
    if (
      source.id !== r.sourceTurnId ||
      source.operationId !== r.sourceOperationId ||
      !fromRoot(r, source) ||
      r.taskId !== turn.taskId ||
      source.inputVersion !== r.inputVersion ||
      source.contractVersion !== r.contractVersion
    )
      return;
    if (refused(r) && used.size < MAX_RECOVERIES_PER_RUN) {
      used.set(source.id, source);
      if (sameHead(r, head)) usedOnRevision = true;
    }
    if (
      r.call.name === 'workspace.edit' &&
      r.state === 'SUCCEEDED' &&
      r.resultStatus === 'OK' &&
      r.resultArtifactHash &&
      r.receiptArtifactHash &&
      r.workspaceId === head.workspaceId &&
      r.inputVersion === head.inputVersion &&
      r.contractVersion === head.contractVersion &&
      r.authorizationVersion === head.authorizationVersion &&
      (!edited || edited.source.ordinal < source.ordinal)
    )
      edited = { source, request: r };
    return true;
  };
  for (const r of tools) {
    const source = sources.get(r.sourceTurnId);
    if (!source) continue;
    if (!account(r, source)) return;
    if (source.ordinal < turn.ordinal - READ_WINDOW_TURNS) continue;
    const group = groups.get(source.ordinal) ?? [];
    group.push(r);
    groups.set(source.ordinal, group);
  }
  const recent: UserToolRequest[][] = [];
  for (let n = turn.ordinal - 1; groups.has(n); n--) {
    const group = groups.get(n)!;
    if (
      !group.every(
        (r, i) =>
          r.sourceTurnId === group[0]!.sourceTurnId &&
          sameHead(r, head) &&
          (r.batchIndex ?? 0) === i &&
          r.call.name === 'workspace.read' &&
          r.argsHash === digest(canonicalJson(r.call)),
      )
    )
      break;
    if (
      !(n === turn.ordinal - 1 && group.every(refused)) &&
      !group.every(
        (r) =>
          r.state === 'SUCCEEDED' &&
          r.consumedByTurn === (recent.at(-1)?.[0]?.sourceTurnId ?? turn.id) &&
          r.resultStatus === 'OK' &&
          !!r.attemptId &&
          r.attempt > 0 &&
          r.call.name === 'workspace.read' &&
          r.call.arguments.offsetBytes === 0 &&
          !!r.resultArtifactHash &&
          !!r.receiptArtifactHash,
      )
    )
      break;
    recent.push(group);
  }
  const match = matchingPrefix(batch, recent);
  if (!match || !coveredByPacket(packet, ws, batch, match.prefix)) return;
  if (checks) {
    if (checks.proposal && !checks.proposal()) return;
    for (const group of match.prefix)
      if (!checks.verify(sources.get(group[0]!.sourceTurnId)!, group)) return;
  }
  const exhausted = () => match.recovering || usedOnRevision || used.size >= MAX_RECOVERIES_PER_RUN;
  if (checks && (!edited || !exhausted())) {
    for (const { source, request } of checks.earlier(() => !edited)) {
      if (source.runId !== turn.runId || source.taskId !== turn.taskId || !ordinary(source))
        continue;
      if (!account(request, source)) return;
      if (edited && exhausted()) break;
    }
  }
  if (!edited || (checks && !checks.edit(edited.source, edited.request, head))) return;
  if (!exhausted()) return 'READ_ALREADY_VISIBLE';
  // The immediate refusal was already replayed above. For an
  // older allowance marker, a lone FAILED row cannot prove the whole batch.
  if (checks && !match.recovering) {
    for (const source of used.values()) {
      const group = checks.refusal?.(source);
      if (!group || !refusedBatch(source, group) || !checks.verify(source, group)) return;
    }
  }
  return 'READ_LOOP_STALLED';
}

export function inspectReadLoop(
  store: Store,
  artifacts: ArtifactStore,
  ctx: UserResultContext,
  batch: readonly UserToolRequest[],
) {
  const { task, turn, facts, run, operationId } = ctx;
  if (
    task.mode !== 'coding' ||
    run.state !== 'ACTIVE' ||
    turn.runId !== run.id ||
    ctx.state.runId !== run.id ||
    turn.taskId !== task.id ||
    turn.operationId !== operationId ||
    task.inputVersion !== turn.inputVersion ||
    task.contractVersion !== turn.contractVersion ||
    task.authorizationVersion !== batch[0]?.authorizationVersion ||
    !ordinary(turn) ||
    !facts.nativeCompletionHash ||
    facts.hasErrors ||
    !facts.terminal ||
    ctx.toolProtocolError ||
    ctx.parsed?.coordination ||
    !task.allowedCapabilities.includes('workspace.edit') ||
    batch.some((r) => r.call.name !== 'workspace.read')
  )
    return;
  const execution = store.getRecord<ModelExecutionRecord>('model-execution', operationId);
  if (
    execution?.turnId !== turn.id ||
    execution.taskId !== task.id ||
    execution.operationId !== operationId ||
    execution.requestArtifactHash !== turn.requestArtifactHash ||
    !execution.request.native ||
    !declaresNativeFunction(execution.request.native, 'workspace_read') ||
    !declaresNativeFunction(execution.request.native, 'workspace_edit')
  )
    return;
  const packet =
    issuedCodingChat(execution.request)?.packet ??
    nativeCurrentPacket(execution.request.native)?.packet;
  if (
    !packet ||
    !record(packet.workspaceAccess) ||
    packet.workspaceAccess.sequence === 0 ||
    packet.workspaceAccess.capabilityManifestHash !== turn.capabilityManifestHash ||
    !Array.isArray(packet.projectToolObservations) ||
    !packet.projectToolObservations.some(
      (r) => record(r) && r.name === 'workspace.read' && r.currentVersion === true,
    )
  )
    return;
  const { turns, tools, earlier, refusal } = readLoopRecords(store, turn);
  return readLoopHistory(turn, turns, tools, batch, packet, {
    proposal: () =>
      intactReadPlan(artifacts, turn, facts, batch) &&
      intactRootRequest(artifacts, turn, execution),
    verify: previousReadProof(store, artifacts),
    edit: (source, request, head) => publishedReadHead(artifacts, source, request, head),
    earlier,
    refusal,
  });
}

/** Keep the one-turn disposition independent of retained session history.
 * Indices always refer to the new packet. Omitted reads have no index and
 * can be requested again. Never copy a path, file text or stale reference. */
export function markReadRecovery(
  store: Pick<Store, 'db'>,
  task: Task,
  runId: string | null | undefined,
  packet: Row,
) {
  const ws = packet.workspaceAccess;
  if (
    !runId ||
    packet.mode !== 'coding' ||
    packet.taskId !== task.id ||
    packet.inputVersion !== task.inputVersion ||
    packet.contractVersion !== task.contractVersion ||
    !record(packet.rootAuthority) ||
    packet.readOnly ||
    packet.scopeId ||
    packet.reasoning ||
    packet.ongoingDiscussion ||
    packet.dialogueReports ||
    !record(ws) ||
    ws.state !== 'ACTIVE' ||
    ws.authorizationVersion !== task.authorizationVersion ||
    !Array.isArray(ws.allowedTools) ||
    !ws.allowedTools.includes('workspace.read') ||
    !ws.allowedTools.includes('workspace.edit') ||
    typeof packet.turnOrdinal !== 'number' ||
    !Number.isSafeInteger(packet.turnOrdinal) ||
    packet.turnOrdinal < 2
  )
    return;
  const prior = previousReadRefusal(store, task.id, runId, packet.turnOrdinal);
  if (!prior) return;
  const { turn, tools } = prior;
  const head = tools[0]!;
  if (
    !ordinary(turn) ||
    turn.runId !== runId ||
    turn.taskId !== task.id ||
    turn.ordinal + 1 !== packet.turnOrdinal ||
    turn.inputVersion !== task.inputVersion ||
    turn.contractVersion !== task.contractVersion ||
    head.authorizationVersion !== task.authorizationVersion ||
    head.workspaceId !== ws.id ||
    head.snapshotId !== ws.snapshotId ||
    head.manifestHash !== ws.manifestHash ||
    head.revisionHash !== ws.revisionHash ||
    !refusedBatch(turn, tools)
  )
    return;

  const wanted = new Set(
    tools.flatMap((r) => (r.call.name === 'workspace.read' ? [r.call.arguments.path] : [])),
  );
  packet.readRecovery = readRecoveryNotice(packet, ws, (path) => wanted.has(path));
}

// Rendering must use the same current, verified file evidence as issuance.
// The caller still proves the preceding refusal and the task binding.
export function readRecoveryNotice(
  packet: Row,
  ws: Row,
  wanted: (path: string, bytes: number) => boolean,
) {
  const rows = packet.projectToolObservations;
  const reuse = new Map<string, number>();
  if (Array.isArray(rows)) {
    const visible = visibleReads(packet, ws);
    for (const [i, row] of rows.entries()) {
      const file = record(row) && visible.get(row.requestId);
      if (file && wanted(file.path, file.bytes) && typeof file.row.content === 'string')
        reuse.set(file.path, i);
    }
  }
  return {
    reason: 'READ_ALREADY_VISIBLE',
    executed: false,
    remainingRecoveryAttempts: 0,
    reuse: [...reuse.values()],
    next: reuse.size
      ? 'Reuse the indicated projectToolObservations indices. Edit, request missing evidence or finish. Another duplicate batch can stop the run.'
      : 'The skipped reads have no verified index here. Request missing evidence as needed.',
  };
}
