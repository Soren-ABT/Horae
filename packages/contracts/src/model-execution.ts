import {
  WireIdentifierSchema as Id,
  Sha256HexSchema as Hash,
  RevisionSchema as Revision,
} from './protocol-primitives.js';
import { z } from 'zod';
import { ModelEndpointSchema } from './endpoints.js';
import { ModelParametersSchema } from './model-parameters.js';
import { ModelBackendSchema } from './model-backend.js';
import { VideoManifestSchema } from './video.js';
import { RuntimeRefSchema, RuntimeConsumerSchema } from './runtime.js';

// Kept independent of index.ts/provider implementation to avoid runtime import cycles.
const Provider = z.enum(['openai', 'anthropic', 'google']);
export const EmbeddingRequestSchema = z.strictObject({
  input: z
    .array(
      z
        .string()
        .min(1)
        .refine((s) => new TextEncoder().encode(s).length <= 8192),
    )
    .min(1)
    .max(8),
  dimensions: z.number().int().min(1).max(3072),
});
export const ProviderImageSchema = z.strictObject({
  artifactHash: Hash,
  mimeType: z.literal('image/jpeg'),
  data: z.string().min(4).max(1400000),
  width: z.number().int().min(1).max(2000),
  height: z.number().int().min(1).max(2000),
});
export const ModelAdapterProfileSchema = z.enum([
  'text-single-standard-no-tools-v1',
  'native-client-tools-v1',
  'embedding-v1',
  'vision-text-v1',
]);
export const RealModelBindingSchema = z.strictObject({
  provider: Provider,
  model: z.string().trim().min(1).max(200),
  revision: Revision,
  connectionId: Id,
  connectionRevision: Revision,
  endpoint: ModelEndpointSchema,
  parameters: ModelParametersSchema.optional(),
  adapterProfile: ModelAdapterProfileSchema,
  priceProfileId: Id,
  priceProfileRevision: Revision,
  priceProfileHash: Hash,
});
export type RealModelBinding = z.infer<typeof RealModelBindingSchema>;
export const ModelRequestArtifactSchema = z.strictObject({
  version: z.literal(1),
  kind: z.enum([
    'reasoning-certificate-request',
    'model-text-request',
    'context-management-request',
  ]),
  contextJobId: Id.optional(),
  taskId: Id,
  inputVersion: Revision,
  contractVersion: Revision,
  logicalTurnId: Id,
  contextArtifactHash: Hash.optional(),
  turnId: Id.optional(),
  nativeSessionId: Id.optional(),
  connectionId: Id,
  connectionRevision: Revision,
  priceProfileHash: Hash,
  request: z.strictObject({
    prompt: z.string().min(1).max(1_000_000),
    maxOutputTokens: z.number().int().min(1).max(1_000_000),
    embedding: EmbeddingRequestSchema.optional(),
    images: z.array(ProviderImageSchema).min(1).max(1).optional(),
    video: VideoManifestSchema.optional(),
    native: z
      .strictObject({ provider: Provider, body: z.record(z.string(), z.unknown()) })
      .optional(),
  }),
});
export type ModelRequestArtifact = z.infer<typeof ModelRequestArtifactSchema>;
export const ModelPrepareSchema = z.strictObject({
  id: Id,
  taskId: Id,
  ownerEpoch: Revision,
  expectedRevision: Revision,
  operationId: Id,
  turnKey: Id.default('initial'),
  connectionId: Id,
  connectionRevision: Revision,
  requestArtifactHash: Hash,
  priceProfile: z.unknown(),
  expectedPriceProfileHash: Hash,
  maxOutputTokens: z.number().int().min(1).max(1_000_000),
});
export const ModelReleaseSchema = z.strictObject({
  id: Id,
  taskId: Id,
  ownerEpoch: Revision,
  operationId: Id,
  credentialLease: z
    .strictObject({ apiConnectionId: Id, credentialGeneration: Revision, quotaGroupId: Id })
    .optional(),
});
export const ModelResultSchema = ModelReleaseSchema.extend({
  streamArtifactHash: Hash,
  candidateArtifactHash: Hash.optional(),
});
export const ModelUnknownSchema = ModelReleaseSchema.extend({
  reasonCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
});
export const ModelGetSchema = z.strictObject({ taskId: Id, operationId: Id });
export const ModelAdapterConfigSchema = z.strictObject({
  id: Id,
  label: z.string(),
  provider: Provider,
  model: z.string(),
  revision: Revision,
  baseUrl: ModelEndpointSchema,
  backend: ModelBackendSchema.optional(),
  parameters: ModelParametersSchema.optional(),
  endpointProfile: z.enum(['official', 'custom-https', 'local']),
  capabilities: z.strictObject({
    streaming: z.literal(true),
    nativeContinuation: z.boolean(),
    tools: z.boolean(),
    reasoning: z.boolean(),
  }),
});
export const ModelExecutionRecordSchema = z.strictObject({
  attemptHash: Hash.optional(),
  contextJobId: Id.optional(),
  originRuntime: RuntimeRefSchema.optional(),
  consumer: RuntimeConsumerSchema.optional(),
  nativeSessionId: Id.optional(),
  operationId: Id,
  taskId: Id,
  requestArtifactHash: Hash,
  contextArtifactHash: Hash.optional(),
  turnId: Id.optional(),
  request: ModelRequestArtifactSchema.shape.request,
  maxOutputTokens: z.number().int().min(1).max(1_000_000),
  config: ModelAdapterConfigSchema,
  priceProfile: z.unknown(),
  priceProfileHash: Hash,
  binding: RealModelBindingSchema,
  turnKey: Id,
  inputVersion: Revision,
  contractVersion: Revision,
});
export type ModelExecutionRecord = z.infer<typeof ModelExecutionRecordSchema>;
