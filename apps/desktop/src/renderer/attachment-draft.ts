import { z } from 'zod';
import { IdentifierSchema, ArtifactHashSchema } from '../../../../packages/contracts/src/index.js';
import {
  AttachmentSelectionsSchema,
  ATTACHMENT_LIMITS,
  PrepareRegisteredAttachmentsInputSchema,
  type AttachmentPreparation,
  type AttachmentSelection,
} from '../../../../packages/contracts/src/attachments.js';

const Entry = z.strictObject({
  requestId: IdentifierSchema,
  selectedItemIds: z.array(IdentifierSchema).min(1).max(16).nullable(),
  manifestHash: ArtifactHashSchema.nullable(),
  documents: PrepareRegisteredAttachmentsInputSchema.shape.documents.optional(),
});
export const AttachmentDraftSchema = z.strictObject({
  version: z.literal(1),
  entries: z
    .array(Entry)
    .max(16)
    .refine((entries) => new Set(entries.map((e) => e.requestId)).size === entries.length),
});
export type AttachmentDraftEntry = z.infer<typeof Entry>;
type StoragePort = Pick<Storage, 'getItem' | 'setItem'>;
const key = (scope: string) => 'horae.attachment-draft.v1:' + scope;
export function readAttachmentDraft(scope: string, storage: StoragePort = localStorage) {
  try {
    const raw = storage.getItem(key(scope));
    if (raw === null) return { entries: [] as AttachmentDraftEntry[], error: '' };
    if (raw.length > 65536) throw new Error('oversize');
    return { entries: AttachmentDraftSchema.parse(JSON.parse(raw)).entries, error: '' };
  } catch {
    return {
      entries: [] as AttachmentDraftEntry[],
      error: '附件草稿无法恢复，请核对后明确清除此草稿记录。',
    };
  }
}
export function saveAttachmentDraft(
  scope: string,
  entries: AttachmentDraftEntry[],
  storage: StoragePort = localStorage,
) {
  try {
    storage.setItem(
      key(scope),
      JSON.stringify(AttachmentDraftSchema.parse({ version: 1, entries })),
    );
    return '';
  } catch {
    return '附件草稿未能保存；尚未提交新操作，请重试。';
  }
}
export function attachmentSelections(
  entries: AttachmentDraftEntry[],
  jobs: Record<string, AttachmentPreparation | null>,
) {
  const selections: AttachmentSelection[] = [];
  let originalBytes = 0,
    derivedBytes = 0;
  for (const entry of entries) {
    const job = jobs[entry.requestId];
    if (
      !job ||
      !entry.selectedItemIds ||
      !['READY', 'PARTIAL'].includes(job.state) ||
      !job.manifest ||
      !job.manifestHash
    )
      return { selections, error: '附件尚未准备完成，请等待、恢复或移除。' };
    if (
      job.requestId !== entry.requestId ||
      job.manifest.requestId !== entry.requestId ||
      (entry.manifestHash && entry.manifestHash !== job.manifestHash)
    )
      return { selections, error: '附件清单身份已变化，请核对来源。' };
    if (entry.selectedItemIds.some((id) => !job.manifest!.items.some((item) => item.id === id)))
      return { selections, error: '请明确移除准备失败的文件后，再发送其余附件。' };
    for (const item of job.manifest.items) {
      if (!entry.selectedItemIds.includes(item.id)) continue;
      originalBytes += item.originalSize;
      derivedBytes += item.document.size;
    }
    selections.push({
      requestId: entry.requestId,
      manifestHash: job.manifestHash,
      selectedItemIds: [...entry.selectedItemIds].sort(),
    });
  }
  if (selections.length && !AttachmentSelectionsSchema.safeParse(selections).success)
    return { selections: [] as AttachmentSelection[], error: '每条消息最多附加 16 个不同文件。' };
  if (originalBytes > ATTACHMENT_LIMITS.originalBatchBytes)
    return {
      selections: [] as AttachmentSelection[],
      error: '本条消息所选附件的原件合计超过 64 MiB，请移除部分文件。',
    };
  if (derivedBytes > ATTACHMENT_LIMITS.derivedBatchBytes)
    return {
      selections: [] as AttachmentSelection[],
      error: '本条消息所选附件的派生正文合计超过 32 MiB，请移除部分文件。',
    };
  return { selections, error: '' };
}
export function entriesFromSelections(selections: AttachmentSelection[]): AttachmentDraftEntry[] {
  return selections.map((s) => ({ ...s, selectedItemIds: [...s.selectedItemIds] }));
}
/** Transfer only the frozen identities; an independently edited next draft survives. */
export function withoutSubmittedAttachments(
  entries: AttachmentDraftEntry[],
  selections: AttachmentSelection[],
) {
  return entries.flatMap((entry) => {
    const sent = selections.find(
      (selection) =>
        selection.requestId === entry.requestId && selection.manifestHash === entry.manifestHash,
    );
    if (!sent || !entry.selectedItemIds) return [entry];
    const remaining = entry.selectedItemIds.filter((id) => !sent.selectedItemIds.includes(id));
    return remaining.length ? [{ ...entry, selectedItemIds: remaining }] : [];
  });
}
