import { randomUUID } from 'node:crypto';

import { type Command, type EvidenceReceipt, type Task } from '../../contracts/src/index.js';

import { ArtifactStore, type Store } from '../../storage/src/index.js';
import { checkArtifact } from '../../verification/src/index.js';

import type { TaskTransitionPort } from './task-transition-types.js';
/** evidence rules, invoked synchronously inside the caller's authority transaction. */
export class EvidenceAcceptanceTransitions {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private host: Pick<
      TaskTransitionPort,
      'active' | 'costBoundViolated' | 'fail' | 'operations' | 'save' | 'evidence'
    >,
  ) {}
  check(task: Task, command: Extract<Command, { type: 'evidence.check' }>): void {
    this.host.active(task);
    if (this.host.costBoundViolated(task.id))
      this.host.fail('BUDGET_EXCEEDED', 'Adapter cost-bound violation blocks evidence approval');
    const p = command.payload;
    const criterion = task.criteria.find((c) => c.id === p.criterionId);
    if (!criterion) this.host.fail('NOT_FOUND', 'Criterion not in current contract');
    const candidate = this.host
      .operations(task.id)
      .find(
        (op) =>
          op.artifactHash === p.artifactHash &&
          op.inputVersion === task.inputVersion &&
          op.contractVersion === task.contractVersion &&
          op.status === 'SUCCEEDED',
      );
    if (!candidate)
      this.host.fail('STALE_INPUT', 'No successful current-input operation produced this artifact');
    let result: ReturnType<typeof checkArtifact>;
    try {
      result = checkArtifact(criterion.checkerId, this.artifacts.read(p.artifactHash));
    } catch (error) {
      result = {
        status: 'HARNESS_ERROR',
        reason: error instanceof Error ? error.message : 'Checker failed',
        checkerVersion: 'unavailable',
      };
    }
    const receipt: EvidenceReceipt = {
      id: randomUUID(),
      taskId: task.id,
      criterionId: criterion.id,
      artifactHash: p.artifactHash,
      checkerId: criterion.checkerId,
      checkerVersion: result.checkerVersion,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      status: result.status,
      reason: result.reason,
      createdAt: new Date().toISOString(),
    };
    this.store.putRecord('evidence', receipt.id, receipt);
    task.status = 'VERIFYING';
    task.stopReason = result.status === 'PASS' ? null : result.status;
    this.host.save(task, 'EvidenceChecked', {
      receiptId: receipt.id,
      status: result.status,
      operationId: candidate.id,
    });
    return;
  }
  accept(task: Task): void {
    this.host.active(task);
    if (
      this.host
        .operations(task.id)
        .some((o) => ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(o.status))
    )
      this.host.fail('UNRESOLVED_OPERATION', 'Effects or costs remain unresolved');
    if (task.spent > task.budgetLimit || this.host.costBoundViolated(task.id))
      this.host.fail('BUDGET_EXCEEDED', 'Cost bound violated');
    const receipts: string[] = [];
    for (const criterion of task.criteria) {
      const receipt = this.host
        .evidence(task.id)
        .filter(
          (e) =>
            e.criterionId === criterion.id &&
            e.inputVersion === task.inputVersion &&
            e.contractVersion === task.contractVersion &&
            e.checkerId === criterion.checkerId,
        )
        .at(-1);
      if (!receipt || receipt.status !== 'PASS')
        this.host.fail('EVIDENCE_REQUIRED', `No current PASS for ${criterion.id}`);
      this.artifacts.read(receipt.artifactHash);
      receipts.push(receipt.id);
    }
    task.status = 'ACCEPTED';
    task.stopReason = null;
    task.frontier.unresolved = [];
    task.frontier.nextSteps = [];
    this.host.save(task, 'TaskAccepted', { receiptIds: receipts, adjudicator: 'kernel-g0-v1' });
    return;
  }
}
