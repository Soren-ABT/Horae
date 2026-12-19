import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import type { UserToolRequest, WorkProposal } from '../../contracts/src/user-task.js';
import type { ClusterScope, ClusterTurn } from '../../contracts/src/cluster.js';
import type { KnowledgeBinding } from '../../contracts/src/knowledge.js';
import type { RuntimeContextView } from '../../contracts/src/context-runtime.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';

export interface ScopeToolResult {
  authorizationVersion?: number;
  inputVersion?: number;
  contractVersion?: number;
  taskId?: string;
  planId?: string;
  scopeId: string;
  scopeEpoch?: number;
  turn: number;
  artifactHash: string;
  requestId?: string;
  receiptArtifactHash?: string;
  knowledge?: KnowledgeBinding;
  call?: WorkProposal['tool'];
  resultId?: string;
  resultSequence?: number;
}

function sourceVersions(store: Store, id: string, result: ScopeToolResult, scope?: ClusterScope) {
  const taskId = result.taskId ?? scope?.taskId ?? null;
  const planId = result.planId ?? scope?.planId ?? null;
  if (scope && ((scope.taskId ?? null) !== taskId || (scope.planId ?? null) !== planId))
    throw new HoraeError(
      'TOOL_RESULT_SOURCE_MISMATCH',
      'The receipt refers to another task or plan',
    );
  const requestId = result.requestId ?? id;
  const request = store.getRecord<UserToolRequest>('user-tool-request', requestId);
  if (request) {
    if (
      (request.id !== undefined && request.id !== requestId) ||
      (taskId !== null && request.taskId !== taskId)
    )
      throw new HoraeError(
        'TOOL_RESULT_SOURCE_MISMATCH',
        'The tool request belongs to another task',
      );
    const mapping = store.getRecord<Pick<ClusterTurn, 'planId' | 'scopeId' | 'scopeEpoch'>>(
      'cluster-tool-scope',
      requestId,
    );
    const turn = request.sourceTurnId
      ? store.getRecord<ClusterTurn>('cluster-turn', request.sourceTurnId)
      : undefined;
    if (
      turn &&
      (turn.taskId !== request.taskId ||
        (turn.id !== undefined && turn.id !== request.sourceTurnId) ||
        !request.sourceOperationId ||
        turn.operationId !== request.sourceOperationId)
    )
      throw new HoraeError(
        'TOOL_RESULT_SOURCE_MISMATCH',
        'The recorded turn did not issue this tool request',
      );
    const origins = [mapping, turn].filter((origin) => origin !== undefined);
    if (
      !origins.length ||
      origins.some(
        (origin) =>
          origin.scopeId !== result.scopeId ||
          (origin.scopeEpoch ?? 1) !== epoch(result) ||
          (planId !== null && origin.planId !== planId),
      )
    )
      throw new HoraeError(
        'TOOL_RESULT_SOURCE_MISMATCH',
        'The tool request belongs to another execution scope',
      );
    return request;
  }
  const row = store.db
    .prepare(
      `SELECT json FROM records WHERE kind='cluster-turn'
      AND json_extract(json,'$.scopeId')=? AND json_extract(json,'$.ordinal')=?
      AND coalesce(json_extract(json,'$.scopeEpoch'),1)=?
      AND (? IS NULL OR json_extract(json,'$.taskId')=?)
      AND (? IS NULL OR json_extract(json,'$.planId')=?) ORDER BY id LIMIT 1`,
    )
    .get(result.scopeId, result.turn, epoch(result), taskId, taskId, planId, planId) as
    { json: string } | undefined;
  return row ? (JSON.parse(row.json) as ClusterTurn) : undefined;
}

/** Called in the same actor transaction as the tool receipt. A replay keeps its original order. */
export function putScopeToolResult(store: Store, id: string, result: ScopeToolResult): void {
  const existing = store.getRecord<ScopeToolResult>('cluster-tool-result', id);
  if (existing) {
    const {
      resultId: _id,
      resultSequence: _sequence,
      inputVersion,
      contractVersion,
      authorizationVersion,
      ...previous
    } = existing;
    const {
      inputVersion: input = inputVersion,
      contractVersion: contract = contractVersion,
      authorizationVersion: authorization = authorizationVersion,
      ...submitted
    } = result;
    if (
      input !== inputVersion ||
      contract !== contractVersion ||
      authorization !== authorizationVersion ||
      canonicalJson(previous) !== canonicalJson(submitted)
    )
      throw new HoraeError(
        'TOOL_RESULT_ID_CONFLICT',
        'Tool result identity already has a different receipt',
      );
    return;
  }
  const scope = store.getRecord<ClusterScope>('cluster-scope', result.scopeId);
  const source = sourceVersions(store, id, result, scope);
  if (source)
    result = {
      ...result,
      authorizationVersion: source.authorizationVersion,
      inputVersion: source.inputVersion,
      contractVersion: source.contractVersion,
    };
  const resultSequence = store.appendEvent({
    taskId: result.taskId ?? scope?.taskId ?? null,
    type: 'cluster.toolResultRecorded',
    payload: { resultId: id, scopeId: result.scopeId, artifactHash: result.artifactHash },
  });
  store.putRecord('cluster-tool-result', id, { ...result, resultId: id, resultSequence });
}

function epoch(result: ScopeToolResult): number {
  return result.scopeEpoch ?? 1;
}

/** Legacy ordinals establish causality; hashes are only a stable display order within an unknown tie. */
export function orderedScopeToolResults(store: Store, scopeId: string): ScopeToolResult[] {
  const rows = store.db
    .prepare(
      "SELECT id,json FROM records WHERE kind='cluster-tool-result' AND json_extract(json,'$.scopeId')=?",
    )
    .all(scopeId) as Array<{ id: string; json: string }>;
  return rows
    .map((row) => {
      const value = JSON.parse(row.json) as ScopeToolResult;
      return { ...value, resultId: value.resultId ?? row.id };
    })
    .filter((result) => result.scopeId === scopeId)
    .sort((a, b) => {
      if (a.resultSequence !== undefined && b.resultSequence !== undefined)
        return a.resultSequence - b.resultSequence;
      if (a.resultSequence !== undefined) return 1;
      if (b.resultSequence !== undefined) return -1;
      return epoch(a) - epoch(b) || a.turn - b.turn || a.artifactHash.localeCompare(b.artifactHash);
    });
}

function sameBatch(a: ScopeToolResult, b: ScopeToolResult): boolean {
  return epoch(a) === epoch(b) && a.turn === b.turn;
}

export function scopeToolWindow(
  store: Store,
  scopeId: string,
  limit = 8,
  visible: (result: ScopeToolResult) => boolean = () => true,
) {
  const ordered = orderedScopeToolResults(store, scopeId).filter(visible);
  let start = Math.max(0, ordered.length - limit);
  // Each issued batch is an indivisible group, including legacy ties without a sequence.
  while (start > 0 && start < ordered.length && sameBatch(ordered[start - 1]!, ordered[start]!))
    start--;
  const calls = ordered.filter((result) => result.call !== undefined);
  const last = calls.at(-1);
  const lastCalls = last
    ? calls.filter((result) => sameBatch(result, last)).map((result) => result.call!)
    : [];
  return { ordered, recent: ordered.slice(start), lastCalls };
}

function deliveredResults(store: Store, artifacts: ArtifactStore, turn: ClusterTurn) {
  // Prefer the runtime disclosure ledger over reparsing several large packets per step.
  const view =
    turn.operationId &&
    store.getRecord<RuntimeContextView>('runtime-context-view', turn.operationId);
  if (view && view.ownSources) {
    if (
      view.taskId !== turn.taskId ||
      view.scopeId !== turn.scopeId ||
      view.turnId !== turn.id ||
      view.contextArtifactHash !== turn.contextArtifactHash ||
      view.authorizationVersion !== turn.authorizationVersion ||
      view.inputVersion !== turn.inputVersion ||
      view.contractVersion !== turn.contractVersion
    )
      return new Set<string>();
    return new Set(
      view.ownSources
        .filter(
          (s) =>
            s.kind === 'tool' &&
            s.exposure === 'CONTENT' &&
            s.offsetBytes === 0 &&
            s.contentHash === s.artifactHash,
        )
        .map((s) => canonicalJson([s.id, s.artifactHash])),
    );
  }
  const { packet } = JSON.parse(artifacts.read(turn.contextArtifactHash).toString('utf8'));
  if (
    packet?.taskId !== turn.taskId ||
    packet.planId !== turn.planId ||
    packet.scopeId !== turn.scopeId ||
    packet.scopeEpoch !== turn.scopeEpoch ||
    packet.authorizationVersion !== turn.authorizationVersion ||
    packet.inputVersion !== turn.inputVersion ||
    packet.contractVersion !== turn.contractVersion ||
    !Array.isArray(packet.toolResults)
  )
    return new Set<string>();
  return new Set<string>(
    packet.toolResults.map((row: { requestId?: string; artifactHash: string }) =>
      canonicalJson([row.requestId ?? row.artifactHash, row.artifactHash]),
    ),
  );
}

/** Retire a whole batch only after a later settled worker actually received its results.
 * A directory entry, a failed dispatch or another worker's view is not disclosure. */
export function disclosedToolCuts(
  store: Store,
  artifacts: ArtifactStore,
  scope: ClusterScope,
  recent: ScopeToolResult[],
) {
  const cuts: number[] = [];
  if (recent.length < 2) return cuts;
  const completed = store
    .recordsForTask<ClusterTurn>('cluster-turn', scope.taskId)
    .filter(
      (t) =>
        t.scopeId === scope.id &&
        t.planId === scope.planId &&
        t.observed &&
        t.status === 'SETTLED' &&
        t.scopeEpoch === scope.epoch &&
        t.responseArtifactHash,
    )
    .sort((a, b) => a.ordinal - b.ordinal);
  const delivered = new Map<string, Set<string>>();
  for (let i = 0; i < recent.length - 1; i++) {
    const receipt = recent[i]!;
    if (epoch(receipt) !== scope.epoch) break;
    const next = completed.find(
      (t) =>
        t.ordinal > receipt.turn &&
        t.authorizationVersion === receipt.authorizationVersion &&
        t.inputVersion === receipt.inputVersion &&
        t.contractVersion === receipt.contractVersion,
    );
    if (!next) break;
    if (!delivered.has(next.id)) delivered.set(next.id, deliveredResults(store, artifacts, next));
    if (
      !delivered
        .get(next.id)!
        .has(canonicalJson([receipt.requestId ?? receipt.artifactHash, receipt.artifactHash]))
    )
      break;
    if (!sameBatch(receipt, recent[i + 1]!)) cuts.push(i + 1);
  }
  return cuts;
}
