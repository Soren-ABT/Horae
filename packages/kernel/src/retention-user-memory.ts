import { z } from 'zod';
import { MemoryConditionsSchema, MemoryDetailsSchema } from '../../contracts/src/context-memory.js';
import {
  MemoryKindSchema,
  ConditionDependencySchema,
} from '../../contracts/src/runtime-learning.js';
import {
  MemoryApplicationInputSchema,
  MemoryFeedbackInputSchema,
} from '../../contracts/src/memory-learning.js';
import { ComparisonActionSchema } from '../../contracts/src/delegation.js';
import { Outcome } from './retention-execution-evaluation-schemas.js';
import { outcomeReferences } from './retention-execution-evaluation-references.js';
import { USER_RECORD_FIELDS } from './retention-user-record-fields.js';
import { contextSourceRetention } from './retention-user-context.js';
import { userMemoryReceiptRetention } from './retention-user-memory-receipts.js';
import {
  applyUserRecordRule,
  closedObject,
  combineRetention,
  referencedArtifacts,
  retentionEdge,
  retentionResult,
  type UserRecordRule,
  type UserRetentionResult,
} from './retention-user-common.js';

const Hash = z.string().regex(/^[a-f0-9]{64}$/),
  Id = z.string().min(1),
  Count = z.number().int().nonnegative();
const Source = z.strictObject({ id: Id, artifactHash: Hash });
const Capabilities = z.array(
  z.strictObject({
    architecture: z.enum(['SINGLE', 'ULTRA']),
    capability: z.string(),
    baseline: z.number(),
    candidate: z.number(),
    difference: z.number(),
  }),
);
const Profile = z.strictObject({
  policyHash: Hash,
  reportHash: Hash,
  packHash: Hash,
  capabilities: Capabilities,
  cost: z.number().nonnegative(),
});
const Dependencies = z.strictObject({
  conditions: z.array(ConditionDependencySchema).optional(),
  coverage: z.enum(['SOURCE_FILES', 'OPAQUE']),
  files: z.array(
    z.strictObject({
      path: z.string(),
      artifactHash: Hash,
      evidence: z
        .discriminatedUnion('kind', [
          z.strictObject({ kind: z.literal('UNIQUE_CONTENT') }),
          z.strictObject({ kind: z.literal('PROJECT_READ'), resultHash: Hash }),
        ])
        .optional(),
    }),
  ),
  snapshotHash: Hash.nullable(),
  environmentHash: Hash.nullable(),
});
const commonMemory = {
  recordedAt: z.string().optional(),
  details: MemoryDetailsSchema.optional(),
  dependencies: Dependencies.optional(),
  retrievalState: z.enum(['DEFAULT', 'ARCHIVED']).optional(),
  sourceBindings: z.array(z.unknown()).optional(),
  conditions: MemoryConditionsSchema.optional(),
  recheckWhen: z.array(z.string()).optional(),
};
const TaskBody = z.strictObject({
  ...commonMemory,
  schemaVersion: z.literal(2).optional(),
  producer: z.strictObject({ operationId: Id, contextJobId: Id, consumer: Id }).optional(),
  kind: MemoryKindSchema.optional(),
  id: Id,
  taskId: Id,
  scopeId: Id.nullable(),
  key: Id,
  content: z.string(),
  sources: z.array(Source),
  operationId: Id,
  inputVersion: Count,
  contractVersion: Count,
  authorizationVersion: Count,
  state: z.enum(['ACTIVE', 'INVALIDATED']),
  previousVersion: Hash.nullable(),
});
const ExperienceBody = z.strictObject({
  ...commonMemory,
  target: z.enum(['PROJECT', 'PERSONAL']).optional(),
  id: Id,
  projectId: z.string(),
  key: Id,
  kind: MemoryKindSchema,
  content: z.string(),
  sourceTaskId: Id,
  sourceScopeId: Id.nullable(),
  sourceMemoryId: Id,
  sourceMemoryVersion: Hash,
  sourceOperationId: Id,
  sourceInputVersion: Count,
  sourceContractVersion: Count,
  sourceAuthorizationVersion: Count,
  sourceRefs: z.array(Source),
  snapshotHash: Hash,
  environmentHash: Hash.nullable(),
  expectedVersion: Hash.nullable(),
  proposedBy: Id,
  acceptedBy: Id.nullable(),
  proposalId: Id,
  proposalHash: Hash.optional(),
  sequence: Count,
  status: z.enum(['PROPOSED', 'ACTIVE', 'REJECTED', 'CONFLICTED', 'RETIRED']),
  reason: z.string().nullable(),
  previousVersion: Hash.nullable(),
});
function materialRetention(value: {
  sourceBindings?: unknown[] | undefined;
  details?: unknown;
  dependencies?: unknown;
}): UserRetentionResult {
  return combineRetention(
    retentionResult(
      referencedArtifacts(value, [
        ['details.bindings.*.sourceHashes.*', 'opaque'],
        ['details.relations.*.version', 'memory-source'],
        ['details.preference.statedBySourceHash', 'opaque'],
        ['details.procedureHash', 'procedure-definition'],
        ['dependencies.snapshotHash', 'project-manifest'],
        ['dependencies.files.*.artifactHash', 'opaque'],
        ['dependencies.files.*.evidence.resultHash', 'project-tool-result'],
        ['dependencies.conditions.*.source.version', 'opaque'],
        ['dependencies.conditions.*.programHash', 'opaque'],
        ['dependencies.conditions.*.witnessHashes.*', 'opaque'],
      ]),
    ),
    ...(value.sourceBindings ?? []).map((source, index) =>
      contextSourceRetention(source, `sourceBindings[${index}]`),
    ),
  );
}
function taskBodyRetention(raw: unknown): UserRetentionResult {
  const value = TaskBody.parse(raw);
  return combineRetention(
    materialRetention(value),
    retentionResult(
      referencedArtifacts(value, [
        ['sources.*.artifactHash', 'opaque'],
        ['previousVersion', 'task-memory-version'],
      ]),
    ),
  );
}
function experienceBodyRetention(raw: unknown): UserRetentionResult {
  const value = ExperienceBody.parse(raw);
  return combineRetention(
    materialRetention(value),
    retentionResult([
      ...referencedArtifacts(value, [
        ['sourceRefs.*.artifactHash', 'opaque'],
        ['sourceMemoryVersion', 'task-memory-version'],
        ['expectedVersion', 'experience-memory'],
        ['proposalHash', 'experience-memory'],
        ['previousVersion', 'experience-memory'],
      ]),
      retentionEdge(
        value.snapshotHash,
        value.snapshotHash === value.sourceMemoryVersion
          ? 'task-memory-version'
          : 'project-manifest',
        'snapshotHash',
      ),
    ]),
  );
}
function rule(
  kind: string,
  references: UserRecordRule['references'] = [],
  inspect?: UserRecordRule['inspect'],
): UserRecordRule {
  return { fields: USER_RECORD_FIELDS[kind]!, references, ...(inspect ? { inspect } : {}) };
}
const rules: Record<string, UserRecordRule> = {
  'task-memory': rule('task-memory', [['version', 'task-memory-version']], (v) => {
    const { version, ...body } = v;
    Hash.parse(version);
    return taskBodyRetention(body);
  }),
  'task-memory-version': rule('task-memory-version', [['version', 'task-memory-version']], (v) => {
    const { version, ...body } = v;
    Hash.parse(version);
    return taskBodyRetention(body);
  }),
  'task-memory-receipt': rule('task-memory-receipt', [], (v) =>
    userMemoryReceiptRetention(v.receipts, 'task'),
  ),
  'project-memory-receipt': rule('project-memory-receipt', [], (v) =>
    userMemoryReceiptRetention(v.receipts, 'experience'),
  ),
  'memory-retrieval-state': rule('memory-retrieval-state', [['version', 'memory-source']]),
  'memory-exposure': rule('memory-exposure', [['version', 'memory-source']]),
  'memory-application': rule(
    'memory-application',
    [
      ['version', 'memory-source'],
      ['outcomes.*.artifactHash', 'opaque'],
      ['feedback.*.sourceHashes.*', 'opaque'],
    ],
    (v) => {
      const input = Object.fromEntries(
        Object.keys(MemoryApplicationInputSchema.shape)
          .filter((k) => k in v)
          .map((k) => [k, v[k]]),
      );
      MemoryApplicationInputSchema.parse(input);
      z.array(MemoryFeedbackInputSchema.extend({ operationId: Id })).parse(v.feedback);
      z.array(
        z.strictObject({
          id: Id,
          kind: z.enum(['TOOL', 'CANDIDATE', 'VALIDATION']),
          artifactHash: Hash,
          status: z.string(),
        }),
      ).parse(v.outcomes);
      return retentionResult();
    },
  ),
  'memory-transfer-feedback': rule(
    'memory-transfer-feedback',
    [
      ['version', 'memory-source'],
      ['feedback.*.sourceHashes.*', 'opaque'],
    ],
    (v) => {
      z.array(MemoryFeedbackInputSchema.extend({ operationId: Id })).parse(v.feedback);
      return retentionResult();
    },
  ),
  'memory-transfer-snapshot': rule('memory-transfer-snapshot'),
  'memory-discovery': rule('memory-discovery', [
    ['cards.*.version', 'task-memory-version'],
    ['policyHash', 'harness-policy'],
  ]),
  'memory-hybrid-lookup': rule('memory-hybrid-lookup'),
  'memory-hybrid-result': rule('memory-hybrid-result'),
  'memory-maintenance-pending': rule('memory-maintenance-pending'),
  'memory-maintenance-patch': rule(
    'memory-maintenance-patch',
    [['proposalHash', 'context-manager-proposal']],
    (v) => userMemoryReceiptRetention(v.receipts, 'task'),
  ),
  'memory-policy-archive': rule('memory-policy-archive', [
    ['frontier.*', 'harness-policy'],
    ['specialists.*.policies.*', 'harness-policy'],
  ]),
  'memory-policy-fusion': rule('memory-policy-fusion', [
    ['baseHash', 'harness-policy'],
    ['candidateHashes.*', 'harness-policy'],
  ]),
  'memory-policy-candidate': rule(
    'memory-policy-candidate',
    [
      ['hash', 'harness-policy'],
      ['baseHash', 'harness-policy'],
      ['patch.instructionBundleHash', 'opaque'],
      ['patch.programs.*.artifactHash', 'opaque'],
    ],
    (v) => {
      const fields: Record<string, string> = {
        EXTRACTION: 'instructionBundleHash programs',
        INDEXING: 'programs',
        QUERY: 'query discovery discoveryCards programs',
        SELECTION: 'selector taskEntries projectEntries maxBytes programs',
        PRESENTATION: 'capacityFraction programs',
        CONSOLIDATION: 'consolidation programs',
      };
      if (!fields[String(v.stage)]) throw new Error('UNKNOWN_MEMORY_POLICY_STAGE');
      closedObject(v.patch, fields[String(v.stage)]!, 'memory-policy-patch');
      return retentionResult();
    },
  ),
  'memory-comparison-prediction': rule(
    'memory-comparison-prediction',
    [['artifactHash', 'comparison-prediction']],
    (v) => {
      const action = ComparisonActionSchema.parse(v.action);
      if (action.kind !== 'PREDICT') throw new Error('EXPECTED_PREDICT');
      return retentionResult();
    },
  ),
  'memory-comparison-result': rule(
    'memory-comparison-result',
    [['artifactHash', 'comparison-result']],
    (v) => {
      const action = ComparisonActionSchema.parse(v.action);
      if (action.kind !== 'RESULT') throw new Error('EXPECTED_RESULT');
      return retentionResult();
    },
  ),
};
const experienceKinds = [
  'project-memory',
  'project-memory-version',
  'project-memory-proposal',
  'personal-memory',
  'personal-memory-version',
  'personal-memory-proposal',
];
export const USER_MEMORY_RECORD_KINDS = Object.freeze([
  ...Object.keys(rules),
  ...experienceKinds,
  'memory-policy-profile-DEVELOPMENT',
  'memory-policy-profile-CONFIRMATION',
]);
export function userMemoryRecordRetention(
  kind: string,
  id: string,
  raw: unknown,
): UserRetentionResult | undefined {
  if (
    kind === 'memory-policy-profile-DEVELOPMENT' ||
    kind === 'memory-policy-profile-CONFIRMATION'
  ) {
    const value = Profile.parse(raw);
    return retentionResult([
      retentionEdge(value.policyHash, 'harness-policy', 'policyHash'),
      retentionEdge(value.packHash, 'evaluation-pack', 'packHash'),
      retentionEdge(
        value.reportHash,
        kind.endsWith('DEVELOPMENT') ? 'memory-policy-development-report' : 'evaluation-report',
        'reportHash',
      ),
    ]);
  }
  if (experienceKinds.includes(kind)) {
    const value = ExperienceBody.extend({ version: Hash, proposalHash: Hash }).parse(raw);
    const { version, ...body } = value;
    return combineRetention(
      experienceBodyRetention(body),
      retentionResult([retentionEdge(version, 'experience-memory', 'version')]),
    );
  }
  return rules[kind] ? applyUserRecordRule(kind, id, raw, rules[kind]!) : undefined;
}
export function userMemoryArtifactRetention(
  format: string,
  raw: unknown,
): UserRetentionResult | undefined {
  if (format === 'task-memory-version') return taskBodyRetention(raw);
  if (format === 'experience-memory') return experienceBodyRetention(raw);
  if (format === 'memory-source')
    return TaskBody.safeParse(raw).success ? taskBodyRetention(raw) : experienceBodyRetention(raw);
  if (format === 'memory-policy-development-report') {
    const value = z
      .strictObject({
        experimentId: Id,
        policyHash: Hash,
        packHash: Hash,
        phase: z.literal('DEVELOPMENT'),
        purpose: z.enum(['MECHANISM', 'MODEL_QUALITY']),
        capabilities: Capabilities,
        outcomes: z.array(Outcome.extend({ experimentId: Id })),
      })
      .parse(raw);
    return combineRetention(
      retentionResult(
        referencedArtifacts(value, [
          ['policyHash', 'harness-policy'],
          ['packHash', 'evaluation-pack'],
        ]),
      ),
      ...value.outcomes.map(({ experimentId, ...outcome }) => outcomeReferences(outcome)),
    );
  }
  if (format === 'comparison-prediction') {
    const value = z
      .strictObject({
        taskId: Id,
        scopeId: Id.nullable(),
        operationId: Id,
        action: ComparisonActionSchema,
      })
      .parse(raw);
    if (value.action.kind !== 'PREDICT') throw new Error('EXPECTED_PREDICT');
    return retentionResult();
  }
  if (format === 'comparison-result') {
    const value = closedObject(
      raw,
      USER_RECORD_FIELDS['memory-comparison-result']!.replace(/\bartifactHash\b/, ''),
      format,
    );
    ComparisonActionSchema.parse(value.action);
    return retentionResult();
  }
  return undefined;
}
