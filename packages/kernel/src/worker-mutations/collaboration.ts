import { Engine } from '../engine.js';

import type { ControlMutationInput } from '../worker-mutation-types.js';
export interface CollaborationMutationsPorts {
  engine: Pick<
    Engine,
    | 'userCollaborationConfigure'
    | 'userCollaborationDisable'
    | 'userClusterConfigure'
    | 'userClusterDisable'
    | 'userClusterAction'
  >;
}

export const CollaborationMutations = {
  'control.userCollaborationConfigure': (
    ports: CollaborationMutationsPorts,
    input: ControlMutationInput,
  ) => ports.engine.userCollaborationConfigure(input.input),
  'control.userCollaborationDisable': (
    ports: CollaborationMutationsPorts,
    input: ControlMutationInput,
  ) => ports.engine.userCollaborationDisable(input.input),
  'control.userClusterConfigure': (
    ports: CollaborationMutationsPorts,
    input: ControlMutationInput,
  ) => ports.engine.userClusterConfigure(input.input),
  'control.userClusterDisable': (ports: CollaborationMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userClusterDisable(input.input),
  'control.userClusterAction': (ports: CollaborationMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userClusterAction(input.input),
};
