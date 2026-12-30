import { z } from 'zod';
import { AttachmentPreparationSchema } from '../../contracts/src/attachments.js';
import { KnowledgeSummarySchema } from '../../contracts/src/knowledge.js';
import { KnowledgePdfImportSchema } from '../../contracts/src/pdf-api.js';
import { ConnectionRecordSchema } from '../../contracts/src/connections.js';
import {
  ResourcePreferencesSchema,
  FrozenResourceCandidateSchema,
  TaskResourceSnapshotBodySchema,
} from './retention-user-resources.js';
import {
  knowledgeSummaryRetention,
  userKnowledgeArtifactRetention,
} from './retention-user-knowledge.js';
import {
  combineRetention,
  retentionEdge,
  retentionResult,
  type UserRetentionResult,
} from './retention-user-common.js';
import * as S from './retention-user-resource-receipt-schemas.js';
import { taskViewRetention } from './retention-execution-operations.js';
const Hash = z.string().regex(/^[a-f0-9]{64}$/),
  Count = z.number().int().nonnegative();

function attachmentView(raw: unknown): UserRetentionResult {
  const value = AttachmentPreparationSchema.parse(raw);
  return combineRetention(
    retentionResult(
      [
        ...(value.manifestHash
          ? [retentionEdge(value.manifestHash, 'attachment-manifest', 'manifestHash')]
          : []),
        ...value.items.flatMap((item, index) =>
          item.originalHash
            ? [retentionEdge(item.originalHash, 'opaque', `items[${index}].originalHash`)]
            : [],
        ),
      ],
      [],
      [{ kind: 'attachment-intake', id: value.requestId, path: 'requestId' }],
    ),
    value.manifest
      ? userKnowledgeArtifactRetention('attachment-manifest', value.manifest)
      : undefined,
  );
}
function pdfView(raw: unknown): UserRetentionResult {
  const value = KnowledgePdfImportSchema.parse(raw);
  return combineRetention(
    retentionResult(
      value.sources.flatMap((source, index) =>
        source.originalHash
          ? [retentionEdge(source.originalHash, 'opaque', `sources[${index}].originalHash`)]
          : [],
      ),
      [],
      [{ kind: 'knowledge-pdf-import', id: value.requestId, path: 'requestId' }],
    ),
    value.collection ? knowledgeSummaryRetention(value.collection, 'collection') : undefined,
  );
}
function importAttempt(raw: unknown): UserRetentionResult {
  const value = S.AttachmentAttempt.or(S.PdfAttempt).parse(raw),
    kind = 'collection' in value ? 'knowledge-pdf-import' : 'attachment-intake';
  return retentionResult(
    value.sources.flatMap((source, index) => [
      ...(source.originalHash
        ? [retentionEdge(source.originalHash, 'opaque', `sources[${index}].originalHash`)]
        : []),
      ...(source.parsedArtifactHash
        ? [
            retentionEdge(
              source.parsedArtifactHash,
              'parsed-pdf',
              `sources[${index}].parsedArtifactHash`,
            ),
          ]
        : []),
    ]),
    [],
    [{ kind, id: value.requestId, path: 'requestId' }],
  );
}
/** Value schemas establish meaning; random receipt IDs provide no domain information. */
export function resourceReceiptValueRetentionPolicy(raw: unknown): UserRetentionResult | undefined {
  if (Array.isArray(raw)) {
    if (z.array(z.uuid()).safeParse(raw).success) return retentionResult(); // actual vault retired-reference list
    if (z.array(ConnectionRecordSchema.or(S.ConnectionSummary)).safeParse(raw).success)
      return retentionResult();
    return undefined;
  }
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as Record<string, unknown>;
  if ('generationHash' in value && KnowledgeSummarySchema.safeParse(raw).success)
    return knowledgeSummaryRetention(raw);
  if ('view' in value && 'snapshot' in value) {
    const result = z
      .strictObject({
        view: z.unknown(),
        snapshot: TaskResourceSnapshotBodySchema.extend({ artifactHash: Hash }).nullable(),
      })
      .safeParse(raw);
    if (result.success) {
      const { view, snapshot } = result.data;
      return combineRetention(
        taskViewRetention(view),
        snapshot
          ? retentionResult([
              retentionEdge(
                snapshot.artifactHash,
                'task-resource-snapshot',
                'snapshot.artifactHash',
              ),
            ])
          : undefined,
      );
    }
  }
  if ('connections' in value && 'models' in value && 'preferences' in value) {
    S.Catalog.parse(raw);
    return retentionResult();
  }
  if ('credentialGeneration' in value && 'credentialRef' in value && 'apiConnectionId' in value) {
    S.Credential.parse(raw);
    return retentionResult();
  }
  if ('pools' in value && 'catalogRevision' in value && 'artifactHash' in value) {
    const parsed = TaskResourceSnapshotBodySchema.extend({ artifactHash: Hash }).parse(raw);
    return retentionResult([
      retentionEdge(parsed.artifactHash, 'task-resource-snapshot', 'artifactHash'),
    ]);
  }
  if ('slot' in value && 'modelEntryId' in value && 'apiRevision' in value) {
    FrozenResourceCandidateSchema.parse(raw);
    return retentionResult();
  }
  if ('endpoint' in value && 'credentialGeneration' in value) {
    S.ApiRecord.or(S.ApiSummary).parse(raw);
    return retentionResult();
  }
  if ('apiConnectionId' in value && 'model' in value && 'maxOutputTokens' in value) {
    S.ModelRecord.or(S.ModelSummary).parse(raw);
    return retentionResult();
  }
  if ('role' in value && 'members' in value && 'strategy' in value) {
    S.Pool.parse(raw);
    return retentionResult();
  }
  if ('strategy' in value && 'limits' in value && 'executorPool' in value) {
    ResourcePreferencesSchema.parse(raw);
    return retentionResult();
  }
  if ('provider' in value && 'verification' in value && 'model' in value) {
    ConnectionRecordSchema.or(S.ConnectionSummary).parse(raw);
    return retentionResult();
  }
  if ('requestId' in value && 'items' in value && 'manifestHash' in value)
    return attachmentView(raw);
  if ('requestId' in value && 'collection' in value && 'sources' in value && 'state' in value)
    return pdfView(raw);
  if (
    'requestId' in value &&
    'sources' in value &&
    'attemptId' in value &&
    'exitUnconfirmed' in value
  )
    return importAttempt(raw);
  if ('items' in value && 'total' in value && 'nextOffset' in value) {
    const page = z
      .strictObject({
        items: z.array(AttachmentPreparationSchema.or(KnowledgePdfImportSchema)),
        total: Count,
        nextOffset: Count.nullable(),
      })
      .safeParse(raw);
    if (!page.success) return undefined;
    return combineRetention(
      ...page.data.items.map((item) =>
        'manifestHash' in item ? attachmentView(item) : pdfView(item),
      ),
    );
  }
  return undefined;
}
