import {
  userRecordRetentionPolicy,
  userArtifactRetentionPolicy,
  userEventRetentionPolicy,
  userReceiptValueRetentionPolicy,
} from './retention-user-policy.js';
import {
  executionRecordRetentionPolicy,
  executionArtifactRetentionPolicy,
  executionEventRetentionPolicy,
  executionReceiptValueRetentionPolicy,
} from './retention-execution.js';
import { auditedMetadataRetentionPolicy } from './retention-metadata.js';
import { checkpointArtifactRetentionPolicy } from './retention-checkpoints.js';

export type RetentionArtifactFormat =
  | import('./retention-user-common.js').UserRetentionArtifactFormat
  | import('./retention-execution-types.js').ExecutionArtifactFormat
  | 'opaque'
  | 'conservative'
  | 'project-manifest'
  | 'workspace-revision'
  | 'preset-config'
  | 'memory-checkpoint'
  | 'checkpoint-state'
  | 'checkpoint-material'
  | 'context-vector'
  | 'context-reading-report'
  | 'context-compaction-summary'
  | 'context-history-cut';
export interface RetentionEdge {
  hash: string;
  format: RetentionArtifactFormat;
  path: string;
}
export interface RetentionPolicyResult {
  edges: RetentionEdge[];
  blockers: string[];
  records?: Array<{ kind: string; id: string; path: string }>;
  snapshots?: Array<{ kind: string; id: string; value: unknown; path?: string }>;
  historicalEvents?: Array<{ type: string; payload: unknown }>;
}
const blocked = (code: string): RetentionPolicyResult => ({ edges: [], blockers: [code] });

/** Each persisted kind has one owning policy. Unknown writers never inherit an empty graph. */
export function recordRetentionPolicy(
  kind: string,
  id: string,
  raw: unknown,
): RetentionPolicyResult {
  return (
    userRecordRetentionPolicy(kind, id, raw) ??
    executionRecordRetentionPolicy(kind, id, raw) ??
    blocked(`UNSUPPORTED_RECORD_KIND:${kind}`)
  );
}

/** Format authority comes from the referring owner, not from names inside arbitrary user JSON. */
export function artifactRetentionPolicy(
  format: RetentionArtifactFormat,
  raw: unknown,
): RetentionPolicyResult {
  if (format === 'opaque' || format === 'conservative') return { edges: [], blockers: [] };
  return (
    userArtifactRetentionPolicy(format, raw) ??
    executionArtifactRetentionPolicy(format, raw) ??
    checkpointArtifactRetentionPolicy(format, raw) ??
    blocked(`UNSUPPORTED_ARTIFACT_FORMAT:${format}`)
  );
}
export function receiptRetentionPolicy(raw: unknown): RetentionPolicyResult {
  if (raw === null || typeof raw === 'boolean' || typeof raw === 'number')
    return { edges: [], blockers: [] };
  return (
    userReceiptValueRetentionPolicy(raw) ??
    executionReceiptValueRetentionPolicy(raw) ??
    blocked('UNSUPPORTED_RECEIPT_RESULT')
  );
}
export function metadataRetentionPolicy(key: string, raw: unknown): RetentionPolicyResult {
  return auditedMetadataRetentionPolicy(key, raw) ?? blocked(`UNSUPPORTED_METADATA_KEY:${key}`);
}
export function eventRetentionPolicy(type: string, raw: unknown): RetentionPolicyResult {
  return (
    userEventRetentionPolicy(type, raw) ??
    executionEventRetentionPolicy(type, raw) ??
    blocked(`UNSUPPORTED_EVENT_TYPE:${type}`)
  );
}

/** Extra preservation only: literal hash hints cannot certify a record or format. */
export function conservativeHashHints(value: unknown): string[] {
  const found = new Set<string>(),
    pending = [value];
  while (pending.length) {
    const current = pending.pop();
    if (typeof current === 'string')
      for (const match of current.matchAll(/[a-f0-9]{64}/g)) found.add(match[0]);
    else if (Array.isArray(current)) {
      for (const child of current) pending.push(child);
    } else if (current && typeof current === 'object') {
      for (const child of Object.values(current)) pending.push(child);
    }
  }
  return [...found];
}
