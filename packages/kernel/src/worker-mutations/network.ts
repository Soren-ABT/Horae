import { Engine } from '../engine.js';

import type { ControlMutationInput } from '../worker-mutation-types.js';
export interface NetworkMutationsPorts {
  engine: Pick<Engine, 'userEnableNetwork' | 'userRevokeNetwork'>;
}

export const NetworkMutations = {
  'control.userEnableNetwork': (ports: NetworkMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userEnableNetwork(input.input),
  'control.userRevokeNetwork': (ports: NetworkMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userRevokeNetwork(input.input),
};
