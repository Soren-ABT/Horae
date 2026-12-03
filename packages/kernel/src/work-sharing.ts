import { HoraeError } from '../../contracts/src/index.js';
import type { ClusterScope } from '../../contracts/src/cluster.js';
import type { CandidateVersion } from '../../contracts/src/candidates.js';
import type { Store } from '../../storage/src/index.js';
/** Sharing intent controls delivery; it does not certify statistical independence. */
export class WorkSharingAuthority {
  constructor(private store: Store) {}
  isolated(scope: ClusterScope) {
    const run = this.store.getRecord<{ runId: string | null }>('user-state', scope.taskId)?.runId;
    const policyHash =
      (run
        ? this.store.getRecord<{ policyHash: string }>('runtime-run-policy', run)?.policyHash
        : null) ??
      this.store.getRecord<{ hash: string }>('task-policy-selection', scope.taskId)?.hash;
    const policy = policyHash
      ? this.store.getRecord<{ manifest: { delegation?: { sharing: string } } }>(
          'harness-policy',
          policyHash,
        )
      : null;
    if (policy?.manifest.delegation?.sharing !== 'PURPOSE_BOUND') return false;
    return (
      scope.packet?.purpose === 'CANDIDATE_EXPLORATION' &&
      !this.store
        .listRecords<CandidateVersion>('candidate-version')
        .some(
          (c) =>
            c.scopeId === scope.id &&
            c.createdSequence >
              (this.store.getRecord<{ createdSequence: number }>(
                'work-plan',
                scope.packet.planVersion ?? '',
              )?.createdSequence ?? 0),
        )
    );
  }
  assert(scope: ClusterScope, information: 'FACT' | 'CONCLUSION' | 'CONSTRAINT') {
    if (information === 'CONCLUSION' && this.isolated(scope))
      throw new HoraeError(
        'EXPLORATION_CONCLUSION_WITHHELD',
        'Submit the first candidate before receiving peer conclusions; share necessary facts and corrections immediately',
      );
  }
  assertArtifacts(scope: ClusterScope) {
    if (!this.isolated(scope)) return;
    const peers = this.store
      .recordsForTask<CandidateVersion>('candidate-version', scope.taskId)
      .filter((c) => c.scopeId !== scope.id);
    if (scope.packet.artifactHashes.some((h) => peers.some((c) => c.artifactHash === h)))
      this.assert(scope, 'CONCLUSION');
  }
  disclosed(
    taskId: string,
    scopeId: string,
    operationId: string,
    hashes: string[],
    reason: string,
  ) {
    if (hashes.length)
      this.store.putRecord('work-disclosure', `${operationId}:${reason}`, {
        taskId,
        scopeId,
        operationId,
        hashes: [...new Set(hashes)],
        reason,
      });
  }
  exposure(scopeId: string) {
    const delivered = this.store
      .listRecords<{ scopeId: string; operationId: string; hashes: string[]; reason: string }>(
        'work-disclosure',
      )
      .filter(
        (d) =>
          d.scopeId === scopeId &&
          ['DISPATCHED', 'SUCCEEDED', 'FAILED', 'UNKNOWN'].includes(
            this.store.getRecord<{ status: string }>('operation', d.operationId)?.status ?? '',
          ),
      );
    for (const read of this.store
      .listRecords<{ scopeId: string; operationId: string; version: string }>('evidence-view-read')
      .filter((r) => r.scopeId === scopeId))
      delivered.push({
        scopeId,
        operationId: read.operationId,
        hashes: [read.version],
        reason: 'EVIDENCE_VIEW_READ',
      });
    return {
      deliveries: delivered,
      blindness: delivered.length ? 'PEER_INFORMATION_DISCLOSED' : 'NO_PEER_DISCLOSURE_RECORDED',
      independence: 'NOT_ESTABLISHED',
    };
  }
}
