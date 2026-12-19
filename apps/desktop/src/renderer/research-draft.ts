import { t } from './i18n.js';
import { z } from 'zod';
import {
  RESEARCH_LIMITS,
  ResearchDraftSchema,
  type ResearchDraft,
} from '../../../../packages/contracts/src/research.js';
// Incomplete text is retained locally. Only the strict ResearchDraftSchema is
// accepted for a proposal, and source identities keep their strict actor shape.
const EditorDraftSchema = ResearchDraftSchema.safeExtend({
  title: z.string().max(256),
  claims: z
    .array(
      ResearchDraftSchema.shape.claims.element.extend({
        text: z.string().max(8192),
        scope: z.string().max(4096),
      }),
    )
    .max(RESEARCH_LIMITS.claims),
  links: z
    .array(
      ResearchDraftSchema.shape.links.element.extend({
        rationale: z.string().max(2048),
      }),
    )
    .max(RESEARCH_LIMITS.links),
});
const SavedDraftSchema = z.strictObject({
  version: z.literal(1),
  taskId: z.string(),
  dossierId: z.string().min(1),
  baseKey: z.string().max(2048),
  dirty: z.boolean(),
  draft: EditorDraftSchema,
  advanced: z.string().max(524288),
  advancedEdited: z.boolean().default(false),
});
export type LocalDraft = z.infer<typeof SavedDraftSchema>;
export const draftKey = (taskId: string) => `horae.research-draft.v1:${taskId}`;
export function readDraft(
  taskId: string,
  storage?: Pick<Storage, 'getItem'>,
): { value: LocalDraft | null; error: string } {
  try {
    const raw = (storage ?? localStorage).getItem(draftKey(taskId));
    if (raw === null) return { value: null, error: '' };
    if (raw.length > 1_048_576) throw new Error('Oversized local draft');
    const value = SavedDraftSchema.parse(JSON.parse(raw));
    if (value.taskId !== taskId) throw new Error('Draft task mismatch');
    return { value, error: '' };
  } catch {
    return {
      value: null,
      error: t('本机科研草稿无法恢复；已提交证据包不受影响。请先核对已保存版本。'),
    };
  }
}
export const blankDraft = (): ResearchDraft => ({
  title: '',
  claims: [],
  sources: [],
  analyses: [],
  links: [],
  unresolved: [],
});

export function saveDraft(
  taskId: string,
  local: LocalDraft,
  storage?: Pick<Storage, 'setItem'>,
): string {
  try {
    const raw = JSON.stringify(local);
    if (raw.length > 1_048_576) throw new Error('Oversized local draft');
    (storage ?? localStorage).setItem(draftKey(taskId), raw);
    return '';
  } catch {
    return t('科研草稿尚未保存到本机；请保留当前窗口或复制 JSON 后重试。');
  }
}
