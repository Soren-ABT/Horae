import { Engine } from '../engine.js';

import type { ControlMutationInput } from '../worker-mutation-types.js';
export interface WorkspaceMutationsPorts {
  engine: Pick<
    Engine,
    | 'userBindProject'
    | 'userRevokeProject'
    | 'userEnableWorkspace'
    | 'userAddWorkspaceRoot'
    | 'userRevokeWorkspace'
    | 'userReviewWorkspace'
    | 'userRevertChangeSet'
    | 'userRewindSession'
  >;
}

export const WorkspaceMutations = {
  'control.userBindProject': (ports: WorkspaceMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userBindProject(input.input),
  'control.userRevokeProject': (ports: WorkspaceMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userRevokeProject(input.input),
  'control.userEnableWorkspace': (ports: WorkspaceMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userEnableWorkspace(input.input),
  'control.userAddWorkspaceRoot': (ports: WorkspaceMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userAddWorkspaceRoot(input.input),
  'control.userRevokeWorkspace': (ports: WorkspaceMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userRevokeWorkspace(input.input),
  'control.userReviewWorkspace': (ports: WorkspaceMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userReviewWorkspace(input.input),
  'control.changeSetRevert': (ports: WorkspaceMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userRevertChangeSet(input.input),
  'control.rewindSession': (ports: WorkspaceMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userRewindSession(input.input),
};
