import { Engine } from '../engine.js';

import type { ControlMutationInput } from '../worker-mutation-types.js';
export interface ReasoningMutationsPorts {
  engine: Pick<
    Engine,
    | 'userReasoningStart'
    | 'userReasoningControl'
    | 'userReasoningCheck'
    | 'userReasoningHandoff'
    | 'userReasoningAdopt'
    | 'userReasoningPolicyConfigure'
  >;
}

export const ReasoningMutations = {
  'control.userReasoningStart': (ports: ReasoningMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userReasoningStart(input.input),
  'control.userReasoningControl': (ports: ReasoningMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userReasoningControl(input.input),
  'control.userReasoningCheck': (ports: ReasoningMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userReasoningCheck(input.input),
  'control.userReasoningHandoff': (ports: ReasoningMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userReasoningHandoff(input.input),
  'control.userReasoningAdopt': (ports: ReasoningMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userReasoningAdopt(input.input),
  'control.userReasoningPolicyConfigure': (
    ports: ReasoningMutationsPorts,
    input: ControlMutationInput,
  ) => ports.engine.userReasoningPolicyConfigure(input.input),
};
