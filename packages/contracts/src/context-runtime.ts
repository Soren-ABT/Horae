import { z } from 'zod';
import { MemoryKindSchema } from './runtime-learning.js';
import {
  MemoryConditionsSchema,
  MemoryDetailsSchema,
  type MemoryDetails,
  type MemoryDependencies,
  type MemoryConditions,
} from './context-memory.js';
const Hash = z.string().regex(/^[a-f0-9]{64}$/),
  Id = z.string().min(1).max(160);
export const MemoryUpdateSchema = z.strictObject({
  key: z.string().trim().min(1).max(100),
  expectedVersion: Hash.nullable(),
  content: z.string().trim().min(1).max(4096),
  kind: MemoryKindSchema.optional(),
  conditions: MemoryConditionsSchema.optional(),
  recheckWhen: z.array(z.string().trim().min(1).max(512)).max(8).optional(),
  details: MemoryDetailsSchema.optional(),
  clearFields: z
    .array(z.enum(['conditions', 'recheckWhen', 'details', 'sources']))
    .max(4)
    .optional(),
  retrievalState: z.enum(['DEFAULT', 'ARCHIVED']).optional(),
  sources: z
    .array(z.strictObject({ id: Id, artifactHash: Hash }))
    .min(1)
    .max(8),
  disposition: z.enum(['REMEMBER', 'INVALIDATE']).default('REMEMBER'),
});
export type MemoryUpdate = z.infer<typeof MemoryUpdateSchema>;
export interface ContextSourceRef {
  readViewId?: string;
  readOperationId?: string;
  memoryIdentity?: { kind: string; id: string; version: string };
  visual?: {
    originalPdfHash: string;
    pageIndex: number;
    imageHash: string;
    producerOperationId: string;
    verification: string;
    collectionId?: string;
    documentId?: string;
    generationHash?: string;
  };
  id: string;
  kind: string;
  artifactHash: string;
  contentHash: string;
  offsetBytes: number;
  lengthBytes: number;
  exposure: 'CONTENT' | 'REFERENCE';
  derivedFrom?: Array<{
    id: string;
    artifactHash: string;
    offsetBytes: number;
    lengthBytes: number;
  }>;
  document?: {
    documentId: string;
    collectionId: string;
    generationHash: string;
    totalBytes: number;
    originalPdfHash?: string;
    allPagesHaveText?: boolean;
  };
}
/** One model-visible replacement. Byte offsets refer to the original UTF-8 tool result. */
export interface ToolResultPruning {
  sourceOperationId: string;
  providerCallId: string;
  originalArtifactHash: string;
  replacementDigest: string;
  originalBytes: number;
  replacementBytes: number;
  headBytes: number;
  tailBytes: number;
  estimate: {
    method: 'utf8-json-string-v1';
    inputTokensBefore: number;
    inputTokensAfter: number;
    inputTokensSaved: number;
    /** Uncached input tariff only. The price is unknown for a call-count allowance. */
    inputMicroUsdSaved: number | null;
    priceProfileHash: string;
  };
}

export interface RuntimeContextView {
  id: string;
  taskId: string;
  scopeId: string | null;
  operationId: string;
  turnId: string;
  architecture: 'SINGLE' | 'ULTRA';
  generation: number;
  policyHash?: string | null;
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
  contextArtifactHash: string;
  instructionsHash: string;
  workingStateHash: string;
  actualInputHash: string;
  inputBytes: number;
  inputTokens: number;
  outputReserve: number;
  inputCeiling: number;
  budget?: {
    modelContextTokens: number;
    maxOutputTokens: number;
    inputTokenAllowance: number;
    finalEstimatedTokens: number;
    estimateMethod: 'UTF8_BYTES_UPPER_BOUND';
    requiredBytes: number | null;
    optionalBytes: number | null;
    hardByteLimit: number | null;
  };
  sources: ContextSourceRef[];
  /** Disclosures introduced by this request packet, excluding retained native exchanges. */
  ownSources?: ContextSourceRef[];
  omittedIds: string[];
  requiredRefs: string[];
  sessionId: string | null;
  retainedNativeTurns: Array<{ operationId: string; promptHash: string; completionHash: string }>;
  toolResultPruning?: ToolResultPruning[];
  previousViewId: string | null;
}
export interface TaskMemoryEntry {
  schemaVersion?: 2;
  recordedAt?: string;
  details?: MemoryDetails;
  dependencies?: MemoryDependencies;
  retrievalState?: 'DEFAULT' | 'ARCHIVED';
  sourceBindings?: ContextSourceRef[];
  conditions?: MemoryConditions;
  recheckWhen?: string[];
  producer?: { operationId: string; contextJobId: string; consumer: string };
  kind?: z.infer<typeof MemoryKindSchema>;
  id: string;
  version: string;
  taskId: string;
  scopeId: string | null;
  key: string;
  content: string;
  sources: MemoryUpdate['sources'];
  operationId: string;
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
  state: 'ACTIVE' | 'INVALIDATED';
  previousVersion: string | null;
}
