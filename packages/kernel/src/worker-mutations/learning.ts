import { Engine } from '../engine.js';

import type { ControlMutationInput } from '../worker-mutation-types.js';
export interface LearningMutationsPorts {
  engine: Pick<
    Engine,
    'userExperience' | 'userMemoryControl' | 'userPublishPolicy' | 'userSelectPolicy'
  >;
}

export const LearningMutations = {
  'control.userExperience': (ports: LearningMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userExperience(input.input),
  'control.userMemoryControl': (ports: LearningMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userMemoryControl(input.input),
  'control.userPublishPolicy': (ports: LearningMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userPublishPolicy(input.input),
  'control.userSelectPolicy': (ports: LearningMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userSelectPolicy(input.input),
};
