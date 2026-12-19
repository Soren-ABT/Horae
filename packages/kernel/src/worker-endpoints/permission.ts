import { Engine } from '../engine.js';

export interface PermissionRequestsPorts {
  engine: Pick<Engine, 'userPermissionGet' | 'userApprovalList' | 'userApprovalEditPreview'>;
}

export const PermissionRequests = {
  'control.approvalEditPreview': (ports: PermissionRequestsPorts, payload?: unknown) =>
    ports.engine.userApprovalEditPreview(payload),
  'control.userPermission': async (ports: PermissionRequestsPorts, payload?: unknown) =>
    ports.engine.userPermissionGet(payload),
  'control.userApprovals': async (ports: PermissionRequestsPorts, payload?: unknown) =>
    ports.engine.userApprovalList(payload),
};
