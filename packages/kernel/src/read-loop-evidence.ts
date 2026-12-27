import { canonicalJson } from '../../contracts/src/index.js';
import type { UserToolRequest, UserTurnRecord } from '../../contracts/src/user-task.js';
import { WorkspaceToolCallSchema } from '../../contracts/src/workspace.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { confirmedEdit } from './edit-replay.js';
import { replayNativeCalls, rootRequestId, type RecordedCompletion } from './native-call-plan.js';
import { snapshotReceipt } from './tool-result-proofs.js';
import type { ModelResultFacts } from './user-result-types.js';

type Artifacts = Pick<ArtifactStore, 'read'>;
type RecordedResult = ModelResultFacts & { taskId: string; operationId: string };

// An isolated invalid sibling has no tool-request row. Verify the complete
// native batch on *both* sides of the comparison, including earlier refusals.
export function intactReadPlan(
  artifacts: Artifacts,
  turn: UserTurnRecord,
  facts: ModelResultFacts,
  group: readonly UserToolRequest[],
) {
  if (
    !facts.nativeCompletionHash ||
    !facts.terminal ||
    facts.hasErrors ||
    facts.toolProtocolError ||
    !facts.candidateArtifactHash ||
    turn.responseArtifactHash !== facts.candidateArtifactHash
  )
    return false;
  try {
    const completion = JSON.parse(
      artifacts.read(facts.nativeCompletionHash).toString('utf8'),
    ) as RecordedCompletion;
    if (completion.callPlan?.version !== 1 || completion.calls.length !== group.length)
      return false;
    const entries = replayNativeCalls(completion.callPlan, completion, turn.operationId);
    return (
      !!entries &&
      entries.every((entry, i) => {
        const r = group[i]!;
        const call = completion.calls[i]!;
        // A native call can omit the offset and byte ceiling. Compare the
        // same strict, defaulted call that admission hashed. Extra keys,
        // malformed values or a different effective range are not aliases.
        const read = WorkspaceToolCallSchema.safeParse({
          name: 'workspace.read',
          arguments: call.arguments,
        });
        return (
          'batchIndex' in entry &&
          !('rejection' in entry) &&
          entry.batchIndex === i &&
          !call.notDeclared &&
          ['workspace.read', 'workspace_read'].includes(call.name) &&
          read.success &&
          canonicalJson(read.data) === canonicalJson(r.call) &&
          entry.argsHash === r.argsHash &&
          r.id === rootRequestId(turn.operationId, i) &&
          r.capabilityManifestHash === turn.capabilityManifestHash &&
          r.sourceProposalHash === facts.candidateArtifactHash
        );
      })
    );
  } catch {
    return false;
  }
}

// The workspace may have changed outside this run. A historical success
// flag alone does not establish who published the head now being read.
export function publishedReadHead(
  artifacts: Artifacts,
  source: UserTurnRecord,
  r: UserToolRequest,
  head: UserToolRequest,
) {
  if (
    !head.workspaceId ||
    !head.revisionHash ||
    (r.batchIndex ?? 0) !== 0 ||
    r.id !== rootRequestId(source.operationId, 0) ||
    !r.consumedByTurn ||
    r.attempt < 1 ||
    r.ruleFingerprint !== head.ruleFingerprint ||
    r.capabilityManifestHash !== source.capabilityManifestHash ||
    !source.responseArtifactHash ||
    r.sourceProposalHash !== source.responseArtifactHash
  )
    return false;
  return confirmedEdit(artifacts, r, head.workspaceId)?.nextRevisionHash === head.revisionHash;
}

/** Pay for immutable history checks only when the candidate would be refused.
 * Missing historical evidence cannot justify withholding a new read. */
export function previousReadProof(store: Pick<Store, 'getRecord'>, artifacts: Artifacts) {
  return (source: UserTurnRecord, group: readonly UserToolRequest[]) => {
    const facts = store.getRecord<RecordedResult>('model-result', source.operationId);
    if (facts?.taskId !== source.taskId || facts.operationId !== source.operationId) return false;
    try {
      if (!intactReadPlan(artifacts, source, facts, group)) return false;
      return group.every((r) =>
        r.state === 'FAILED'
          ? r.reason === 'READ_ALREADY_VISIBLE'
          : !!r.receiptArtifactHash &&
            snapshotReceipt(artifacts, r, r.receiptArtifactHash).resultArtifactHash ===
              r.resultArtifactHash,
      );
    } catch {
      return false;
    }
  };
}
