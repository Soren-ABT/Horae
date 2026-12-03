import { Engine } from '../engine.js';
import { IdentifierSchema, HoraeError } from '../../../contracts/src/index.js';

import type { ControlMutationInput } from '../worker-mutation-types.js';
export interface UserRunMutationsPorts {
  engine: Pick<
    Engine,
    | 'userSelectCandidate'
    | 'userStart'
    | 'userSubmitMessage'
    | 'userStop'
    | 'userInboxResume'
    | 'userAppend'
    | 'userPause'
    | 'userResume'
    | 'userReview'
    | 'userGet'
    | 'view'
  >;
}

function applyUserReconcile(ports: UserRunMutationsPorts, input: ControlMutationInput): unknown {
  let value: unknown;
  {
    const taskId = IdentifierSchema.parse((input.input as { taskId: unknown }).taskId);
    if (!ports.engine.userGet({ taskId }))
      throw new HoraeError('USER_TASK_REQUIRED', 'No user task exists');
    value = ports.engine.view(taskId);
  }
  return value;
}
export const UserRunMutations = {
  'control.userSelectCandidate': (ports: UserRunMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userSelectCandidate(input.input),
  'control.userStart': (ports: UserRunMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userStart(input.input),
  'control.userSubmit': (ports: UserRunMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userSubmitMessage(input.input),
  'control.userStop': (ports: UserRunMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userStop(input.input),
  'control.userInboxApply': (ports: UserRunMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userInboxResume(input.input),
  'control.userAppend': (ports: UserRunMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userAppend(input.input),
  'control.userPause': (ports: UserRunMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userPause(input.input),
  'control.userResume': (ports: UserRunMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userResume(input.input),
  'control.userReview': (ports: UserRunMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userReview(input.input),
  'control.userReconcile': applyUserReconcile,
};
