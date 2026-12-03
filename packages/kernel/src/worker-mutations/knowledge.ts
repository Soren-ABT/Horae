import { Engine } from '../engine.js';

import type { ControlMutationInput } from '../worker-mutation-types.js';
export interface KnowledgeMutationsPorts {
  engine: Pick<Engine, 'userBindKnowledge' | 'userRevokeKnowledge'>;
}

export const KnowledgeMutations = {
  'control.userBindKnowledge': (ports: KnowledgeMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userBindKnowledge(input.input),
  'control.userRevokeKnowledge': (ports: KnowledgeMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userRevokeKnowledge(input.input),
};
