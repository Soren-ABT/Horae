import { Engine } from '../engine.js';

export interface AttachmentsRequestsPorts {
  engine: Pick<
    Engine,
    | 'attachmentIntakeGet'
    | 'attachmentIntakeList'
    | 'attachmentIntakeInspect'
    | 'userAttachmentsGet'
  >;
}

export const AttachmentsRequests = {
  'control.attachmentIntakeGet': async (ports: AttachmentsRequestsPorts, payload?: unknown) =>
    ports.engine.attachmentIntakeGet(payload),
  'control.attachmentIntakeList': async (ports: AttachmentsRequestsPorts, payload?: unknown) =>
    ports.engine.attachmentIntakeList(payload),
  'control.attachmentIntakeInspect': async (ports: AttachmentsRequestsPorts, payload?: unknown) =>
    ports.engine.attachmentIntakeInspect(payload),
  'control.userAttachments': async (ports: AttachmentsRequestsPorts, payload?: unknown) =>
    ports.engine.userAttachmentsGet(payload),
};
