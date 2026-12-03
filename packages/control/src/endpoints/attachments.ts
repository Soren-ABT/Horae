import { KernelClient, type TaskView } from '../../../kernel/src/index.js';
import { AttachmentCoordinator } from '../attachment-coordinator.js';
import {
  GetAttachmentPreparationInputSchema,
  ControlAttachmentPreparationInputSchema,
  PrepareRegisteredAttachmentsInputSchema,
  RevokeUserAttachmentInputSchema,
  GetUserAttachmentsInputSchema,
} from '../../../contracts/src/attachments.js';
import type { Identity, Applied, Receipt } from '../endpoint-types.js';
export interface AttachmentsPorts {
  attachmentCoordinator: AttachmentCoordinator;
  client: Pick<KernelClient, 'request'>;
  receipt: (identity: Identity) => Promise<Receipt>;
  abortCommitted: (method: 'desktop.cancelTask' | 'desktop.reviseTask', view: TaskView) => void;
  changed: () => void;
}
async function handlePrepareAttachments(
  ports: AttachmentsPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  return ports.attachmentCoordinator.begin(raw, identity!);
}
async function handlePrepareRegisteredAttachments(
  ports: AttachmentsPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  return ports.attachmentCoordinator.fromRegistered(
    PrepareRegisteredAttachmentsInputSchema.parse(raw),
    identity!,
  );
}
async function handleGetAttachmentPreparation(
  ports: AttachmentsPorts,
  raw: unknown,
): Promise<unknown> {
  return ports.attachmentCoordinator.get(GetAttachmentPreparationInputSchema.parse(raw));
}
async function handleCancelAttachmentPreparation(
  ports: AttachmentsPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  return ports.attachmentCoordinator.cancel(
    ControlAttachmentPreparationInputSchema.parse(raw),
    identity!,
  );
}
async function handleResumeAttachmentPreparation(
  ports: AttachmentsPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  return ports.attachmentCoordinator.resume(
    ControlAttachmentPreparationInputSchema.parse(raw),
    identity!,
  );
}
async function handleGetUserAttachments(ports: AttachmentsPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.userAttachments', GetUserAttachmentsInputSchema.parse(raw));
}
async function handleRevokeUserAttachment(
  ports: AttachmentsPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = RevokeUserAttachmentInputSchema.parse(raw);
  let view: TaskView;
  try {
    view = (
      await ports.client.request<Applied<TaskView>>('control.userRevokeAttachment', {
        ...identity!,
        input,
      })
    ).result;
  } catch (error) {
    const prior = await ports.receipt(identity!).catch(() => ({
      found: false as const,
    }));
    if (!prior.found) throw error;
    view = prior.result as TaskView;
  }
  ports.abortCommitted('desktop.reviseTask', view);
  ports.changed();
  return view;
}
export const AttachmentsEndpoints = {
  'desktop.prepareAttachments': handlePrepareAttachments,
  'desktop.prepareRegisteredAttachments': handlePrepareRegisteredAttachments,
  'desktop.getAttachmentPreparation': handleGetAttachmentPreparation,
  'desktop.cancelAttachmentPreparation': handleCancelAttachmentPreparation,
  'desktop.resumeAttachmentPreparation': handleResumeAttachmentPreparation,
  'desktop.getUserAttachments': handleGetUserAttachments,
  'desktop.revokeUserAttachment': handleRevokeUserAttachment,
};
