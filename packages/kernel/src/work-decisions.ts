import type { Store } from '../../storage/src/index.js';
import type { UserToolRequest } from '../../contracts/src/user-task.js';
import type { CandidateVersion } from '../../contracts/src/candidates.js';
import type { ClusterScope } from '../../contracts/src/cluster.js';
import {
  decisionDeliveries,
  decisionToolObservations,
  orderedWorkDecisions,
  type WorkDecision,
} from './work-decision-reads.js';
/** Update decisions from action receipts; a proposal alone never becomes a completed action. */
export function decisionFeedback(store: Store, taskId: string, scopeId: string | null = null) {
  const decisions = orderedWorkDecisions(store, taskId, scopeId);
  if (!decisions.length) return [];
  const taskTools = store.recordsForTask<UserToolRequest>('user-tool-request', taskId);
  const taskCandidates = store.recordsForTask<CandidateVersion>('candidate-version', taskId);
  const taskScopes = store.recordsForTask<ClusterScope>('cluster-scope', taskId);
  const sync = decisionToolObservations(store, taskId);
  const finalDelivery = decisionDeliveries(store, taskId);
  const latest = new Map<string | null, { decision: WorkDecision; sequence: number }>();
  for (const entry of decisions) if (entry.sequence) latest.set(entry.decision.scopeId, entry);
  return decisions.map(({ decision: d, sequence }) => {
    const tools = taskTools.filter((t) => t.sourceOperationId === d.operationId);
    const candidates = taskCandidates.filter((c) => c.operationId === d.operationId);
    const scopes = taskScopes.filter((s) => s.packet.planVersion === d.planVersion);
    const currentView = store.getRecord<{
      sources: Array<{ artifactHash: string; contentHash: string }>;
    }>('runtime-context-view', d.operationId);
    const alreadySeen = new Set(
      currentView?.sources.flatMap((s) => [s.artifactHash, s.contentHash]),
    );
    const observations = [
      ...tools
        .filter((t) => t.state === 'SUCCEEDED' && t.resultArtifactHash)
        .map((t) => t.resultArtifactHash!),
      ...(sync.get(d.operationId) ?? []),
    ];
    const subsequent = latest.get(d.scopeId);
    const output = {
      ...d,
      toolResults: tools.map((t) => ({
        id: t.id,
        state: t.state,
        resultHash: t.resultArtifactHash,
        receiptHash: t.receiptArtifactHash,
      })),
      candidateIds: candidates.map((c) => c.id),
      workStates: scopes.map((s) => ({ id: s.id, state: s.state, reason: s.reason })),
      observationHashes: [...new Set(observations)],
      newObservationHashes: [...new Set(observations.filter((h) => !alreadySeen.has(h)))],
      decisionChanged:
        sequence > 0 && subsequent && subsequent.sequence > sequence
          ? subsequent.decision.actualAction !== d.actualAction
          : null,
      causalImprovement: 'REQUIRES_CONTROLLED_HELDOUT_COMPARISON',
      finalDelivery,
      outcome: candidates.length
        ? 'CANDIDATE_RECORDED'
        : tools.some((t) => t.state === 'FAILED')
          ? 'EXECUTION_FAILED'
          : tools.length && tools.every((t) => t.state === 'SUCCEEDED')
            ? 'TOOLS_SETTLED'
            : 'NO_COMPLETED_ACTION_RECEIPT',
    };
    if (JSON.stringify(d) !== JSON.stringify(output))
      store.putRecord('work-decision', d.operationId, output);
    return output;
  });
}
