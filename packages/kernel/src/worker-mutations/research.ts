import { Engine } from '../engine.js';

import type { ControlMutationInput } from '../worker-mutation-types.js';
export interface ResearchMutationsPorts {
  engine: Pick<
    Engine,
    'userEnableResearch' | 'userProposeResearch' | 'userPatchResearch' | 'userCheckResearch'
  >;
}

export const ResearchMutations = {
  'control.userResearchEnable': (ports: ResearchMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userEnableResearch(input.input),
  'control.userResearchPropose': (ports: ResearchMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userProposeResearch(input.input),
  'control.userResearchPatch': (ports: ResearchMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userPatchResearch(input.input),
  'control.userResearchCheck': (ports: ResearchMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userCheckResearch(input.input),
};
