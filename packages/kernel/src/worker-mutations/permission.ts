import { Engine } from '../engine.js';

import type { ControlMutationInput } from '../worker-mutation-types.js';
export interface PermissionMutationsPorts {
  engine: Pick<Engine, 'userApprovalConfigure' | 'userApprovalDecide' | 'userSetPermission'>;
}

export const PermissionMutations = {
  'control.userApprovalConfigure': (ports: PermissionMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userApprovalConfigure(input.input),
  'control.userApprovalDecide': (ports: PermissionMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userApprovalDecide(input.input),
  'control.userSetPermission': (ports: PermissionMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userSetPermission(input.input),
};
