import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ModelExecutionRecord } from '../../contracts/src/model-execution.js';
import type { UserToolRequest, UserTurnRecord } from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { editArgumentsMatch, editIdentity, recordedEditResult } from './edit-replay.js';
import { replayNativeCalls, rootRequestId, type RecordedCompletion } from './native-call-plan.js';
import type { ModelResultFacts, UserResultContext } from './user-result-types.js';
import { issuedCodingChat } from './coding-chat-receipts.js';
import { nativeCurrentPacket } from './native-current-packet.js';
import { intactRootRequest } from './loop-request.js';

type Artifacts = Pick<ArtifactStore, 'read'>;
type RecordedFacts = ModelResultFacts & { taskId: string; operationId: string };
const applied = new Set(['WORKSPACE_EDIT_ALREADY_APPLIED', 'WORKSPACE_EDIT_PARTIALLY_APPLIED']);
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
// These conflicts are determined by the immutable revision and arguments.
// Disk conflicts, approval outcomes and executor failures may be transient.
const deterministic = new Set([
  'WORKSPACE_FILE_CONFLICT',
  'WORKSPACE_REVISION_CONFLICT',
  'WORKSPACE_PATH_COLLISION',
  'WORKSPACE_PATCH_CONFLICT',
  'WORKSPACE_REPLACE_NOT_UNIQUE',
  'WORKSPACE_REPLACE_SPLITS_CRLF',
  'WORKSPACE_NO_CHANGE',
]);

function rootEdit(turn: UserTurnRecord) {
  return (
    turn.status === 'SETTLED' &&
    turn.proposalKind === 'tool' &&
    !turn.reasoning &&
    !turn.collaboration &&
    !turn.duringDialogue &&
    !turn.dialogueReportWorkUnitId &&
    !turn.legacyDialogueReportWorkUnitId &&
    !turn.reasoningAdvisory
  );
}

function singleEdit(
  artifacts: Artifacts,
  t: UserTurnRecord,
  f: ModelResultFacts,
  r: UserToolRequest,
  requireDisjoint = false,
) {
  if (
    !f.terminal ||
    f.hasErrors ||
    f.toolProtocolError ||
    !f.candidateArtifactHash ||
    t.responseArtifactHash !== f.candidateArtifactHash ||
    r.sourceProposalHash !== f.candidateArtifactHash ||
    r.sourceTurnId !== t.id ||
    r.sourceOperationId !== t.operationId ||
    (r.consumer &&
      (r.consumer.taskId !== t.taskId ||
        r.consumer.runId !== t.runId ||
        r.consumer.scopeId ||
        r.consumer.workUnitId)) ||
    r.id !== rootRequestId(t.operationId, 0) ||
    (r.batchIndex ?? 0) !== 0 ||
    r.capabilityManifestHash !== t.capabilityManifestHash
  )
    return false;
  if (!f.nativeCompletionHash) return !requireDisjoint && f.reason === 'complete';
  // A malformed native sibling can be absent from the request ledger.
  // Do not short-circuit a mixed proposal. An atomic call plan may have
  // several wire ids, all bound to the very same transaction.
  const completion = JSON.parse(
    artifacts.read(f.nativeCompletionHash).toString('utf8'),
  ) as RecordedCompletion;
  if (
    requireDisjoint &&
    (f.reason !== 'tool_calls' ||
      completion.provider !== 'openai' ||
      (completion.callPlan?.version !== 3 && completion.callPlan?.version !== 4))
  )
    return false;
  const entries = replayNativeCalls(completion.callPlan, completion, t.operationId);
  return (
    !!entries?.length &&
    (completion.callPlan?.version === 2 ||
      completion.callPlan?.version === 3 ||
      completion.callPlan?.version === 4 ||
      (completion.calls.length === 1 &&
        isDeepStrictEqual(completion.calls[0]!.arguments, r.call.arguments))) &&
    completion.calls.every((c) => c.name === 'workspace_edit' && !c.notDeclared) &&
    entries.every(
      (entry) => 'batchIndex' in entry && entry.batchIndex === 0 && entry.argsHash === r.argsHash,
    )
  );
}

// consumedByTurn only records selection by the context compiler. A native
// provider receives its own final projection, which may omit or abbreviate
// that evidence. Never fall back to the unprojected prompt for native calls.
function observedConflict(
  store: Store,
  artifacts: Artifacts,
  turn: UserTurnRecord,
  prev: UserToolRequest,
) {
  const execution = store.getRecord<ModelExecutionRecord>('model-execution', turn.operationId);
  if (!execution || !intactRootRequest(artifacts, turn, execution)) return false;
  const { request } = execution;
  const payload: unknown = request.native
    ? (issuedCodingChat(request)?.packet ?? nativeCurrentPacket(request.native)?.packet)
    : JSON.parse(
        request.prompt.match(/(?:^|\n)BEGIN_TASK_PACKET\n([^\n]+)\nEND_TASK_PACKET/)?.[1] ?? 'null',
      );
  if (
    !record(payload) ||
    payload.mode !== 'coding' ||
    !record(payload.rootAuthority) ||
    payload.readOnly ||
    payload.reasoning ||
    payload.scopeId ||
    payload.ongoingDiscussion ||
    payload.dialogueReports ||
    payload.taskId !== turn.taskId ||
    payload.turnId !== turn.id ||
    payload.turnOrdinal !== turn.ordinal ||
    payload.inputVersion !== turn.inputVersion ||
    payload.contractVersion !== turn.contractVersion ||
    !record(payload.workspaceAccess) ||
    !Array.isArray(payload.projectToolObservations) ||
    (payload.omittedToolObservations !== undefined &&
      (!Array.isArray(payload.omittedToolObservations) ||
        payload.omittedToolObservations.some((row) => record(row) && row.requestId === prev.id))) ||
    (payload.recalledToolRequestIds !== undefined &&
      (!Array.isArray(payload.recalledToolRequestIds) ||
        payload.recalledToolRequestIds.includes(prev.id)))
  )
    return false;
  const ws = payload.workspaceAccess;
  if (
    ws.state !== 'ACTIVE' ||
    ws.id !== prev.workspaceId ||
    ws.revisionHash !== prev.revisionHash ||
    ws.snapshotId !== prev.snapshotId ||
    ws.manifestHash !== prev.manifestHash ||
    ws.authorizationVersion !== prev.authorizationVersion ||
    ws.capabilityManifestHash !== turn.capabilityManifestHash ||
    !Array.isArray(ws.allowedTools) ||
    !ws.allowedTools.includes('workspace.edit')
  )
    return false;
  const matches = payload.projectToolObservations.filter(
    (row) => record(row) && row.requestId === prev.id,
  );
  const row = matches[0];
  return (
    matches.length === 1 &&
    record(row) &&
    row.name === 'workspace.edit' &&
    row.status === 'CONFLICT' &&
    row.authority === 'untrusted-source-evidence' &&
    row.required === true &&
    row.currentVersion === true &&
    row.recalled === false &&
    row.workspaceId === ws.id &&
    row.snapshotId === ws.snapshotId &&
    row.manifestHash === ws.manifestHash &&
    row.revisionHash === ws.revisionHash &&
    row.resultRevisionHash === ws.revisionHash &&
    row.inputVersion === prev.inputVersion &&
    row.contractVersion === prev.contractVersion &&
    row.authorizationVersion === prev.authorizationVersion &&
    row.resultArtifactHash === prev.resultArtifactHash &&
    row.receiptArtifactHash === prev.receiptArtifactHash &&
    !('contentReference' in row) &&
    typeof row.content === 'string' &&
    createHash('sha256').update(row.content).digest('hex') === prev.resultArtifactHash
  );
}

/** Intercept only the immediately repeated, already observed conflict.
 * A different base, an intervening observation or a new run permits retry. */
export function inspectEditLoop(
  store: Store,
  artifacts: Artifacts,
  ctx: UserResultContext,
  batch: readonly UserToolRequest[],
) {
  const { task, run, turn, parsed, facts } = ctx;
  const r = batch[0];
  if (
    task.mode !== 'coding' ||
    run.state !== 'ACTIVE' ||
    !rootEdit(turn) ||
    parsed?.coordination ||
    ctx.toolProtocolError ||
    !facts.terminal ||
    facts.hasErrors ||
    batch.length !== 1 ||
    r?.call.name !== 'workspace.edit' ||
    !r.workspaceId ||
    !r.revisionHash ||
    turn.runId !== run.id ||
    ctx.state.runId !== run.id ||
    turn.taskId !== task.id ||
    turn.operationId !== ctx.operationId ||
    task.inputVersion !== turn.inputVersion ||
    task.contractVersion !== turn.contractVersion ||
    task.inputVersion !== r.inputVersion ||
    task.contractVersion !== r.contractVersion ||
    task.authorizationVersion !== r.authorizationVersion ||
    !task.allowedCapabilities.includes('workspace.edit') ||
    r.taskId !== task.id
  )
    return;
  const rows = store.db
    .prepare(
      `
    SELECT json FROM records
    WHERE kind='user-turn' AND json_extract(json,'$.taskId')=?
    AND json_extract(json,'$.runId')=? AND json_extract(json,'$.ordinal')=? LIMIT 2
  `,
    )
    .all(task.id, run.id, turn.ordinal - 1) as { json: string }[];
  if (rows.length !== 1) return;
  const before = JSON.parse(rows[0]!.json) as UserTurnRecord;
  if (
    !rootEdit(before) ||
    before.inputVersion !== turn.inputVersion ||
    before.contractVersion !== turn.contractVersion
  )
    return;
  const prev = store.getRecord<UserToolRequest>(
    'user-tool-request',
    rootRequestId(before.operationId, 0),
  );
  if (
    prev?.call?.name !== 'workspace.edit' ||
    prev.state !== 'FAILED' ||
    prev.resultStatus !== 'CONFLICT' ||
    !prev.reason ||
    prev.consumedByTurn !== turn.id ||
    prev.taskId !== r.taskId ||
    prev.workspaceId !== r.workspaceId ||
    prev.revisionHash !== r.revisionHash ||
    prev.snapshotId !== r.snapshotId ||
    prev.manifestHash !== r.manifestHash ||
    prev.inputVersion !== r.inputVersion ||
    prev.contractVersion !== r.contractVersion ||
    prev.authorizationVersion !== r.authorizationVersion ||
    prev.ruleFingerprint !== r.ruleFingerprint ||
    prev.consumer?.scopeId !== r.consumer?.scopeId ||
    prev.consumer?.workUnitId !== r.consumer?.workUnitId ||
    store.getRecord('user-tool-request', rootRequestId(before.operationId, 1))
  )
    return;
  const local = applied.has(prev.reason);
  if (!local && !deterministic.has(prev.reason)) return;
  const prior = store.getRecord<RecordedFacts>('model-result', before.operationId);
  if (!prior || prior.taskId !== task.id || prior.operationId !== before.operationId) return;
  try {
    let reorderedNoChange = false;
    if (prev.argsHash !== r.argsHash) {
      const a = prev.call.arguments,
        b = r.call.arguments;
      if (a.edits.length !== b.edits.length) return;
      // An empty manifest diff precedes disk publication. Reordering the same
      // disjoint writes cannot change those bytes on the same frozen head.
      // Only a local already-applied receipt can also ignore the outer revision.
      reorderedNoChange =
        prev.reason === 'WORKSPACE_NO_CHANGE' &&
        a.edits.length > 1 &&
        a.edits.every((e) => e.op === 'write' || e.op === 'replace' || e.op === 'patch') &&
        a.expectedRevisionHash === r.revisionHash &&
        b.expectedRevisionHash === r.revisionHash;
      if (local || reorderedNoChange) {
        const next = b.edits.map(editIdentity).sort();
        if (
          a.edits
            .map(editIdentity)
            .sort()
            .some((e, i) => next[i] !== e)
        )
          return;
      } else {
        // Every hunk is located on the original file. Hunk order alone cannot
        // resolve a conflict. Keep the file order and all preconditions exact.
        if (
          a.expectedRevisionHash !== b.expectedRevisionHash ||
          !a.edits.some((e) => e.op === 'patch') ||
          a.edits.some((e, i) => editIdentity(e) !== editIdentity(b.edits[i]!))
        )
          return;
      }
    }
    if (
      !singleEdit(artifacts, turn, facts, r, reorderedNoChange) ||
      !singleEdit(artifacts, before, prior, prev, reorderedNoChange) ||
      !editArgumentsMatch(r)
    )
      return;
    const result = recordedEditResult(artifacts, prev, local);
    if (
      result?.status === 'CONFLICT' &&
      result.payload.kind === 'error' &&
      result.payload.code === prev.reason &&
      observedConflict(store, artifacts, turn, prev)
    )
      return 'EDIT_LOOP_STALLED' as const;
  } catch {
    // Inconclusive history cannot deny admission. The ordinary executor
    // still checks revision, target hashes, permissions and atomicity.
    return;
  }
}
