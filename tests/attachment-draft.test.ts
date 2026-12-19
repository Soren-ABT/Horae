import { describe, expect, it } from 'vitest';
import {
  AttachmentDraftSchema,
  readAttachmentDraft,
  saveAttachmentDraft,
  attachmentSelections,
  entriesFromSelections,
  withoutSubmittedAttachments,
} from '../apps/desktop/src/renderer/attachment-draft.js';
import {
  readFirstSend,
  saveFirstSend,
  readPendingSubmission,
  savePendingSubmission,
} from '../apps/desktop/src/renderer/draft-storage.js';
import { DesktopCallSchema } from '../apps/desktop/src/shared/security.js';
import {
  AttachmentPreparationSchema,
  type AttachmentPreparation,
} from '../packages/contracts/src/attachments.js';
import { CreateAndStartUserTaskInputSchema } from '../packages/contracts/src/user-open.js';
import { PDF_KNOWLEDGE_EXTRACTOR } from '../packages/contracts/src/pdf.js';

const hash = 'a'.repeat(64),
  otherHash = 'b'.repeat(64);
const selection = { requestId: 'attachment-1', manifestHash: hash, selectedItemIds: ['file-1'] };
function storage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
}
function job(partial = false): AttachmentPreparation {
  const item = {
    id: 'file-1',
    fileName: 'data.csv',
    originalHash: hash,
    originalSize: 4,
    binding: {
      collectionId: 'private-1',
      generationHash: hash,
      catalogHash: hash,
      documentIds: [hash],
    },
    document: {
      id: hash,
      path: '01/data.csv',
      title: 'data.csv',
      artifactHash: hash,
      size: 4,
      mediaType: 'text/plain',
      provenance: 'user-imported-text',
      extractor: 'utf8-identity-v1',
    },
  };
  return AttachmentPreparationSchema.parse({
    requestId: 'attachment-1',
    revision: 2,
    state: partial ? 'PARTIAL' : 'READY',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    attempts: 1,
    items: [
      { id: 'file-1', fileName: 'data.csv', kind: 'TEXT', state: 'READY', diagnostics: [] },
      ...(partial
        ? [
            {
              id: 'failed-2',
              fileName: 'image.png',
              kind: 'UNSUPPORTED',
              state: 'FAILED',
              diagnostics: ['Unsupported media'],
            },
          ]
        : []),
    ],
    manifestHash: hash,
    manifest: {
      version: 1,
      kind: 'message-attachment-manifest',
      requestId: 'attachment-1',
      createdAt: '2026-11-01T00:00:00.000Z',
      items: [item],
      failedItems: partial
        ? [{ id: 'failed-2', fileName: 'image.png', diagnostics: ['Unsupported media'] }]
        : [],
    },
    diagnostics: [],
    allowedActions: { cancel: false, resume: false },
  });
}
describe('attachment draft and frozen request ownership', () => {
  it('applies message-wide byte allowances across separately prepared selections', () => {
    const batches = (count: number, originalSize: number, textSize: number) => {
      const jobs: Record<string, AttachmentPreparation> = {};
      const selections = Array.from({ length: count }, (_, index) => {
        const current = job(),
          requestId = 'batch-' + index;
        current.requestId = requestId;
        current.manifest!.requestId = requestId;
        const item = current.manifest!.items[0]!;
        item.fileName = 'paper.pdf';
        item.originalSize = originalSize;
        item.document = {
          id: hash,
          path: 'paper.pdf',
          title: 'paper',
          artifactHash: hash,
          size: textSize,
          mediaType: 'application/pdf',
          provenance: 'user-imported-pdf',
          extractor: PDF_KNOWLEDGE_EXTRACTOR,
          origin: {
            originalHash: hash,
            originalSize,
            extractionHash: hash,
            pageCount: 1,
            coverage: {
              extractedPages: 1,
              noTextPages: 0,
              failedPages: 0,
              notAttemptedPages: 0,
              limitExceededPages: 0,
              complete: true,
            },
          },
        };
        jobs[requestId] = AttachmentPreparationSchema.parse(current);
        return { ...selection, requestId };
      });
      return attachmentSelections(entriesFromSelections(selections), jobs);
    };
    expect(batches(4, 16 * 1024 * 1024, 4 * 1024 * 1024).error).toBe('');
    expect(batches(5, 16 * 1024 * 1024, 4 * 1024 * 1024).error).toContain('64 MiB');
    expect(batches(9, 1024 * 1024, 4 * 1024 * 1024).error).toContain('32 MiB');
    expect(batches(17, 4, 4).error).toContain('16');
  });
  it('stores only bounded references, preserves registered selection intent and separates welcome/task drafts', () => {
    const local = storage(),
      entries = [
        {
          requestId: 'registered-1',
          selectedItemIds: null,
          manifestHash: null,
          documents: [{ collectionId: 'library-1', generationHash: hash, documentId: hash }],
        },
      ];
    expect(saveAttachmentDraft('welcome', entries, local)).toBe('');
    expect(readAttachmentDraft('welcome', local)).toEqual({ entries, error: '' });
    expect(readAttachmentDraft('task:one', local).entries).toEqual([]);
    for (const extra of [
      { filePaths: ['E:\\private\\data.csv'] },
      { bytes: 'secret' },
      { dataUrl: 'data:secret' },
    ])
      expect(
        AttachmentDraftSchema.safeParse({ version: 1, entries: [{ ...entries[0], ...extra }] })
          .success,
      ).toBe(false);
    expect([...local.data.values()].join('')).not.toContain('filePaths');
  });
  it('does not silently recover corrupt storage or report a failed local write as saved', () => {
    const local = storage();
    local.data.set('horae.attachment-draft.v1:welcome', '{"version":2}');
    expect(readAttachmentDraft('welcome', local).error).toContain('无法恢复');
    const before = local.data.get('horae.attachment-draft.v1:welcome');
    expect(
      saveAttachmentDraft('welcome', [], {
        getItem: local.getItem,
        setItem: () => {
          throw new Error('quota');
        },
      }),
    ).toContain('未能保存');
    expect(local.data.get('horae.attachment-draft.v1:welcome')).toBe(before);
  });
  it('sends prepared files, keeps failed files in the draft, and rejects a changed manifest', () => {
    const ready = job(true),
      entries = [
        {
          requestId: selection.requestId,
          manifestHash: hash,
          selectedItemIds: ['file-1', 'failed-2'],
        },
      ];
    const resolved = attachmentSelections(entries, { 'attachment-1': ready });
    expect(resolved).toEqual({ selections: [selection], error: '', unsent: 1 });
    expect(withoutSubmittedAttachments(entries, resolved.selections)).toMatchObject([
      { selectedItemIds: ['failed-2'] },
    ]);
    expect(
      attachmentSelections(withoutSubmittedAttachments(entries, resolved.selections), {
        'attachment-1': ready,
      }),
    ).toEqual({ selections: [], error: '', unsent: 1 });
    expect(
      attachmentSelections(entriesFromSelections([selection]), { 'attachment-1': ready }),
    ).toEqual({ selections: [selection], error: '' });
    expect(
      attachmentSelections(entriesFromSelections([selection]), { 'attachment-1': null }).error,
    ).toContain('准备');
    expect(
      attachmentSelections(entriesFromSelections([selection]), {
        'attachment-1': { ...ready, manifestHash: otherHash },
      }).error,
    ).toContain('身份');
  });
  it('transfers only the frozen files and preserves a next draft across unknown acknowledgment recovery', () => {
    const next = { requestId: 'next', manifestHash: otherHash, selectedItemIds: ['next-file'] };
    const local = storage(),
      both = entriesFromSelections([selection, next]);
    saveAttachmentDraft('task:one', both, local);
    const resumed = readAttachmentDraft('task:one', local).entries;
    const remainder = withoutSubmittedAttachments(resumed, [selection]);
    expect(remainder).toEqual(entriesFromSelections([next]));
    expect(withoutSubmittedAttachments(remainder, [selection])).toEqual(remainder);
    expect(
      withoutSubmittedAttachments(resumed, [{ ...selection, manifestHash: otherHash }]),
    ).toEqual(resumed);
  });
  it('keeps first-send and inbox attachment references exact while allowing attachment-only followups', () => {
    const local = storage(),
      first = {
        requestId: 'open-1',
        taskId: 'task-1',
        presetId: 'preset-1',
        presetRevision: 1,
        goal: 'Analyze the measurements',
        hardConstraints: [],
        attachments: [selection],
      };
    expect(saveFirstSend(first, () => local)).toBe('');
    expect(readFirstSend(() => local).value).toEqual(first);
    expect(CreateAndStartUserTaskInputSchema.safeParse({ ...first, goal: '' }).success).toBe(false);
    const submission = {
      submissionId: 'submit-1',
      taskId: 'task-1',
      message: '',
      intent: 'SAVE' as const,
      expectedInputVersion: 1,
      expectedContractVersion: 1,
      expectedAuthorizationVersion: 1,
      expectedOwnerEpoch: 1,
      expectedRunId: null,
      attachments: [selection],
    };
    expect(savePendingSubmission(submission, () => local)).toBe('');
    expect(readPendingSubmission('task-1', () => local).value).toEqual(submission);
    saveAttachmentDraft(
      'task:task-1',
      entriesFromSelections([{ ...selection, requestId: 'next' }]),
      local,
    );
    expect(readPendingSubmission('task-1', () => local).value).toEqual(submission);
    const { attachments: _, ...legacy } = first;
    expect(saveFirstSend(legacy, () => local)).toBe('');
    expect(readFirstSend(() => local).value).not.toHaveProperty('attachments');
  });
});
describe('attachment renderer privilege bridge', () => {
  it('reserves paths and publication metadata for the native picker and rejects unknown fields', () => {
    expect(
      DesktopCallSchema.safeParse({ method: 'prepareAttachments', args: { requestId: 'prep-1' } })
        .success,
    ).toBe(true);
    for (const extra of [
      { filePaths: ['E:\\private\\data.csv'] },
      { state: 'READY' },
      { label: 'forged' },
      { manifestHash: hash },
      { profileHash: hash },
      { taskId: 'task-1' },
    ])
      expect(
        DesktopCallSchema.safeParse({
          method: 'prepareAttachments',
          args: { requestId: 'prep-1', ...extra },
        }).success,
      ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'prepareRegisteredAttachments',
        args: {
          requestId: 'prep-1',
          documents: [{ collectionId: 'collection-1', generationHash: hash, documentId: hash }],
        },
      }).success,
    ).toBe(true);
    expect(
      DesktopCallSchema.safeParse({
        method: 'prepareRegisteredAttachments',
        args: {
          requestId: 'prep-1',
          documents: [
            {
              collectionId: 'collection-1',
              generationHash: hash,
              documentId: hash,
              artifactHash: hash,
            },
          ],
        },
      }).success,
    ).toBe(false);
  });
  it('requires exact recovery revisions and prevents task/library fallback in attachment reader scope', () => {
    for (const method of ['cancelAttachmentPreparation', 'resumeAttachmentPreparation']) {
      expect(
        DesktopCallSchema.safeParse({ method, args: { requestId: 'prep-1', expectedRevision: 1 } })
          .success,
      ).toBe(true);
      expect(DesktopCallSchema.safeParse({ method, args: { requestId: 'prep-1' } }).success).toBe(
        false,
      );
    }
    const args = {
      collectionId: 'private-1',
      generationHash: hash,
      documentId: hash,
      scope: { kind: 'ATTACHMENT', requestId: 'prep-1', manifestHash: hash, itemId: 'file-1' },
    };
    expect(DesktopCallSchema.safeParse({ method: 'getKnowledgeDocument', args }).success).toBe(
      true,
    );
    for (const scope of [
      { ...args.scope, taskId: 'another' },
      { ...args.scope, expectedAuthorizationVersion: 1 },
      { kind: 'ATTACHMENT', requestId: 'prep-1', manifestHash: hash },
      { kind: 'LIBRARY', requestId: 'prep-1' },
    ])
      expect(
        DesktopCallSchema.safeParse({ method: 'getKnowledgeDocument', args: { ...args, scope } })
          .success,
      ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'revokeUserAttachment',
        args: {
          taskId: 'task-1',
          associationId: hash,
          expectedRevision: 1,
          expectedAuthorizationVersion: 2,
        },
      }).success,
    ).toBe(true);
    expect(
      DesktopCallSchema.safeParse({
        method: 'revokeUserAttachment',
        args: { taskId: 'task-1', associationId: hash, expectedRevision: 1 },
      }).success,
    ).toBe(false);
  });
});
