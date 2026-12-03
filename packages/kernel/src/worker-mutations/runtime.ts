import { Engine } from '../engine.js';

import type { ControlMutationInput } from '../worker-mutation-types.js';
export interface RuntimeMutationsPorts {
  resourceTaskOpen: (input: unknown) => unknown;
  applyTaskPlan: (input: unknown) => unknown;
  refreshTaskResources: (input: unknown) => unknown;
  handoffTaskResources: (input: unknown) => unknown;
  engine: Pick<Engine, 'runtimeControl'>;
}

export const RuntimeMutations = {
  'control.runtimeArchitecture': (ports: RuntimeMutationsPorts, input: ControlMutationInput) =>
    ports.engine.runtimeControl(input.input),
  'control.resourceTaskOpen': (ports: RuntimeMutationsPorts, input: ControlMutationInput) =>
    ports.resourceTaskOpen(input.input),
  'control.applyTaskPlan': (ports: RuntimeMutationsPorts, input: ControlMutationInput) =>
    ports.applyTaskPlan(input.input),
  'control.refreshTaskModelResources': (
    ports: RuntimeMutationsPorts,
    input: ControlMutationInput,
  ) => ports.refreshTaskResources(input.input),
  'control.handoffTaskModelResources': (
    ports: RuntimeMutationsPorts,
    input: ControlMutationInput,
  ) => ports.handoffTaskResources(input.input),
};
