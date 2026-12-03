import { z } from 'zod';
import {
  SaveApiConnectionInputSchema,
  SaveModelEntryInputSchema,
  SaveRolePoolInputSchema,
} from '../../contracts/src/model-resources.js';
import {
  ConnectionRecordFieldsSchema,
  ConnectionRecordSchema,
} from '../../contracts/src/connections.js';
import { PdfImportProcessIdentitySchema } from '../../contracts/src/pdf-import-internal.js';
import { ResourcePreferencesSchema } from './retention-user-resources.js';
const Id = z.string().min(1),
  Count = z.number().int().nonnegative(),
  Hash = z.string().regex(/^[a-f0-9]{64}$/);
export const ApiRecord = z.strictObject({
  version: z.literal(2),
  id: Id,
  revision: Count,
  label: SaveApiConnectionInputSchema.shape.label,
  provider: SaveApiConnectionInputSchema.shape.provider,
  endpoint: SaveApiConnectionInputSchema.shape.endpoint,
  backend: SaveApiConnectionInputSchema.shape.backend,
  credentialRef: Id.nullable(),
  credentialGeneration: Count,
  quotaGroupId: Id,
  quota: SaveApiConnectionInputSchema.shape.quota,
  enabled: z.boolean(),
  deleted: z.boolean(),
});
export const ApiSummary = ApiRecord.omit({ credentialRef: true, deleted: true }).extend({
  hasCredential: z.boolean(),
});
export const ModelSummary = SaveModelEntryInputSchema.omit({ expectedRevision: true }).extend({
  version: z.literal(2),
  id: Id,
  revision: Count,
  label: Id,
  verification: ConnectionRecordSchema.shape.verification,
});
export const ModelRecord = ModelSummary.extend({ deleted: z.boolean() });
export const Pool = z.strictObject({
  role: SaveRolePoolInputSchema.shape.role,
  revision: Count,
  members: SaveRolePoolInputSchema.shape.members,
  defaultModelEntryId: SaveRolePoolInputSchema.shape.defaultModelEntryId,
  strategy: SaveRolePoolInputSchema.shape.strategy,
  enabled: z.boolean(),
});
export const Catalog = z.strictObject({
  version: z.literal(2),
  revision: Count,
  connections: z.array(ApiSummary),
  models: z.array(ModelSummary),
  pools: z.array(Pool),
  preferences: ResourcePreferencesSchema,
});
export const Credential = z.strictObject({
  apiConnectionId: Id,
  credentialGeneration: Count,
  credentialRef: Id,
  quotaGroupId: Id,
});
export const ConnectionSummary = ConnectionRecordFieldsSchema.omit({
  credentialRef: true,
  deleted: true,
}).extend({ hasCredential: z.boolean() });
const AttemptFields = {
  requestId: Id,
  attemptId: Id.nullable(),
  ownerEpoch: Count,
  revision: Count,
  profileHash: Hash,
  resourceHash: Hash,
  activeProcess: z
    .strictObject({ index: Count, identity: PdfImportProcessIdentitySchema })
    .nullable(),
  exitUnconfirmed: z.boolean(),
};
const SourceFields = {
  index: Count,
  fileName: Id,
  documentPath: Id,
  sourcePath: Id.optional(),
  originalHash: Hash.optional(),
  originalSize: Count.optional(),
  parsedArtifactHash: Hash.optional(),
};
export const AttachmentAttempt = z.strictObject({
  ...AttemptFields,
  sources: z.array(
    z.strictObject({
      ...SourceFields,
      id: Id,
      kind: z.enum(['PDF', 'TEXT', 'REGISTERED', 'UNSUPPORTED']),
      failed: z.boolean(),
    }),
  ),
});
export const PdfAttempt = z.strictObject({
  ...AttemptFields,
  collection: z.strictObject({ id: Id, label: Id }),
  sources: z.array(z.strictObject(SourceFields)),
});
