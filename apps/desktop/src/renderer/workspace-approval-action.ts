import type { ApprovalRequest } from '../../../../packages/contracts/src/approval.js';
import type { UserWorkspaceController } from './user-workspace.js';
type Ports = Pick<UserWorkspaceController, 'approvals' | 'perform' | 'view'>;
export function createWorkspaceApprovalAction({
  approvals,
  perform,
  view,
}: Ports): (request: ApprovalRequest, decision: 'APPROVE' | 'DENY') => void {
  const decideApproval = (request: ApprovalRequest, decision: 'APPROVE' | 'DENY') => {
    if (!approvals.view) return;
    void perform('approval-' + request.id, async () => {
      await window.horae.decideUserApproval({
        taskId: view.task.id,
        approvalId: request.id,
        expectedPolicyRevision: approvals.view!.policy.revision,
        decision,
      });
      await approvals.refresh();
    });
  };
  return decideApproval;
}
