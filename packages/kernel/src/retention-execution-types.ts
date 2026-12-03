import { z } from 'zod';
import type {
  RetentionArtifactFormat,
  RetentionPolicyResult,
} from './artifact-retention-policy.js';

export type ExecutionArtifactFormat =
  | import('./retention-execution-evaluation.js').EvalArtifactFormat
  | 'cluster-config'
  | 'cluster-packet'
  | 'cluster-checkpoint'
  | 'cluster-knowledge-scope'
  | `cluster-message:${string}`
  | `scope-tool-result:${string}`
  | 'work-plan'
  | 'work-actions'
  | 'composition-report'
  | 'evidence-view'
  | 'evidence-patch'
  | 'research-view-tool-result'
  | 'research-patch-tool-result'
  | 'evaluation-case'
  | 'evaluation-trial-receipt'
  | 'evaluation-protocol'
  | 'evaluation-report'
  | 'evaluation-build'
  | 'evaluation-grade'
  | 'evaluation-clone'
  | 'evaluation-treatment'
  | 'execution-manifest'
  | 'execution-result';

export interface RetentionRecordLink {
  kind: string;
  id: string;
  path: string;
}
export type ExecutionCrossDomainFormat =
  | 'work-proposal'
  | 'user-context'
  | 'model-request'
  | 'model-output'
  | 'knowledge-generation'
  | 'research-dossier'
  | 'procedure-definition'
  | 'harness-policy'
  | 'subagent-result'
  | 'delegate-tool-result'
  | 'user-tool-result'
  | 'object-tool-result'
  | 'user-tool-receipt';
export interface ExecutionRetentionResult extends RetentionPolicyResult {
  records?: RetentionRecordLink[];
}
export const Hash = z.string().regex(/^[a-f0-9]{64}$/);
export const Id = z.string().min(1);
export const Text = z.string();
export const Count = z.number().int().nonnegative();
export const NullableHash = Hash.nullable();
export const refs = (
  hash: string | null | undefined,
  format: RetentionArtifactFormat | ExecutionArtifactFormat | ExecutionCrossDomainFormat,
  path: string,
) => (hash ? [{ hash, format: format as RetentionArtifactFormat, path }] : []);
export const link = (
  kind: string,
  id: string | null | undefined,
  path: string,
): RetentionRecordLink[] => (id ? [{ kind, id, path }] : []);
export const result = (
  edges: RetentionPolicyResult['edges'] = [],
  blockers: string[] = [],
  records: RetentionRecordLink[] = [],
): ExecutionRetentionResult => ({ edges, blockers, ...(records.length ? { records } : {}) });
