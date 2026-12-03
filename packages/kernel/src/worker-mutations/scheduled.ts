import { Engine } from '../engine.js';

import type { ControlMutationInput } from '../worker-mutation-types.js';
export interface ScheduledMutationsPorts {
  engine: Pick<Engine, 'userCreateSchedule' | 'userCancelSchedule'>;
}

export const ScheduledMutations = {
  'control.userCreateSchedule': (ports: ScheduledMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userCreateSchedule(input.input),
  'control.userCancelSchedule': (ports: ScheduledMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userCancelSchedule(input.input),
};
