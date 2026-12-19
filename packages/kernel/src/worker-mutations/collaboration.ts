import { Engine } from '../engine.js';

import type { ControlMutationInput } from '../worker-mutation-types.js';
export interface CollaborationMutationsPorts {
  engine: Pick<
    Engine,
    | 'userClusterConfigure'
    | 'userClusterDisable'
    | 'userClusterAction'
  >;
}

export const CollaborationMutations = {
  'control.userClusterConfigure': (
    ports: CollaborationMutationsPorts,
    input: ControlMutationInput,
  ) => ports.engine.userClusterConfigure(input.input),
  'control.userClusterDisable': (ports: CollaborationMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userClusterDisable(input.input),
  'control.userClusterAction': (ports: CollaborationMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userClusterAction(input.input),
};
