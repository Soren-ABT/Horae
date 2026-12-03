import { Engine } from '../engine.js';
import { UserOpenRefusalSchema } from '../../../contracts/src/user-open.js';
import { IdentifierSchema, HoraeError } from '../../../contracts/src/index.js';

import type { ControlMutationInput } from '../worker-mutation-types.js';
export interface UserOpenMutationsPorts {
  userTaskOpen: (input: unknown) => unknown;
  importSessionArchive: (input: unknown) => unknown;
  importSessionBundle: (input: unknown) => unknown;
  engine: Pick<Engine, 'userCreate' | 'userMigrate'>;
}
function applyUserOpen(ports: UserOpenMutationsPorts, input: ControlMutationInput): unknown {
  if (input.legacyReadOnly) {
    const original = input.input as { requestId: string; taskId: string };
    return UserOpenRefusalSchema.parse({
      kind: 'user-open-refusal',
      requestId: original.requestId,
      taskId: original.taskId,
      code: 'LEGACY_TASK_WRITE_RETIRED',
      createdAt: Date.now(),
    });
  }
  return ports.userTaskOpen(input.input);
}

function applyUserCreate(ports: UserOpenMutationsPorts, input: ControlMutationInput): unknown {
  if (input.legacyReadOnly)
    throw new HoraeError(
      'LEGACY_TASK_WRITE_RETIRED',
      'Use the SINGLE or ULTRA frozen resource creation flow.',
    );
  return ports.engine.userCreate(IdentifierSchema.parse(input.taskId), input.input);
}

export const UserOpenMutations = {
  'control.importSessionArchive': (ports: UserOpenMutationsPorts, input: ControlMutationInput) =>
    ports.importSessionArchive(input.input),
  'control.importSessionBundle': (ports: UserOpenMutationsPorts, input: ControlMutationInput) =>
    ports.importSessionBundle(input.input),
  'control.userOpen': applyUserOpen,
  'control.userCreate': applyUserCreate,
  'control.userMigrate': (ports: UserOpenMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userMigrate(input.input),
};
