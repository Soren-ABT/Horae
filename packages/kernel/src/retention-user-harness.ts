import { z } from 'zod';
import { HarnessPolicyManifestSchema } from '../../contracts/src/runtime-learning.js';
import { USER_RECORD_FIELDS } from './retention-user-record-fields.js';
import {
  applyUserRecordRule,
  referencedArtifacts,
  retentionEdge,
  retentionResult,
  type UserRecordRule,
  type UserRetentionResult,
} from './retention-user-common.js';

function policyManifest(raw: unknown): UserRetentionResult {
  const value = HarnessPolicyManifestSchema.parse(raw);
  // These are read by HarnessPolicyAuthority.publish; other policy hashes identify configs only.
  return retentionResult(
    referencedArtifacts(value, [
      ['evaluationRefs.*', 'evaluation-report'],
      ['manager.instructionBundleHash', 'opaque'],
      ['memoryLearning.instructionBundleHash', 'opaque'],
      ['memoryLearning.programs.*.artifactHash', 'opaque'],
    ]),
  );
}
const rules: Record<string, UserRecordRule> = {
  'harness-policy': {
    fields: USER_RECORD_FIELDS['harness-policy']!,
    references: [
      ['hash', 'harness-policy'],
      ['validationHash', 'evaluation-report'],
    ],
    inspect(value) {
      return policyManifest(value.manifest);
    },
  },
  'harness-policy-default': {
    fields: USER_RECORD_FIELDS['harness-policy-default']!,
    references: [
      ['hash', 'harness-policy'],
      ['reportHash', 'evaluation-report'],
    ],
  },
  'task-policy-selection': {
    fields: 'hash',
    requiredFields: 'hash',
    inspect(value) {
      return retentionResult([retentionEdge(value.hash, 'harness-policy', 'hash')]);
    },
  },
};
export const USER_HARNESS_RECORD_KINDS = Object.freeze(Object.keys(rules));
export function userHarnessRecordRetention(
  kind: string,
  id: string,
  raw: unknown,
): UserRetentionResult | undefined {
  const rule = rules[kind];
  return rule ? applyUserRecordRule(kind, id, raw, rule) : undefined;
}
export function userHarnessArtifactRetention(
  format: string,
  raw: unknown,
): UserRetentionResult | undefined {
  if (format === 'harness-policy') return policyManifest(raw);
  if (
    format === 'runtime-policy' &&
    raw &&
    typeof raw === 'object' &&
    (raw as { version?: number }).version !== 1
  )
    return policyManifest(raw);
  return undefined;
}
export function userHarnessEventRetention(
  type: string,
  raw: unknown,
): UserRetentionResult | undefined {
  if (type === 'HarnessPolicyPublished') {
    const value = z
      .strictObject({ hash: z.string(), state: z.enum(['BASELINE', 'EXPERIMENTAL']) })
      .parse(raw);
    return retentionResult([retentionEdge(value.hash, 'harness-policy', 'hash')]);
  }
  if (type === 'RunPolicyFrozen') {
    const value = z.strictObject({ runId: z.string(), policyHash: z.string() }).parse(raw);
    return retentionResult([retentionEdge(value.policyHash, 'harness-policy', 'policyHash')]);
  }
  if (type === 'NextRunPolicySelected') {
    const value = z
      .strictObject({ policyHash: z.string(), allowExperimental: z.boolean() })
      .parse(raw);
    return retentionResult([retentionEdge(value.policyHash, 'harness-policy', 'policyHash')]);
  }
  if (type === 'DefaultPolicyValidated') {
    const value = z.strictObject({ policyHash: z.string(), reportHash: z.string() }).parse(raw);
    return retentionResult([
      retentionEdge(value.policyHash, 'harness-policy', 'policyHash'),
      retentionEdge(value.reportHash, 'evaluation-report', 'reportHash'),
    ]);
  }
  return undefined;
}
