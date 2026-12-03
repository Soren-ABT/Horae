import { z } from 'zod';
import { MemoryConditionsSchema } from './context-memory.js';
const Id = z.string().min(1).max(160),
  Hash = z.string().regex(/^[a-f0-9]{64}$/);
export const MemoryApplicationInputSchema = z.strictObject({
  memoryId: Id,
  version: Hash,
  purpose: z.enum(['METHOD', 'FACT', 'CASE', 'COUNTEREXAMPLE']),
  intendedAction: z.string().trim().min(1).max(1000),
  conditions: MemoryConditionsSchema.optional(),
  unknownConditions: z.array(z.string().max(256)).max(16).optional(),
  conditionDifferences: z.array(z.string().max(512)).max(16).optional(),
  calibrationActions: z.array(z.string().max(512)).max(16).optional(),
});
export type MemoryApplicationInput = z.infer<typeof MemoryApplicationInputSchema>;
export const MemoryFailureStageSchema = z.enum([
  'EXTRACTION',
  'INDEXING',
  'QUERY',
  'PRESENTATION',
  'CONDITION',
  'USE',
  'ENVIRONMENT',
  'BUDGET',
  'UNKNOWN',
]);
export const MemoryFeedbackInputSchema = z.strictObject({
  applicationId: Id,
  stage: MemoryFailureStageSchema,
  note: z.string().trim().min(1).max(2048),
  sourceHashes: z.array(Hash).min(1).max(8),
  suggestion: z.enum(['KEEP', 'NARROW_CONDITIONS', 'COUNTEREXAMPLE', 'CORRECT', 'RECHECK']),
});
export interface MemoryExposure {
  id: string;
  taskId: string;
  scopeId: string | null;
  operationId: string;
  viewId: string;
  memoryId: string;
  version: string;
  kind: string;
  contentHash: string;
  offsetBytes: number;
  lengthBytes: number;
}
export interface MemoryApplication extends MemoryApplicationInput {
  sourceProjectId?: string;
  sourceTaskId?: string;
  id: string;
  taskId: string;
  scopeId: string | null;
  operationId: string;
  kind: string;
  exposureIds: string[];
  inputVersion: number;
  authorizationVersion: number;
  outcomes: Array<{
    id: string;
    kind: 'TOOL' | 'CANDIDATE' | 'VALIDATION';
    artifactHash: string;
    status: string;
  }>;
  feedback: Array<z.infer<typeof MemoryFeedbackInputSchema> & { operationId: string }>;
}
export interface MemoryFeedbackView {
  comparisonExperiences?: unknown[];
  exposures: MemoryExposure[];
  applications: MemoryApplication[];
  comparisons: Array<{
    id: string;
    candidateIds: string[];
    comparable: boolean;
    reason: string;
    uniqueSourceCount: number;
    uniqueObservationCount: number;
    independence: 'NOT_ESTABLISHED';
    commonSourceKeys: string[];
    independenceBasis: string[];
    attempts: Array<{
      candidateId: string;
      facts: import('./candidates.js').CandidateAttempt | null;
      operationIds: string[];
      actualCost: number | null;
      toolRequestIds: string[];
      executionJobIds: string[];
    }>;
    attemptHashes: Array<string | null>;
    integration: unknown;
  }>;
}
