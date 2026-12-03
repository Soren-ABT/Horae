import type { AttachmentAssociation } from '../../../../packages/contracts/src/attachments.js';
import type { UserWorkspaceController } from './user-workspace.js';
type Ports = Pick<UserWorkspaceController, 'cancelled' | 'view' | 'isPending' | 'perform'>;
export function createWorkspaceAttachmentAction({
  cancelled,
  view,
  isPending,
  perform,
}: Ports): (association: AttachmentAssociation) => void {
  const revokeAttachment = (association: AttachmentAssociation) => {
    if (cancelled || view.task.status === 'ACCEPTED' || isPending('revoke-attachment')) return;
    void perform('revoke-attachment', () =>
      window.horae.revokeUserAttachment({
        taskId: view.task.id,
        associationId: association.id,
        expectedRevision: view.task.revision,
        expectedAuthorizationVersion: view.task.authorizationVersion,
      }),
    );
  };
  return revokeAttachment;
}
