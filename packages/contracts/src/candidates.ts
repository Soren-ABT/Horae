import { Sha256HexSchema as Hash } from './protocol-primitives.js';
import { z } from 'zod';
export const CandidateAttemptSchema = z.strictObject({
  id: z.string(),
  taskId: z.string(),
  runId: z.string().nullable(),
  scopeId: z.string().nullable(),
  scopeEpoch: z.number().int().nonnegative(),
  generation: z.number().int().nonnegative(),
  inputVersion: z.number().int().positive(),
  contractVersion: z.number().int().positive(),
  authorizationVersion: z.number().int().positive(),
  startWorkspaceRevisionHash: Hash.nullable(),
  modelBindingHash: Hash,
  policyHash: Hash.nullable(),
  taskBudgetLimit: z.number().nonnegative(),
  scopeBudgetLimit: z.number().nonnegative().nullable(),
  availableBudgetAtStart: z.number().nonnegative(),
  firstOperationId: z.string(),
  contextArtifactHash: Hash.nullable(),
});
export interface CandidateVersion {
  /** Immutable admission-time attempt, absent on legacy candidates. */
  attemptHash?: string;
  /** Frozen membership, including associated context/advisor calls; amounts settle in the ledger. */
  attemptOperationIds?: string[];
  id: string;
  taskId: string;
  scopeId: string | null;
  parentCandidateId: string | null;
  turnId: string;
  operationId: string;
  artifactHash: string;
  version: number;
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
  conditionSetHash: string;
  conditionIds: string[];
  workspaceRevisionHash: string | null;
  dossierRef: { id: string; revision: number; artifactHash: string } | null;
  readSet: Array<{ kind: string; id: string; version: string }>;
  createdSequence: number;
}
export interface CandidateAttempt {
  id: string;
  taskId: string;
  runId: string | null;
  scopeId: string | null;
  scopeEpoch: number;
  generation: number;
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
  startWorkspaceRevisionHash: string | null;
  modelBindingHash: string;
  policyHash: string | null;
  taskBudgetLimit: number;
  scopeBudgetLimit: number | null;
  availableBudgetAtStart: number;
  firstOperationId: string;
  contextArtifactHash: string | null;
}
export interface ValidationReceipt {
  id: string;
  candidateId: string;
  artifactHash: string;
  layer: 'STRUCTURE' | 'EXECUTION' | 'DOMAIN' | 'ACCEPTANCE';
  checkerId: string;
  checkerVersion: string;
  conditionIds: string[];
  status: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'HARNESS_ERROR';
  sourceId: string;
  reason: string;
}
export interface CandidateAssessment {
  candidate: CandidateVersion;
  status: 'PROPOSED' | 'ELIGIBLE' | 'INELIGIBLE';
  coveredConditionIds: string[];
  reasons: string[];
  receipts: ValidationReceipt[];
}
export interface CandidatePortfolio {
  quality?: Array<{
    candidateId: string;
    measurement: {
      objectiveId: string;
      lower: number;
      upper: number;
      reportHashes: string[];
      uniqueObservationCount: number;
      independentlyConfirmed: boolean;
    } | null;
  }>;
  incumbentCandidateId: string | null;
  candidates: CandidateAssessment[];
}
export const SelectCandidateSchema = z.strictObject({
  taskId: z.string().min(1).max(128),
  expectedRevision: z.number().int().positive(),
  candidateId: z.string().min(1).max(128),
  artifactHash: z.string().regex(/^[a-f0-9]{64}$/),
  reason: z.string().trim().min(1).max(2048),
});
