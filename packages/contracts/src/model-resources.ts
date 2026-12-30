import { DEFAULT_MODEL_CONTEXT_TOKENS, MAX_MODEL_CONTEXT_TOKENS } from './limits.js';
import { RevisionSchema as Revision } from './protocol-primitives.js';
import { z } from 'zod';
import type { ModelBinding } from './index.js';
import { ModelGetSchema } from './model-execution.js';
import { ModelEndpointSchema, modelEndpointAllowed } from './endpoints.js';
import { ModelParametersSchema } from './model-parameters.js';
import { ReasoningDefaultsSchema } from './reasoning-dialogue.js';
import type { CollaborationSlot } from './collaboration.js';
import type { ConnectionProbeResult } from './connections.js';
import {
  backendProvider,
  backendUsesVault,
  fixedBackendEndpoint,
  ModelBackendSchema,
  type ModelBackend,
} from './model-backend.js';

const Id = ModelGetSchema.shape.taskId;
const Name = z.string().trim().min(1).max(128);
export const ResourceRoleSchema = z.enum([
  'LARGE_EXECUTOR',
  'SMALL_EXECUTOR',
  'COMMANDER',
  'REASONING',
  'CONTEXT',
  'EMBEDDING',
  'VISION',
]);
export type ResourceRole = z.infer<typeof ResourceRoleSchema>;
export const ResourceQuotaSchema = z.strictObject({
  concurrency: z.number().int().min(1).max(32).default(2),
  requestsPerMinute: z.number().int().min(1).max(100000).optional(),
  tokensPerMinute: z.number().int().min(1).max(100000000).optional(),
});
export const SaveApiConnectionInputSchema = z
  .strictObject({
    id: Id.optional(),
    expectedRevision: Revision.optional(),
    label: Name,
    provider: z.enum(['openai', 'anthropic', 'google']),
    endpoint: ModelEndpointSchema,
    backend: ModelBackendSchema.optional(),
    openaiProtocol: z.enum(['responses', 'chat-completions']).optional(),
    apiKey: z.string().min(1).max(16384).optional(),
    quotaGroupId: Id.optional(),
    quota: ResourceQuotaSchema.default({ concurrency: 2 }),
    enabled: z.boolean().default(true),
  })
  .superRefine((input, ctx) => {
    if (
      input.openaiProtocol &&
      (input.provider !== 'openai' ||
        (input.backend &&
          (input.backend.kind !== 'openai-chat' || input.openaiProtocol !== 'chat-completions')))
    )
      ctx.addIssue({
        code: 'custom',
        path: ['openaiProtocol'],
        message: 'Choose one OpenAI API format',
      });
    if (
      !modelEndpointAllowed(
        input.endpoint,
        input.openaiProtocol === 'chat-completions' ? { kind: 'openai-chat' } : input.backend,
      )
    )
      ctx.addIssue({
        code: 'custom',
        path: ['endpoint'],
        message: 'Endpoint must match the configured model backend',
      });
    if (!input.backend) return;
    if (input.provider !== backendProvider(input.backend))
      ctx.addIssue({
        code: 'custom',
        path: ['provider'],
        message: 'Provider protocol disagrees with the backend',
      });
    const fixed = fixedBackendEndpoint(input.backend);
    if (fixed && URL.parse(input.endpoint)?.href.replace(/\/$/u, '') !== fixed)
      ctx.addIssue({
        code: 'custom',
        path: ['endpoint'],
        message: 'Use the configured service endpoint',
      });
    if (!backendUsesVault(input.backend) && input.apiKey !== undefined)
      ctx.addIssue({
        code: 'custom',
        path: ['apiKey'],
        message: 'This backend uses a local login or needs no API key',
      });
  });
export type SaveApiConnectionInput = z.input<typeof SaveApiConnectionInputSchema>;
export interface ApiConnectionRecord {
  version: 2;
  id: string;
  revision: number;
  label: string;
  provider: 'openai' | 'anthropic' | 'google';
  endpoint: string;
  backend?: ModelBackend;
  credentialRef: string | null;
  credentialGeneration: number;
  quotaGroupId: string;
  quota: z.infer<typeof ResourceQuotaSchema>;
  enabled: boolean;
  deleted: boolean;
}
export type ApiConnectionSummary = Omit<ApiConnectionRecord, 'credentialRef' | 'deleted'> & {
  hasCredential: boolean;
};
export const ModelCapabilitiesSchema = z
  .strictObject({
    contextTokens: z
      .number()
      .int()
      .min(1024)
      .max(MAX_MODEL_CONTEXT_TOKENS)
      .default(DEFAULT_MODEL_CONTEXT_TOKENS),
    structuredText: z.boolean().default(true),
    nativeTools: z.boolean().optional(),
    vision: z.boolean().optional(),
    embedding: z
      .strictObject({
        dimensions: z.number().int().min(1).max(3072),
        version: z.string().trim().min(1).max(100),
        normalization: z.literal('L2'),
        /** Explicit extension for asymmetric, self-hosted loopback models. */
        sendInputType: z.literal(true).optional(),
      })
      .optional(),
  })
  .default({ contextTokens: DEFAULT_MODEL_CONTEXT_TOKENS, structuredText: true });
export const SaveModelEntryInputSchema = z.strictObject({
  id: Id.optional(),
  expectedRevision: Revision.optional(),
  apiConnectionId: Id,
  model: z.string().trim().min(1).max(200),
  label: Name.optional(),
  parameters: ModelParametersSchema.optional(),
  capabilities: ModelCapabilitiesSchema,
  maxOutputTokens: z.number().int().min(1).max(1000000).default(8192),
  enabled: z.boolean().default(true),
});
export type SaveModelEntryInput = z.input<typeof SaveModelEntryInputSchema>;
export interface ModelEntry extends z.infer<typeof SaveModelEntryInputSchema> {
  version: 2;
  id: string;
  revision: number;
  label: string;
  deleted: boolean;
  verification: 'UNTESTED' | 'VERIFIED' | 'FAILED';
}
export type ModelEntrySummary = Omit<ModelEntry, 'deleted'>;
export const SaveRolePoolInputSchema = z
  .strictObject({
    role: ResourceRoleSchema,
    expectedRevision: z.number().int().min(0),
    members: z
      .array(z.strictObject({ modelEntryId: Id, parameters: ModelParametersSchema.optional() }))
      .max(32),
    defaultModelEntryId: Id.nullable().default(null),
    strategy: z.enum(['FIXED', 'RANDOM']).default('FIXED'),
  })
  .superRefine((v, c) => {
    if (new Set(v.members.map((m) => m.modelEntryId)).size !== v.members.length)
      c.addIssue({ code: 'custom', message: 'Duplicate pool member' });
    if (v.defaultModelEntryId && !v.members.some((m) => m.modelEntryId === v.defaultModelEntryId))
      c.addIssue({ code: 'custom', message: 'Default must belong to pool' });
  });
export type SaveRolePoolInput = z.input<typeof SaveRolePoolInputSchema>;
export interface RolePool extends Omit<
  z.infer<typeof SaveRolePoolInputSchema>,
  'expectedRevision'
> {
  revision: number;
  enabled: boolean;
}
export const ResourceRunLimitsSchema = z.strictObject({
  maxCalls: z.number().int().min(1).max(1000000).default(100),
  maxSteps: z.number().int().min(1).max(200).default(40),
  maxActive: z.number().int().min(2).max(4).default(2),
  maxScopes: z.number().int().min(1).max(32).default(8),
  maxTurnsPerScope: z.number().int().min(1).max(200).default(16),
});
export const UltraRoleSchema = z.enum(['COMMANDER', 'LARGE_EXECUTOR', 'SMALL_EXECUTOR']);
export type UltraRole = z.infer<typeof UltraRoleSchema>;
export const ultraPinKeys = {
  COMMANDER: 'pinnedModelEntryId',
  LARGE_EXECUTOR: 'ultraLargeModelEntryId',
  SMALL_EXECUTOR: 'ultraSmallModelEntryId',
} as const;

export const ResourcePreferenceFieldsSchema = z.strictObject({
  expectedRevision: z.number().int().min(0),
  strategy: z.enum(['SINGLE', 'ULTRA']).default('SINGLE'),
  executorPool: z.enum(['LARGE_EXECUTOR', 'SMALL_EXECUTOR']).default('LARGE_EXECUTOR'),
  pinnedModelEntryId: Id.nullable().default(null),
  ultraLargeModelEntryId: Id.nullable().optional(),
  ultraSmallModelEntryId: Id.nullable().optional(),
  extraReview: z.boolean().default(false),
  reviewRounds: z.number().int().min(1).max(8).default(1),
  autoReasoning: z.boolean().default(true),
  reasoning: ReasoningDefaultsSchema.optional(),
  contextManagement: z.boolean().default(false),
  memoryProjectIds: z.array(Id).max(64).optional(),
  limits: ResourceRunLimitsSchema.default({
    maxCalls: 100,
    maxSteps: 40,
    maxActive: 2,
    maxScopes: 8,
    maxTurnsPerScope: 16,
  }),
  workspaceEdits: z.boolean().default(false),
  approvalMode: z.enum(['ASK', 'AUTO']).default('ASK'),
});
// Adding a model is an explicit, versioned command. It is never part of stored preferences.
export const SaveResourcePreferencesInputSchema = ResourcePreferenceFieldsSchema.extend({
  addToRole: z
    .strictObject({
      role: UltraRoleSchema,
      expectedCatalogRevision: z.number().int().nonnegative(),
    })
    .optional(),
});
export type ResourcePreferences = Omit<
  z.infer<typeof ResourcePreferenceFieldsSchema>,
  'expectedRevision'
> & { revision: number };
export type SaveResourcePreferencesInput = z.input<typeof SaveResourcePreferencesInputSchema>;
export interface ModelResourceCatalog {
  version: 2;
  revision: number;
  connections: ApiConnectionSummary[];
  models: ModelEntrySummary[];
  pools: RolePool[];
  preferences: ResourcePreferences;
}
export const ResourceDeleteInputSchema = z.strictObject({ id: Id, expectedRevision: Revision });
export const ImportModelEntriesInputSchema = z.strictObject({
  apiConnectionId: Id,
  expectedApiRevision: Revision,
  models: z.array(z.string().trim().min(1).max(200)).min(1).max(64),
  roles: z.array(ResourceRoleSchema).max(7).default([]),
});
export const FetchModelCatalogInputSchema = z.strictObject({
  apiConnectionId: Id,
  expectedRevision: Revision,
});
export const TestModelEntryInputSchema = z.strictObject({
  modelEntryId: Id,
  expectedRevision: Revision,
});
export const GetTaskModelResourcesInputSchema = z.strictObject({ taskId: Id });
export const RefreshTaskModelResourcesInputSchema = z.strictObject({
  taskId: Id,
  expectedRevision: Revision,
  expectedResourcesRevision: z.number().int().min(0),
});
export interface ModelCatalogResult {
  apiConnectionId: string;
  revision: number;
  models: string[];
  status: 'AVAILABLE' | 'UNSUPPORTED' | 'FAILED';
  code?: string;
}
export type ModelEntryProbeResult = ConnectionProbeResult & {
  modelEntryId: string;
  modelRevision: number;
};

export interface FrozenResourceCandidate {
  capabilities?: z.infer<typeof ModelCapabilitiesSchema>;
  modelEntryId: string;
  modelRevision: number;
  apiConnectionId: string;
  apiRevision: number;
  quotaGroupId: string;
  label: string;
  slot: CollaborationSlot;
}
export interface FrozenRolePool {
  role: ResourceRole;
  revision: number;
  strategy: 'FIXED' | 'RANDOM';
  defaultModelEntryId: string | null;
  members: FrozenResourceCandidate[];
}
export interface TaskResourceSnapshot {
  version: 2;
  taskId: string;
  revision: number;
  catalogRevision: number;
  preferences: ResourcePreferences;
  directChatModelId?: string;
  pools: FrozenRolePool[];
  artifactHash: string;
}
export function frozenModelSupportsVision(
  resources: TaskResourceSnapshot | null | undefined,
  binding: ModelBinding | null | undefined,
) {
  if (!binding || binding.provider === 'mock') return false;
  return (
    resources?.pools.some((pool) =>
      pool.members.some(({ capabilities, slot }) => {
        const model = slot.modelBinding;
        return (
          capabilities?.vision === true &&
          model.connectionId === binding.connectionId &&
          model.connectionRevision === binding.connectionRevision &&
          model.provider === binding.provider &&
          model.model === binding.model
        );
      }),
    ) === true
  );
}

export interface RouteDecision {
  version: 2;
  id: string;
  taskId: string;
  scopeId: string;
  epoch: number;
  role: ResourceRole;
  snapshotHash: string;
  modelEntryId: string;
  reason: 'PINNED' | 'COMMANDER' | 'DEFAULT' | 'RANDOM';
  candidate: FrozenResourceCandidate;
}
export interface ResourceBindingReference {
  apiConnectionId: string;
  apiRevision: number;
  modelEntryId: string;
  modelRevision: number;
  quotaGroupId: string;
}
export interface CredentialLease {
  apiConnectionId: string;
  credentialGeneration: number;
  credentialRef: string | null;
  quotaGroupId: string;
}

export const ManageModelResourcesSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('connection'), input: SaveApiConnectionInputSchema }),
  z.strictObject({ action: z.literal('model'), input: SaveModelEntryInputSchema }),
  z.strictObject({ action: z.literal('pool'), input: SaveRolePoolInputSchema }),
  z.strictObject({ action: z.literal('preferences'), input: SaveResourcePreferencesInputSchema }),
  z.strictObject({ action: z.literal('catalog'), input: FetchModelCatalogInputSchema }),
  z.strictObject({ action: z.literal('test'), input: TestModelEntryInputSchema }),
]);
export type ManageModelResources = z.input<typeof ManageModelResourcesSchema>;
export type ManageModelResourcesReply =
  ModelResourceCatalog | ModelCatalogResult | ModelEntryProbeResult;
