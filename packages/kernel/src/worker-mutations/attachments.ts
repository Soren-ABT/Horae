import { Engine } from '../engine.js';

import type { ControlMutationInput } from '../worker-mutation-types.js';
export interface AttachmentsMutationsPorts {
  engine: Pick<
    Engine,
    | 'attachmentIntakeBegin'
    | 'attachmentIntakeFromRegistered'
    | 'attachmentIntakeClaim'
    | 'attachmentIntakeCaptured'
    | 'attachmentIntakeParserStarted'
    | 'attachmentIntakeParsed'
    | 'attachmentIntakeSourceFailed'
    | 'attachmentIntakeComplete'
    | 'attachmentIntakeRequestCancel'
    | 'attachmentIntakeSettle'
    | 'attachmentIntakeResume'
    | 'userRevokeAttachment'
  >;
}

export const AttachmentsMutations = {
  'control.attachmentIntakeBegin': (
    ports: AttachmentsMutationsPorts,
    input: ControlMutationInput,
  ) => ports.engine.attachmentIntakeBegin(input.input),
  'control.attachmentIntakeFromRegistered': (
    ports: AttachmentsMutationsPorts,
    input: ControlMutationInput,
  ) => ports.engine.attachmentIntakeFromRegistered(input.input),
  'control.attachmentIntakeClaim': (
    ports: AttachmentsMutationsPorts,
    input: ControlMutationInput,
  ) => ports.engine.attachmentIntakeClaim(input.input),
  'control.attachmentIntakeCaptured': (
    ports: AttachmentsMutationsPorts,
    input: ControlMutationInput,
  ) => ports.engine.attachmentIntakeCaptured(input.input),
  'control.attachmentIntakeParserStarted': (
    ports: AttachmentsMutationsPorts,
    input: ControlMutationInput,
  ) => ports.engine.attachmentIntakeParserStarted(input.input),
  'control.attachmentIntakeParsed': (
    ports: AttachmentsMutationsPorts,
    input: ControlMutationInput,
  ) => ports.engine.attachmentIntakeParsed(input.input),
  'control.attachmentIntakeSourceFailed': (
    ports: AttachmentsMutationsPorts,
    input: ControlMutationInput,
  ) => ports.engine.attachmentIntakeSourceFailed(input.input),
  'control.attachmentIntakeComplete': (
    ports: AttachmentsMutationsPorts,
    input: ControlMutationInput,
  ) => ports.engine.attachmentIntakeComplete(input.input),
  'control.attachmentIntakeRequestCancel': (
    ports: AttachmentsMutationsPorts,
    input: ControlMutationInput,
  ) => ports.engine.attachmentIntakeRequestCancel(input.input),
  'control.attachmentIntakeSettle': (
    ports: AttachmentsMutationsPorts,
    input: ControlMutationInput,
  ) => ports.engine.attachmentIntakeSettle(input.input),
  'control.attachmentIntakeResume': (
    ports: AttachmentsMutationsPorts,
    input: ControlMutationInput,
  ) => ports.engine.attachmentIntakeResume(input.input),
  'control.userRevokeAttachment': (ports: AttachmentsMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userRevokeAttachment(input.input),
};
