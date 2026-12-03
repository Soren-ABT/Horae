import type {
  RetentionArtifactFormat,
  RetentionPolicyResult,
  RetentionEdge,
} from './artifact-retention-policy.js';
import {
  USER_RECORD_REQUIRED_FIELDS,
  USER_RECORD_NONNULL_FIELDS,
} from './retention-user-record-required.js';
import { USER_RECORD_LITERAL_FIELDS } from './retention-user-record-literals.js';

/** Structured user formats are dispatched by their owner, never inferred from hash spelling. */
export type UserRetentionArtifactFormat =
  | import('./retention-reasoning.js').ReasoningRetentionArtifactFormat
  | UserToolRetentionArtifactFormat
  | 'model-request'
  | 'model-output'
  | 'work-proposal'
  | 'user-context'
  | 'runtime-context-view'
  | 'task-resource-snapshot'
  | 'capability-manifest'
  | 'candidate-attempt'
  | 'knowledge-generation'
  | 'knowledge-tool-result'
  | 'attachment-manifest'
  | 'attachment-association'
  | 'attachment-registration'
  | 'pdf-registration'
  | 'pdf-input-manifest'
  | 'pdf-extraction'
  | 'parsed-pdf'
  | 'pdf-page-layout'
  | 'research-dossier'
  | 'research-check'
  | 'research-policy'
  | 'task-memory-version'
  | 'experience-memory'
  | 'procedure-definition'
  | 'harness-policy'
  | 'runtime-policy'
  | 'runtime-handoff'
  | 'context-snapshot'
  | 'context-manager-proposal'
  | 'context-publication'
  | 'context-compaction'
  | 'context-retrieval-manifest'
  | 'reasoning-config'
  | 'reasoning-report'
  | 'reasoning-dialogue-history'
  | 'reasoning-dialogue-report'
  | 'reasoning-adoption'
  | 'reasoning-auto-trigger'
  | 'reasoning-policy'
  | 'reasoning-execution-config'
  | 'user-handoff'
  | 'collaboration-config'
  | 'collaboration-stage'
  | 'resource-root-handoff'
  | 'subagent-result'
  | 'task-fork-source'
  | 'memory-source'
  | 'procedure-validation-case'
  | 'comparison-prediction'
  | 'comparison-result'
  | 'memory-policy-development-report';
export type UserToolRetentionArtifactFormat =
  | 'user-tool-receipt'
  | 'user-tool-result'
  | 'project-tool-result'
  | 'workspace-tool-result'
  | 'execution-tool-result'
  | 'workspace-log-result'
  | 'browser-tool-result'
  | 'web-search-tool-result'
  | 'mcp-tool-result'
  | 'research-tool-result'
  | 'object-tool-result'
  | 'delegate-tool-result';
export interface RetentionRecordLink {
  kind: string;
  id: string;
  path: string;
}
export interface RetentionSnapshot {
  kind: string;
  id: string;
  value: unknown;
  path?: string;
}
export type UserRetentionResult = RetentionPolicyResult & {
  records?: RetentionRecordLink[];
  snapshots?: RetentionSnapshot[];
};
export type UserFormat =
  | RetentionArtifactFormat
  | UserRetentionArtifactFormat
  | 'evidence-patch'
  | 'evidence-view'
  | 'execution-manifest'
  | 'execution-result'
  | 'research-view-tool-result'
  | 'research-patch-tool-result'
  | 'work-plan';
export type ReferenceRule = readonly [path: string, format: UserFormat];
export interface UserRecordRule {
  /** Complete persisted top-level fields, from the owning writer/schema, including legacy optional fields. */
  fields: string;
  requiredFields?: string;
  references?: readonly ReferenceRule[];
  recordLinks?: readonly (readonly [path: string, kind: string])[];
  version?: readonly (string | number)[];
  inspect?: (value: Record<string, unknown>, id: string) => UserRetentionResult;
}
export const artifactHash = /^[a-f0-9]{64}$/;
export function retentionResult(
  edges: RetentionEdge[] = [],
  blockers: string[] = [],
  records: RetentionRecordLink[] = [],
  snapshots: RetentionSnapshot[] = [],
): UserRetentionResult {
  return {
    edges,
    blockers,
    ...(records.length ? { records } : {}),
    ...(snapshots.length ? { snapshots } : {}),
  };
}
export function retentionEdge(hash: unknown, format: UserFormat, path: string): RetentionEdge {
  if (typeof hash !== 'string' || !artifactHash.test(hash))
    throw new Error(`INVALID_ARTIFACT_REFERENCE:${path}`);
  // The owner format union is wired into the central union by the composition owner.
  return { hash, format: format as RetentionArtifactFormat, path };
}
export function closedObject(
  raw: unknown,
  fields: string,
  context: string,
): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error(`INVALID_OBJECT:${context}`);
  const value = raw as Record<string, unknown>,
    allowed = new Set(fields.split(/\s+/).filter(Boolean));
  for (const key of Object.keys(value))
    if (!allowed.has(key)) throw new Error(`UNSUPPORTED_FIELD:${context}.${key}`);
  return value;
}
function valuesAt(
  raw: unknown,
  segments: string[],
  path: string,
): Array<{ value: unknown; path: string }> {
  if (!segments.length) return raw == null ? [] : [{ value: raw, path }];
  if (raw == null) return [];
  const [head, ...rest] = segments;
  if (head === '*') {
    if (!Array.isArray(raw)) throw new Error(`EXPECTED_ARRAY:${path}`);
    return raw.flatMap((value, index) => valuesAt(value, rest, `${path}[${index}]`));
  }
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new Error(`INVALID_REFERENCE_CONTAINER:${path}`);
  return valuesAt((raw as Record<string, unknown>)[head!], rest, path ? `${path}.${head}` : head!);
}
export function referencedArtifacts(
  raw: unknown,
  references: readonly ReferenceRule[],
): RetentionEdge[] {
  return references.flatMap(([path, format]) =>
    valuesAt(raw, path.split('.'), '').map((entry) =>
      retentionEdge(entry.value, format, entry.path),
    ),
  );
}
export function referencedRecords(
  raw: unknown,
  rules: readonly (readonly [path: string, kind: string])[],
): RetentionRecordLink[] {
  return rules.flatMap(([path, kind]) =>
    valuesAt(raw, path.split('.'), '').map((entry) => {
      if (typeof entry.value !== 'string' || !entry.value)
        throw new Error(`INVALID_RECORD_REFERENCE:${entry.path}`);
      return { kind, id: entry.value, path: entry.path };
    }),
  );
}
export function combineRetention(
  ...values: Array<UserRetentionResult | undefined>
): UserRetentionResult {
  return retentionResult(
    values.flatMap((v) => v?.edges ?? []),
    values.flatMap((v) => v?.blockers ?? []),
    values.flatMap((v) => v?.records ?? []),
    values.flatMap((v) => v?.snapshots ?? []),
  );
}
export function applyUserRecordRule(
  kind: string,
  id: string,
  raw: unknown,
  rule: UserRecordRule,
): UserRetentionResult {
  const value = closedObject(raw, rule.fields, kind);
  for (const key of (rule.requiredFields ?? USER_RECORD_REQUIRED_FIELDS[kind] ?? '')
    .split(/\s+/)
    .filter(Boolean))
    if (!(key in value)) throw new Error(`MISSING_REQUIRED_FIELD:${kind}.${key}`);
  for (const key of (USER_RECORD_NONNULL_FIELDS[kind] ?? '').split(/\s+/).filter(Boolean))
    if (value[key] == null) throw new Error(`MISSING_REQUIRED_VALUE:${kind}.${key}`);
  for (const [key, allowed] of Object.entries(USER_RECORD_LITERAL_FIELDS[kind] ?? {}))
    if (value[key] !== undefined && !allowed.includes(value[key] as string | number))
      throw new Error(`UNSUPPORTED_DISCRIMINANT:${kind}.${key}`);
  if (rule.version && !rule.version.includes(value.version as string | number))
    throw new Error(`UNSUPPORTED_RECORD_VERSION:${kind}:${String(value.version)}`);
  return combineRetention(
    retentionResult(
      referencedArtifacts(value, rule.references ?? []),
      [],
      referencedRecords(value, rule.recordLinks ?? []),
    ),
    rule.inspect?.(value, id),
  );
}
