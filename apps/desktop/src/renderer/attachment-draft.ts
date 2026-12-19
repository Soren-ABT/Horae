import { t } from './i18n.js';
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
      error: t('附件草稿无法恢复，请核对后明确清除此草稿记录。'),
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
    return t('附件草稿未能保存；尚未提交新操作，请重试。');
  }
}
export function attachmentSelections(
  entries: AttachmentDraftEntry[],
  jobs: Record<string, AttachmentPreparation | null>,
) {
  const selections: AttachmentSelection[] = [];
  let originalBytes = 0,
    derivedBytes = 0,
    unsent = 0;
  for (const entry of entries) {
    const job = jobs[entry.requestId];
    if (job && job.requestId !== entry.requestId)
      return { selections, error: t('附件清单身份已变化，请重新选择文件。') };
    if (job?.state === 'FAILED' || job?.state === 'CANCELLED') {
      unsent += entry.selectedItemIds?.length ?? job.items.length;
      continue;
    }
    if (
      !job ||
      !entry.selectedItemIds ||
      !['READY', 'PARTIAL'].includes(job.state) ||
      !job.manifest ||
      !job.manifestHash
    )
      return { selections, error: t('附件尚未准备完成，请等待、恢复或移除。') };
    if (
      job.manifest.requestId !== entry.requestId ||
      (entry.manifestHash && entry.manifestHash !== job.manifestHash)
    )
      return { selections, error: t('附件清单身份已变化，请核对来源。') };
    const ids = entry.selectedItemIds;
    const ready = job.manifest.items.filter((item) => ids.includes(item.id));
    const failed = job.manifest.failedItems.filter((item) => ids.includes(item.id));
    if (ready.length + failed.length !== ids.length)
      return { selections, error: t('附件清单身份已变化，请重新选择文件。') };
    unsent += failed.length;
    if (!ready.length) continue;
    for (const item of ready) {
      originalBytes += item.originalSize;
      derivedBytes += item.document.size;
    }
    selections.push({
      requestId: entry.requestId,
      manifestHash: job.manifestHash,
      selectedItemIds: ready.map((item) => item.id).sort(),
    });
  }
  if (selections.length && !AttachmentSelectionsSchema.safeParse(selections).success)
    return {
      selections: [] as AttachmentSelection[],
      error: t('每条消息最多附加 16 个不同文件。'),
    };
  if (originalBytes > ATTACHMENT_LIMITS.originalBatchBytes)
    return {
      selections: [] as AttachmentSelection[],
      error: t('本条消息所选附件的原件合计超过 64 MiB，请移除部分文件。'),
    };
  if (derivedBytes > ATTACHMENT_LIMITS.derivedBatchBytes)
    return {
      selections: [] as AttachmentSelection[],
      error: t('本条消息所选附件的派生正文合计超过 32 MiB，请移除部分文件。'),
    };
  return { selections, error: '', ...(unsent ? { unsent } : {}) };
}
export function entriesFromSelections(selections: AttachmentSelection[]): AttachmentDraftEntry[] {
  return selections.map((s) => ({ ...s, selectedItemIds: [...s.selectedItemIds] }));
}

export function restoreSubmittedAttachments(
  entries: AttachmentDraftEntry[],
  selections: AttachmentSelection[],
): AttachmentDraftEntry[] | null {
  const merged = new Map(entries.map((entry) => [entry.requestId, entry]));
  for (const selection of selections) {
    const current = merged.get(selection.requestId);
    if (current?.manifestHash && current.manifestHash !== selection.manifestHash) return null;
    merged.set(selection.requestId, {
      ...current,
      ...selection,
      selectedItemIds: [
        ...new Set([...(current?.selectedItemIds ?? []), ...selection.selectedItemIds]),
      ].sort(),
    });
  }
  const result = AttachmentDraftSchema.safeParse({ version: 1, entries: [...merged.values()] });
  return result.success ? result.data.entries : null;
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

export function hasUnsubmittedAttachments(
  entries: AttachmentDraftEntry[],
  jobs: Record<string, AttachmentPreparation | null>,
  selections: AttachmentSelection[],
): boolean {
  const remaining = attachmentSelections(withoutSubmittedAttachments(entries, selections), jobs);
  return remaining.selections.length > 0 || !!remaining.error;
}
