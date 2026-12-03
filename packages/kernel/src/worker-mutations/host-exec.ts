import { Engine } from '../engine.js';

import type { ControlMutationInput } from '../worker-mutation-types.js';
export interface HostExecMutationsPorts {
  engine: Pick<Engine, 'userEnableHostExec' | 'userRevokeHostExec'>;
}

export const HostExecMutations = {
  'control.userEnableHostExec': (ports: HostExecMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userEnableHostExec(input.input),
  'control.userRevokeHostExec': (ports: HostExecMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userRevokeHostExec(input.input),
};
