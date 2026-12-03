import { useEffect } from 'react';
import { canonicalJson } from '../../../../packages/contracts/src/index.js';
import type {
  ResearchDeliveryAcknowledgment,
  UserResearchView,
} from '../../../../packages/contracts/src/research.js';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import { refOf } from './research-labels.js';
import type { ResearchEvidenceProps } from './research-ui.js';
export function useResearchDelivery(
  task: UserTaskView,
  data: UserResearchView | null,
  loading: boolean,
  reviewAck: ResearchEvidenceProps['reviewAck'],
  ackCallback: { current: ResearchEvidenceProps['onReviewAck'] },
) {
  const taskId = task.view.task.id;
  const checkCurrent =
    !!data?.check &&
    !!data.dossier &&
    canonicalJson(data.check.dossier) === canonicalJson(refOf(data.dossier)) &&
    data.check.policyRevision === data.policy?.revision &&
    data.check.inputVersion === task.view.task.inputVersion &&
    data.check.contractVersion === task.view.task.contractVersion &&
    data.check.authorizationVersion === task.view.task.authorizationVersion &&
    data.check.ownerEpoch === task.view.task.ownerEpoch;
  const candidateCurrent =
    !!data?.deliveryCandidate &&
    !!task.state.candidate &&
    data.deliveryCandidate.turnId === task.state.candidate.turnId &&
    data.deliveryCandidate.artifactHash === task.state.candidate.artifactHash;
  const expectedAck: ResearchDeliveryAcknowledgment | null =
    data?.policy &&
    data.dossier &&
    data.check &&
    data.freshness === 'CURRENT' &&
    checkCurrent &&
    candidateCurrent &&
    data.allowedActions.acknowledge &&
    data.check.deliveryEligible &&
    task.state.candidate
      ? {
          policyRevision: data.policy.revision,
          dossier: refOf(data.dossier),
          checkId: data.check.id,
          acknowledgedUnknownCoverage: data.check.unknownCoverage,
          acknowledgedUnresolvedIds: data.draft?.unresolved.map((item) => item.id) ?? [],
          acknowledgedHypothesisIds:
            data.draft?.claims
              .filter((item) => item.type === 'HYPOTHESIS')
              .map((item) => item.id) ?? [],
        }
      : null;
  const expectedAckKey = expectedAck ? canonicalJson(expectedAck) : null;
  useEffect(() => {
    if (!data || loading) return;
    if (reviewAck && (!expectedAckKey || canonicalJson(reviewAck) !== expectedAckKey))
      ackCallback.current?.(null);
  }, [expectedAckKey, reviewAck, data, loading]);
  const acknowledgeChecked =
    !!reviewAck && !!expectedAckKey && canonicalJson(reviewAck) === expectedAckKey;
  const terminal = task.view.task.status === 'ACCEPTED' || task.view.task.status === 'CANCELLED';
  const acceptedReceipt =
    task.view.task.status === 'ACCEPTED' && data?.policy && data.dossier && data.check
      ? task.reviews.findLast((receipt) => {
          const delivery = receipt.researchDelivery;
          return (
            receipt.decision === 'APPROVE' &&
            receipt.taskId === taskId &&
            !!delivery &&
            delivery.policyRevision === data.policy!.revision &&
            delivery.policyArtifactHash === data.policy!.artifactHash &&
            canonicalJson(delivery.dossier) === canonicalJson(refOf(data.dossier!)) &&
            delivery.checkId === data.check!.id &&
            delivery.checkArtifactHash === data.check!.artifactHash &&
            delivery.candidateTurnId === receipt.turnId &&
            delivery.candidateArtifactHash === receipt.artifactHash &&
            receipt.turnId === task.state.candidate?.turnId &&
            receipt.artifactHash === task.state.candidate?.artifactHash
          );
        })
      : undefined;

  return { expectedAck, acknowledgeChecked, terminal, acceptedReceipt };
}
