import { z } from 'zod';
import { ResourceRoleSchema } from '../../contracts/src/model-resources.js';
import {
  AttachmentPreparationSchema,
  AttachmentAssociationSchema,
} from '../../contracts/src/attachments.js';
import { PdfImportStateSchema } from '../../contracts/src/pdf-api.js';
import { KnowledgeBindingSchema } from '../../contracts/src/knowledge.js';
import { ConnectionRecordFieldsSchema } from '../../contracts/src/connections.js';
import { retainedCommitDetail } from './retention-commit.js';
import { knowledgeBindingRetention } from './retention-user-knowledge.js';
import { retentionEdge, retentionResult, type UserFormat } from './retention-user-common.js';

const Id = z.string().min(1),
  Count = z.number().int().nonnegative(),
  Hash = z.string().regex(/^[a-f0-9]{64}$/);
const attachmentEvents = [
  'AttachmentPreparationCreated',
  'AttachmentPreparationClaimed',
  'AttachmentOriginalCaptured',
  'AttachmentParserStarted',
  'AttachmentPdfParsed',
  'AttachmentSourceFailed',
  'AttachmentPreparationFailed',
  'AttachmentPreparationPublished',
  'AttachmentCancellationRequested',
  'AttachmentAttemptSettled',
  'AttachmentRecoveryRequired',
  'AttachmentPreparationResumed',
] as const;
const pdfEvents = [
  'PdfImportCreated',
  'PdfImportClaimed',
  'PdfImportOriginalCaptured',
  'PdfImportParserStarted',
  'PdfImportSourceParsed',
  'PdfImportPublished',
  'PdfImportCancelled',
  'PdfImportCancelRequested',
  'PdfImportAttemptSettled',
  'PdfImportRecoveryRequired',
  'PdfImportResumed',
] as const;
const resourceSchemas: Readonly<Record<string, z.ZodType>> = {
  ConnectionSaved: ConnectionRecordFieldsSchema.pick({
    id: true,
    revision: true,
    provider: true,
    verification: true,
  }),
  ConnectionDeleted: ConnectionRecordFieldsSchema.pick({
    id: true,
    revision: true,
    provider: true,
    verification: true,
  }),
  ApiConnectionSaved: z.strictObject({
    id: Id,
    revision: Count,
    credentialGeneration: Count,
    quotaGroupId: Id,
    sharedQuotaUpdated: z.array(Id),
  }),
  ModelEntrySaved: z.strictObject({ id: Id, revision: Count }),
  ModelEntryDeleted: z.strictObject({ id: Id }),
  RolePoolSaved: z.strictObject({ role: ResourceRoleSchema, revision: Count }),
  ResourcePreferencesSaved: z.strictObject({ revision: Count }),
  ModelRouteCommitted: z.strictObject({
    id: Id,
    scopeId: Id,
    epoch: Count,
    role: ResourceRoleSchema,
    modelEntryId: Id,
    reason: z.enum(['PINNED', 'COMMANDER', 'DEFAULT', 'RANDOM']),
  }),
};
export const USER_RESOURCE_EVENT_TYPES = Object.freeze([
  ...Object.keys(resourceSchemas),
  ...attachmentEvents,
  ...pdfEvents,
  'TaskModelResourcesRefreshed',
  'ResourceRootHandoffCommitted',
  'UserAttachmentsActivated',
  'UserAttachmentRevoked',
  'UserKnowledgeBound',
  'UserKnowledgeRevoked',
]);
/** Exact changed/save helpers are direct events; task authority commits retain their full six-field envelope. */
export function userResourceEventRetentionPolicy(type: string, raw: unknown) {
  const resource = resourceSchemas[type];
  if (resource) {
    resource.parse(raw);
    return retentionResult();
  }
  if ((attachmentEvents as readonly string[]).includes(type)) {
    const value = z
      .strictObject({
        requestId: Id,
        revision: Count,
        state: AttachmentPreparationSchema.shape.state,
        attemptId: Id.nullable(),
        ownerEpoch: Count,
      })
      .parse(raw);
    return retentionResult(
      [],
      [],
      [{ kind: 'attachment-intake', id: value.requestId, path: 'requestId' }],
    );
  }
  if ((pdfEvents as readonly string[]).includes(type)) {
    const value = z
      .strictObject({
        requestId: Id,
        revision: Count,
        state: PdfImportStateSchema,
        attemptId: Id.nullable(),
        ownerEpoch: Count,
      })
      .parse(raw);
    return retentionResult(
      [],
      [],
      [{ kind: 'knowledge-pdf-import', id: value.requestId, path: 'requestId' }],
    );
  }
  if (type === 'TaskModelResourcesRefreshed') {
    const value = z
      .strictObject({ revision: Count, snapshotHash: Hash, snapshotRevision: Count })
      .parse(raw);
    return retentionResult([
      retentionEdge(value.snapshotHash, 'task-resource-snapshot', 'snapshotHash'),
    ]);
  }
  if (type === 'ResourceRootHandoffCommitted') {
    const value = z
      .strictObject({ artifactHash: Hash, routeDecisionId: Id, modelEntryId: Id })
      .parse(raw);
    return retentionResult([
      retentionEdge(value.artifactHash, 'resource-root-handoff' as UserFormat, 'artifactHash'),
    ]);
  }
  if (type === 'UserAttachmentsActivated') {
    const value = retainedCommitDetail(
      raw,
      z.strictObject({
        associationId: Hash,
        target: AttachmentAssociationSchema.shape.target,
        manifestHashes: z.array(Hash),
      }),
    );
    return retentionResult(
      value.manifestHashes.map((hash, index) =>
        retentionEdge(hash, 'attachment-manifest', `manifestHashes[${index}]`),
      ),
      [],
      [{ kind: 'task-attachment', id: value.associationId, path: 'associationId' }],
    );
  }
  if (type === 'UserAttachmentRevoked') {
    const value = retainedCommitDetail(raw, z.strictObject({ associationId: Hash }));
    return retentionResult(
      [],
      [],
      [{ kind: 'task-attachment', id: value.associationId, path: 'associationId' }],
    );
  }
  if (type === 'UserKnowledgeBound')
    return knowledgeBindingRetention(retainedCommitDetail(raw, KnowledgeBindingSchema));
  if (type === 'UserKnowledgeRevoked') {
    const value = retainedCommitDetail(
      raw,
      z.strictObject({ collectionId: Id, generationHash: Hash }),
    );
    return retentionResult([
      retentionEdge(value.generationHash, 'knowledge-generation', 'generationHash'),
    ]);
  }
  return undefined;
}
