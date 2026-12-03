import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import {
  ATTACHMENT_LIMITS,
  AttachmentAssociationSchema,
  AttachmentSelectionsSchema,
  RecallKnowledgeInputSchema,
  KnowledgeMaterialsPageSchema,
  type AttachmentAssociation,
  type PreparedAttachmentItem,
} from '../../contracts/src/attachments.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { validatePreparedSelections } from './prepared-attachments.js';
import { KnowledgeAuthority } from './knowledge-state.js';
import type { KnowledgeBinding } from '../../contracts/src/knowledge.js';
const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
export const attachmentAssociationId = (taskId: string, target: AttachmentAssociation['target']) =>
  hash({ taskId, target });
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}
export class TaskAttachmentAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private host: { task(taskId: string): Task; assertOwner(): void },
  ) {}
  list(taskId: string): AttachmentAssociation[] {
    this.host.task(taskId);
    const values = this.store.listTaskRecords<unknown>('task-attachment', taskId, 2002);
    if (values.length > 2001)
      fail('ATTACHMENT_LIMIT', 'Attachment association history limit reached.');
    return values
      .map((value) => AttachmentAssociationSchema.parse(value))
      .filter((entry) => entry.taskId === taskId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }
  private activeItems(taskId: string): PreparedAttachmentItem[] {
    return this.list(taskId)
      .filter((entry) => entry.state === 'ACTIVE')
      .flatMap((entry) => entry.items);
  }
  validateSelections(taskId: string, selections: unknown): PreparedAttachmentItem[] {
    this.host.task(taskId);
    const items = validatePreparedSelections(this.store, this.artifacts, selections);
    const all = [...this.activeItems(taskId), ...items];
    const unique = [
      ...new Map(
        all.map((item) => [
          item.binding.collectionId + ':' + item.binding.generationHash + ':' + item.document.id,
          item,
        ]),
      ).values(),
    ];
    const targets = new Set(
      unique.map((item) => item.binding.collectionId + ':' + item.binding.generationHash),
    );
    const primary = new KnowledgeAuthority(this.store, this.artifacts).grant(taskId);
    if (primary?.state === 'ACTIVE')
      targets.add(primary.collectionId + ':' + primary.generationHash);
    if (
      targets.size > ATTACHMENT_LIMITS.taskBindings ||
      unique.length > ATTACHMENT_LIMITS.taskDocuments ||
      unique.reduce((sum, item) => sum + item.originalSize, 0) >
        ATTACHMENT_LIMITS.taskOriginalBytes ||
      unique.reduce((sum, item) => sum + item.document.size, 0) > ATTACHMENT_LIMITS.taskDerivedBytes
    )
      fail('ATTACHMENT_LIMIT', 'The task material allowance would be exceeded.');
    return items;
  }
  activate(
    task: Task,
    raw: unknown,
    target: AttachmentAssociation['target'],
  ): AttachmentAssociation {
    return this.store.transaction(() => {
      this.host.assertOwner();
      const selections = AttachmentSelectionsSchema.parse(raw),
        id = attachmentAssociationId(task.id, target);
      const existing = this.store.getRecord<AttachmentAssociation>('task-attachment', id);
      if (existing) {
        const parsed = AttachmentAssociationSchema.parse(existing);
        if (canonicalJson(parsed.selections) !== canonicalJson(selections))
          fail(
            'ATTACHMENT_ASSOCIATION_CONFLICT',
            'This message already has another frozen attachment selection.',
          );
        return parsed;
      }
      if (this.list(task.id).length >= 2001)
        fail('ATTACHMENT_LIMIT', 'Attachment association history limit reached.');
      if (target.kind === 'MESSAGE') {
        const message = this.store.getRecord<{ taskId: string; role: string }>(
          'user-message',
          target.messageId,
        );
        if (!message || message.taskId !== task.id || message.role !== 'user')
          fail(
            'ATTACHMENT_TARGET_INVALID',
            'Attachments require the exact committed user message.',
          );
      } else if (!this.store.getRecord('user-root', task.id))
        fail('ATTACHMENT_TARGET_INVALID', 'The root goal is unavailable.');
      const items = this.validateSelections(task.id, selections),
        createdAt = new Date().toISOString();
      const artifactHash = this.artifacts.put(
        canonicalJson({ version: 1, taskId: task.id, target, selections, items, createdAt }),
      ).hash;
      const association = AttachmentAssociationSchema.parse({
        id,
        taskId: task.id,
        target,
        selections,
        items,
        artifactHash,
        createdAt,
        state: 'ACTIVE',
        authorizationVersion: task.authorizationVersion,
      });
      this.store.putRecord('task-attachment', id, association);
      return association;
    });
  }
  revoke(task: Task, associationId: string): AttachmentAssociation {
    return this.store.transaction(() => {
      this.host.assertOwner();
      const association = this.list(task.id).find((entry) => entry.id === associationId);
      if (!association) fail('ATTACHMENT_NOT_FOUND', 'The attachment association is unavailable.');
      association.state = 'REVOKED';
      association.authorizationVersion = task.authorizationVersion;
      this.store.putRecord('task-attachment', association.id, association);
      return association;
    });
  }
  syncAuthorization(task: Task): void {
    this.host.assertOwner();
    for (const entry of this.list(task.id))
      if (entry.state === 'ACTIVE') {
        entry.authorizationVersion = task.authorizationVersion;
        this.store.putRecord('task-attachment', entry.id, entry);
      }
  }
  materialsHash(taskId: string): string {
    const task = this.host.task(taskId);
    return hash({
      taskId,
      authorizationVersion: task.authorizationVersion,
      bindings: new KnowledgeAuthority(this.store, this.artifacts).authorizedBindings(taskId),
    });
  }
  catalogPage(taskId: string, raw: unknown, frozenBindings?: KnowledgeBinding[]) {
    const input = RecallKnowledgeInputSchema.parse(raw),
      task = this.host.task(taskId),
      authority = new KnowledgeAuthority(this.store, this.artifacts);
    const entries = this.list(taskId)
      .filter(
        (entry) =>
          entry.state === 'ACTIVE' && entry.authorizationVersion === task.authorizationVersion,
      )
      .reverse();
    const seen = new Set<string>(),
      authorized =
        frozenBindings === undefined
          ? authority.authorizedBindings(taskId)
          : frozenBindings.flatMap((binding) => {
              try {
                return [authority.resolveTaskBinding(taskId, binding, undefined, [binding])];
              } catch (error) {
                if (error instanceof HoraeError && error.code === 'KNOWLEDGE_SCOPE_DENIED')
                  return [];
                throw error;
              }
            });
    const permits = (item: PreparedAttachmentItem) =>
      authorized.some(
        (binding) =>
          binding.collectionId === item.binding.collectionId &&
          binding.generationHash === item.binding.generationHash &&
          binding.catalogHash === item.binding.catalogHash &&
          (!binding.documentIds || binding.documentIds.includes(item.document.id)),
      );
    const rows: Array<
      import('../../contracts/src/attachments.js').KnowledgeMaterialsPage['items'][number]
    > = [];
    for (const entry of entries)
      for (const item of entry.items) {
        const key =
          item.binding.collectionId + ':' + item.binding.generationHash + ':' + item.document.id;
        if (seen.has(key) || !permits(item)) continue;
        seen.add(key);
        rows.push({
          kind: 'ATTACHMENT',
          target: {
            collectionId: item.binding.collectionId,
            generationHash: item.binding.generationHash,
          },
          associationId: entry.id,
          itemId: item.id,
          fileName: item.fileName,
          documentId: item.document.id,
          path: item.document.path,
          title: item.document.title,
          mediaType: item.document.mediaType,
          size: item.document.size,
        });
      }
    const primary = authority.grant(taskId);
    if (
      primary?.state === 'ACTIVE' &&
      primary.authorizationVersion === task.authorizationVersion &&
      authorized.some(
        (binding) =>
          binding.collectionId === primary.collectionId &&
          binding.generationHash === primary.generationHash &&
          binding.documentIds === undefined,
      )
    )
      rows.push({
        kind: 'LIBRARY',
        target: { collectionId: primary.collectionId, generationHash: primary.generationHash },
        summary: authority.summary(primary.collectionId, primary.generationHash),
      });
    // Branches inherit frozen read scopes rather than attachment preparation or
    // primary-library grants. Expose only metadata within those exact scopes so
    // a model can select a target without guessing a collection or document id.
    const inherited = this.store.getRecord<{ authorizationVersion: number }>(
      'inherited-knowledge',
      taskId,
    );
    if (inherited?.authorizationVersion === task.authorizationVersion) {
      for (const binding of authorized) {
        if (!binding.documentIds) {
          if (
            !rows.some(
              (row) =>
                row.kind === 'LIBRARY' &&
                row.target.collectionId === binding.collectionId &&
                row.target.generationHash === binding.generationHash,
            )
          )
            rows.push({
              kind: 'LIBRARY',
              target: {
                collectionId: binding.collectionId,
                generationHash: binding.generationHash,
              },
              summary: authority.summary(binding.collectionId, binding.generationHash, true),
            });
          continue;
        }
        for (const document of authority.load(binding).documents) {
          const key = binding.collectionId + ':' + binding.generationHash + ':' + document.id;
          if (!binding.documentIds.includes(document.id) || seen.has(key)) continue;
          seen.add(key);
          rows.push({
            kind: 'ATTACHMENT',
            target: { collectionId: binding.collectionId, generationHash: binding.generationHash },
            associationId: hash({
              taskId,
              inherited: binding.collectionId,
              generationHash: binding.generationHash,
            }),
            itemId: 'inherited-' + document.id,
            fileName: document.path.split('/').at(-1)!.slice(0, 200),
            documentId: document.id,
            path: document.path,
            title: document.title,
            mediaType: document.mediaType,
            size: document.size,
          });
        }
      }
    }
    const catalogHash = hash({ taskId, authorizationVersion: task.authorizationVersion, rows });
    if (input.expectedCatalogHash && input.expectedCatalogHash !== catalogHash)
      fail('KNOWLEDGE_CATALOG_CHANGED', 'Authorized materials changed; reload the first page.');
    const needle = input.query.toLowerCase(),
      filtered = rows.filter((row) =>
        (row.kind === 'LIBRARY'
          ? row.summary.label
          : row.fileName + '\n' + row.path + '\n' + row.title
        )
          .toLowerCase()
          .includes(needle),
      );
    if (input.offset > filtered.length)
      fail('INVALID_KNOWLEDGE_CURSOR', 'Material cursor is outside the catalog.');
    const items = filtered.slice(input.offset, input.offset + input.limit),
      next = input.offset + items.length;
    return KnowledgeMaterialsPageSchema.parse({
      version: 1,
      taskId,
      authorizationVersion: task.authorizationVersion,
      catalogHash,
      query: input.query,
      total: filtered.length,
      offset: input.offset,
      items,
      nextOffset: next < filtered.length ? next : null,
      assurance: 'authorized-metadata-not-read-evidence',
    });
  }
}
