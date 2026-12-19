import { Sha256HexSchema as Hash } from './protocol-primitives.js';
import { EvaluationManualSchema, type AgentMdComparisonSummary } from './evaluation-agent-md.js';
import { DomainModeSchema } from './modes.js';
import { z } from 'zod';
import type { MemoryConditions, MemoryDetails, MemoryDependencies } from './context-memory.js';
import type { ContextSourceRef } from './context-runtime.js';
import type { MemoryFeedbackView } from './memory-learning.js';

const Id = z.string().min(1).max(160);
export const MemoryKindSchema = z.enum(['EPISODE', 'FACT', 'HYPOTHESIS', 'PROCEDURE']);
export const ExperienceActionSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('PROPOSE'),
    target: z.enum(['PROJECT', 'PERSONAL']).optional(),
    memoryId: Id,
    memoryVersion: Hash,
    key: z.string().trim().min(1).max(100),
    expectedVersion: Hash.nullable(),
  }),
  z.strictObject({
    action: z.literal('ACCEPT'),
    proposalId: Id,
    proposalHash: Hash,
    target: z.enum(['PROJECT', 'PERSONAL']).optional(),
  }),
  z.strictObject({
    action: z.literal('REJECT'),
    target: z.enum(['PROJECT', 'PERSONAL']).optional(),
    proposalId: Id,
    proposalHash: Hash,
    reason: z.string().trim().min(1).max(2048),
  }),
  z.strictObject({
    action: z.literal('RETIRE'),
    target: z.enum(['PROJECT', 'PERSONAL']).optional(),
    entryId: Id,
    expectedVersion: Hash,
    reason: z.string().trim().min(1).max(2048),
  }),
]);
export type ExperienceAction = z.infer<typeof ExperienceActionSchema>;
export interface ProjectExperience {
  target?: 'PROJECT' | 'PERSONAL';
  details?: MemoryDetails;
  dependencies?: MemoryDependencies;
  sourceBindings?: ContextSourceRef[];
  recordedAt?: string;
  retrievalState?: 'DEFAULT' | 'ARCHIVED';
  conditions?: MemoryConditions;
  recheckWhen?: string[];
  id: string;
  version: string;
  projectId: string;
  key: string;
  kind: z.infer<typeof MemoryKindSchema>;
  content: string;
  sourceTaskId: string;
  sourceScopeId: string | null;
  sourceMemoryId: string;
  sourceMemoryVersion: string;
  sourceOperationId: string;
  sourceInputVersion: number;
  sourceContractVersion: number;
  sourceAuthorizationVersion: number;
  sourceRefs: Array<{ id: string; artifactHash: string }>;
  snapshotHash: string;
  environmentHash: string | null;
  expectedVersion: string | null;
  proposedBy: string;
  acceptedBy: string | null;
  proposalId: string;
  proposalHash: string;
  sequence: number;
  status: 'PROPOSED' | 'ACTIVE' | 'REJECTED' | 'CONFLICTED' | 'RETIRED';
  reason: string | null;
  previousVersion: string | null;
}
export const ExperienceControlSchema = z.strictObject({
  taskId: Id,
  expectedRevision: z.number().int().positive(),
  action: ExperienceActionSchema,
});
export const HarnessPolicyV2Schema = z.strictObject({
  evaluationRecipe: z
    .enum([
      'CURRENT',
      'STRONG_SINGLE',
      'INDEPENDENT_CANDIDATES',
      'FIXED_ULTRA',
      'CONDITIONAL_RULES',
    ])
    .optional(),
  version: z.literal(2),
  name: z.string().trim().min(1).max(100),
  architectures: z
    .array(z.enum(['SINGLE', 'ULTRA']))
    .min(1)
    .max(2),
  context: z.strictObject({
    selector: z.enum(['RECENT', 'RELEVANT']),
    compaction: z.literal('PAIRED_EXCHANGES'),
    capacityFraction: z.number().min(0.5).max(1),
  }),
  memory: z.strictObject({
    selector: z.enum(['RECENCY', 'SOURCE_MATCH']),
    taskEntries: z.number().int().min(0).max(16),
    projectEntries: z.number().int().min(0).max(8),
    maxBytes: z.number().int().min(1024).max(12288),
  }),
  scheduler: z.enum(['CRITICAL_PATH', 'FIFO', 'CONDITIONAL']),
  tools: z.literal('CURRENT_GRANTS'),
  acceptance: z.literal('CURRENT_CONTRACT_AND_USER_REVIEW'),
  environment: z.literal('FROZEN_TASK_GRANT'),
  implementation: z.literal('runtime-policy-v2'),
  evaluationRefs: z.array(Hash).max(16),
});
export const ContextManagerPolicySchema = z.strictObject({
  enabled: z.boolean(),
  role: z.literal('CONTEXT'),
  instructionBundleHash: Hash,
  maxModelCalls: z.number().int().min(1).max(3),
  maxReadCalls: z.number().int().min(1).max(8),
  maxReadBytes: z.number().int().min(4096).max(65536),
  maxCandidateCount: z.number().int().min(16).max(128),
  maxCandidateBytes: z.number().int().min(4096).max(24576),
});
export const HarnessPolicyV3Schema = HarnessPolicyV2Schema.extend({
  version: z.literal(3),
  implementation: z.literal('runtime-policy-v3'),
  manager: ContextManagerPolicySchema,
});
export const MemoryLearningPolicySchema = z.strictObject({
  representation: z.literal('SOURCE_BOUND_V2'),
  query: z.enum(['LEXICAL', 'HYBRID']),
  discovery: z.enum(['OFF', 'GAP', 'NEW_PROBLEM']),
  discoveryCards: z.number().int().min(0).max(2),
  feedback: z.literal('DECLARED_APPLICATION_AND_RECEIPT'),
  consolidation: z.enum(['OFF', 'EVENT_BOUND']),
  procedures: z.enum(['DISABLED', 'VERSIONED']),
  instructionBundleHash: Hash,
  programs: z
    .array(
      z.strictObject({
        stage: z.enum([
          'EXTRACTION',
          'INDEXING',
          'QUERY',
          'SELECTION',
          'PRESENTATION',
          'CONSOLIDATION',
        ]),
        artifactHash: Hash,
      }),
    )
    .max(6),
});
export const HarnessPolicyV4Schema = HarnessPolicyV3Schema.extend({
  version: z.literal(4),
  implementation: z.literal('runtime-policy-v4'),
  memoryLearning: MemoryLearningPolicySchema,
});
export const HarnessPolicyV5Schema = HarnessPolicyV4Schema.extend({
  version: z.literal(5),
  implementation: z.literal('runtime-policy-v5'),
  delegation: z.strictObject({
    workPlans: z.boolean().default(true),
    selection: z.enum(['STABLE', 'VERIFIED_METRIC']).default('VERIFIED_METRIC'),
    sharing: z.enum(['DIRECTED', 'PURPOSE_BOUND']).default('PURPOSE_BOUND'),
    decisions: z
      .enum(['CURRENT', 'OBLIGATION_RULES', 'DISCRIMINATION_RULES'])
      .default('OBLIGATION_RULES'),
    closingWorkerCalls: z.number().int().min(0).max(4).default(1),
  }),
});
export const HarnessPolicyV6Schema = HarnessPolicyV5Schema.extend({
  version: z.literal(6),
  implementation: z.literal('runtime-policy-v6'),
  toolSurface: z.strictObject({
    mode: z.enum(['DIRECT', 'DISCOVER', 'PROGRAM']),
    coreTools: z.array(z.string().min(1).max(80)).max(24),
  }),
  contextReuse: z.strictObject({
    sharedKnowledge: z.boolean(),
    selection: z.enum(['INCREMENTAL', 'REBUILD', 'RESELECT', 'REOPEN']),
    history: z.enum(['PAIRED', 'KEEP', 'REBASE']),
    procedureCatalog: z.boolean(),
  }),
});
export function toolSurfacePolicy(manifest: HarnessPolicyManifest) {
  return 'toolSurface' in manifest ? manifest : null;
}
export function managedPolicy(manifest: HarnessPolicyManifest) {
  return 'manager' in manifest ? manifest : null;
}
export function learningPolicy(manifest: HarnessPolicyManifest) {
  return 'memoryLearning' in manifest ? manifest : null;
}
export function delegationPolicy(manifest: HarnessPolicyManifest) {
  return 'delegation' in manifest ? manifest.delegation : null;
}
export const HarnessPolicyManifestSchema = z.discriminatedUnion('version', [
  HarnessPolicyV2Schema,
  HarnessPolicyV3Schema,
  HarnessPolicyV4Schema,
  HarnessPolicyV5Schema,
  HarnessPolicyV6Schema,
]);
export type HarnessPolicyManifest = z.infer<typeof HarnessPolicyManifestSchema>;
export const BASELINE_POLICY: HarnessPolicyManifest = {
  version: 2,
  name: 'Horae baseline v2',
  architectures: ['SINGLE', 'ULTRA'],
  context: { selector: 'RECENT', compaction: 'PAIRED_EXCHANGES', capacityFraction: 1 },
  memory: { selector: 'RECENCY', taskEntries: 16, projectEntries: 8, maxBytes: 12288 },
  scheduler: 'CRITICAL_PATH',
  tools: 'CURRENT_GRANTS',
  acceptance: 'CURRENT_CONTRACT_AND_USER_REVIEW',
  environment: 'FROZEN_TASK_GRANT',
  implementation: 'runtime-policy-v2',
  evaluationRefs: [],
};
export const PublishHarnessPolicySchema = z.strictObject({ manifest: HarnessPolicyManifestSchema });
export const SelectHarnessPolicySchema = z.strictObject({
  taskId: Id,
  expectedRevision: z.number().int().positive(),
  policyHash: Hash,
  allowExperimental: z.boolean(),
});
export interface HarnessPolicyVersion {
  hash: string;
  manifest: HarnessPolicyManifest;
  state: 'BASELINE' | 'EXPERIMENTAL' | 'VALIDATED';
  createdSequence: number;
  validationHash: string | null;
}
export interface RunPolicyBinding {
  taskId: string;
  runId: string;
  policyHash: string;
  sequence: number;
}

export const ConditionDependencySchema = z
  .strictObject({
    id: Id,
    source: z.strictObject({ objectId: Id, version: Hash }),
    recordIds: z.array(Id).min(1).max(10000),
    quantity: z.string().min(1).max(100),
    unit: z.string().min(1).max(64),
    metric: z.enum(['COUNT', 'SUM', 'MEAN', 'P95_NEAREST_RANK']),
    representation: z.enum(['RAW', 'AGGREGATE']),
    programHash: Hash,
    environmentHash: Hash,
    observationId: Id,
    witnessHashes: z.array(Hash).min(1).max(8),
  })
  .refine((v) => new Set(v.recordIds).size === v.recordIds.length, 'Duplicate record IDs');
export type ConditionDependency = z.infer<typeof ConditionDependencySchema>;
export const ChangeImpactInputSchema = z.strictObject({
  previous: ConditionDependencySchema,
  target: ConditionDependencySchema,
  sourceReadable: z.boolean(),
  rawSourceAvailable: z.boolean(),
});
export interface ChangeImpact {
  disposition: 'PRESERVED' | 'RECOMPUTE' | 'MISSING_OBSERVATION' | 'UNRESOLVED';
  action: 'REUSE' | 'READ_EXISTING' | 'REINTERPRET' | 'NEW_EXECUTION';
  reason: string;
  observationId: string;
  createsObservation: boolean;
}

export const EvaluationCaseSchema = z.strictObject({
  agentMdMode: DomainModeSchema.optional(),
  armArchitectures: z.record(Hash, z.enum(['SINGLE', 'ULTRA'])).optional(),
  armResources: z.record(Hash, Hash).optional(),
  treatmentHash: Hash.optional(),
  comparisonPredictionHash: Hash.optional(),
  id: Id,
  family: Id,
  independentGroupId: Id.optional(),
  variantOf: Id.optional(),
  variantKind: z.enum(['PARAMETER', 'EXPRESSION', 'NEAR_NEGATIVE']).optional(),
  split: z.enum(['DEVELOPMENT', 'CONFIRMATION']),
  architecture: z.enum(['SINGLE', 'ULTRA']),
  promptHash: Hash,
  expectedHash: Hash,
  critical: z.boolean(),
  capability: z
    .enum([
      'EXACT_BINDING',
      'TIME',
      'CONSTRAINTS',
      'RELATION_RECOVERY',
      'COUNTEREXAMPLE',
      'INSUFFICIENT_EVIDENCE',
      'TRANSFER',
      'TEAM_INTEGRATION',
      'ROOT_GOAL_SET',
      'COMPOSITION_SEMANTICS',
      'COMMON_SOURCE',
      'TIGHT_COUPLING',
      'ARCHITECTURE_SWITCH',
      'EXPERIENCE_TRANSFER',
      'INCUMBENT_RETENTION',
      'TOOL_SURFACE',
      'FOOTNOTE_RECOVERY',
      'SKILL_UNSEEN',
      'SKILL_NEGATIVE',
      'SKILL_RETENTION',
      'DEPENDENCY_PATHS',
      'CACHE_HISTORY',
    ])
    .optional(),
  graderSpecHash: Hash.optional(),
  initialStateHash: Hash.optional(),
  checkpointHash: Hash.optional(),
  resourcesHash: Hash.optional(),
});
const EvaluationPackShape = z.strictObject({
  version: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  baselineRecipes: z
    .array(
      z.strictObject({
        arm: z.enum([
          'CURRENT',
          'STRONG_SINGLE',
          'INDEPENDENT_CANDIDATES',
          'FIXED_ULTRA',
          'CONDITIONAL_RULES',
        ]),
        policyHash: Hash,
        architecture: z.enum(['SINGLE', 'ULTRA']),
        resourcesHash: Hash,
      }),
    )
    .length(5)
    .optional(),
  confirmationDesign: z
    .strictObject({
      phase: z.enum(['PILOT', 'CONFIRMATION']),
      primaryMetric: z.literal('ACTUAL_DELIVERY_PASS_RATE'),
      population: z.string().trim().min(1).max(2048),
      independentUnit: z.string().trim().min(1).max(2048),
      repetitions: z.number().int().min(1).max(100),
      minimumImprovement: z.number().min(0).max(1),
      method: z.literal('PAIRED_INDEPENDENT_GROUP_HOEFFDING_95_V3'),
      buildHash: Hash,
      requiredChecks: z.array(Id).min(1).max(64),
      expectedDefaultsByArchitecture: z.strictObject({
        SINGLE: Hash.optional(),
        ULTRA: Hash.optional(),
      }),
    })
    .optional(),
  harnessComparison: z
    .strictObject({
      version: z.literal(1),
      phase: z.enum(['PILOT', 'CONFIRMATION']),
      axis: z.enum([
        'AGENT_MD',
        'ACTION_SELECTION',
        'TOOL_SURFACE',
        'CONTEXT_SELECTION',
        'KNOWLEDGE_SHARING',
        'PROCEDURE_TRANSFER',
        'FILE_DEPENDENCIES',
        'HISTORY',
        'EFFORT',
      ]),
      hypothesisHash: Hash,
      armBindings: z
        .array(
          z.strictObject({
            arm: Id,
            policyHash: Hash,
            architecture: z.enum(['SINGLE', 'ULTRA']),
            resourcesHash: Hash,
            agentMd: EvaluationManualSchema.optional(),
          }),
        )
        .min(2)
        .max(16),
      pilotReceiptHashes: z.array(Hash).max(1000),
    })
    .optional(),
  delegation: z
    .strictObject({
      version: z.literal(1),
      phase: z.enum(['PILOT', 'CONFIRMATION']),
      comparisonArms: z
        .array(
          z.enum([
            'CURRENT',
            'STRONG_SINGLE',
            'INDEPENDENT_CANDIDATES',
            'FIXED_ULTRA',
            'CONDITIONAL_RULES',
          ]),
        )
        .length(5),
      armBindings: z
        .array(
          z.strictObject({
            arm: z.enum([
              'CURRENT',
              'STRONG_SINGLE',
              'INDEPENDENT_CANDIDATES',
              'FIXED_ULTRA',
              'CONDITIONAL_RULES',
            ]),
            policyHash: Hash,
            architecture: z.enum(['SINGLE', 'ULTRA']),
            resourcesHash: Hash,
          }),
        )
        .length(5),
      perTaskCallBudget: z.number().int().positive(),
      perTaskElapsedMs: z.number().int().positive(),
      qualityRegressionTolerance: z.literal(0),
      pilotReceiptHashes: z.array(Hash).max(1000),
      previousCampaignRefs: z.array(Hash).max(32),
    })
    .optional(),
  id: Id,
  grader: z.literal('CANONICAL_JSON_EXACT_V1'),
  resourcesHash: Hash,
  purpose: z.enum(['MECHANISM', 'MODEL_QUALITY']),
  cases: z.array(EvaluationCaseSchema).min(2).max(10000),
  limits: z.strictObject({
    calls: z.number().int().min(0),
    elapsedMs: z.number().int().positive(),
  }),
  statistics: z
    .strictObject({
      method: z.literal('PAIRED_FAMILY_BOOTSTRAP_95_V2'),
      seed: z.number().int().positive(),
      samples: z.number().int().min(2000).max(20000),
      repetitions: z.number().int().min(1).max(100),
    })
    .optional(),
});
export const EvaluationPackSchema = EvaluationPackShape.superRefine((v, c) => {
  if (
    v.baselineRecipes &&
    (v.version !== 3 ||
      new Set(v.baselineRecipes.map((a) => a.arm)).size !== 5 ||
      new Set(v.baselineRecipes.map((a) => a.policyHash)).size !== 5)
  )
    c.addIssue({ code: 'custom', message: 'Freeze exactly five distinct v3 baseline recipes' });
  if (v.harnessComparison) {
    checkManualArms(v, c);
    if (v.cases.some((c) => !c.initialStateHash))
      c.addIssue({
        code: 'custom',
        message: 'Freeze the source-bound initial state of each harness comparison case',
      });
    if (
      v.version < 2 ||
      new Set(v.harnessComparison.armBindings.map((a) => `${a.policyHash}:${a.architecture}`))
        .size !== v.harnessComparison.armBindings.length
    )
      c.addIssue({ code: 'custom', message: 'Freeze distinct v2 harness comparison recipes' });
    if (
      v.harnessComparison.phase === 'CONFIRMATION' &&
      !v.harnessComparison.pilotReceiptHashes.length
    )
      c.addIssue({
        code: 'custom',
        message: 'Confirmation requires settled independent pilot evidence',
      });
  }
  if (v.delegation) {
    if (new Set(v.delegation.comparisonArms).size !== 5)
      c.addIssue({ code: 'custom', message: 'Freeze all five distinct delegation baselines' });
    if (
      new Set(v.delegation.armBindings.map((a) => a.arm)).size !== 5 ||
      new Set(v.delegation.armBindings.map((a) => a.policyHash)).size !== 5
    )
      c.addIssue({
        code: 'custom',
        message: 'Bind five distinct frozen policy recipes to the five arms',
      });
    if (
      v.delegation.armBindings.some(
        (a) =>
          (a.arm === 'STRONG_SINGLE' && a.architecture !== 'SINGLE') ||
          (a.arm === 'FIXED_ULTRA' && a.architecture !== 'ULTRA'),
      )
    )
      c.addIssue({
        code: 'custom',
        message: 'Strong SINGLE and fixed ULTRA must use their respective architectures',
      });
    const capabilities = [
      'ROOT_GOAL_SET',
      'COMPOSITION_SEMANTICS',
      'COMMON_SOURCE',
      'TIGHT_COUPLING',
      'ARCHITECTURE_SWITCH',
      'EXPERIENCE_TRANSFER',
      'INCUMBENT_RETENTION',
    ];
    if (
      capabilities.some(
        (capability) => !v.cases.some((x) => x.capability === capability && x.critical),
      )
    )
      c.addIssue({
        code: 'custom',
        message: 'Include all seven critical delegation failure families',
      });
    if (
      v.delegation.phase === 'CONFIRMATION' &&
      (v.delegation.pilotReceiptHashes.length < 2 || v.version < 2)
    )
      c.addIssue({
        code: 'custom',
        message: 'Freeze confirmation statistics and sample counts after real pilot trials',
      });
  }
  if (v.version === 2 && !v.statistics)
    c.addIssue({
      code: 'custom',
      message: 'Freeze the statistical method and repetitions for v2 packs',
    });
  if (v.version === 3) {
    if (
      !v.confirmationDesign ||
      v.cases.some((x) => !x.independentGroupId || !x.initialStateHash || !x.graderSpecHash)
    )
      c.addIssue({
        code: 'custom',
        message:
          'v3 requires a confirmation design, independent groups, initial states and semantic graders',
      });
    const devGroups = new Set(
      v.cases.filter((x) => x.split === 'DEVELOPMENT').map((x) => x.independentGroupId),
    );
    if (v.cases.some((x) => x.split === 'CONFIRMATION' && devGroups.has(x.independentGroupId)))
      c.addIssue({
        code: 'custom',
        message: 'Independent source groups must not cross development and confirmation',
      });
    const architectures = v.delegation
      ? v.delegation.armBindings.map((x) => x.architecture)
      : v.cases.map((x) => x.architecture);
    if (architectures.some((a) => !v.confirmationDesign?.expectedDefaultsByArchitecture[a]))
      c.addIssue({
        code: 'custom',
        message: 'Freeze the expected default for every evaluated architecture',
      });
    if (v.statistics && v.statistics.repetitions !== v.confirmationDesign?.repetitions)
      c.addIssue({
        code: 'custom',
        message: 'Descriptive and primary repetition counts must agree',
      });
  } else if (v.confirmationDesign)
    c.addIssue({ code: 'custom', message: 'Confirmation designs require v3' });
  if (new Set(v.cases.map((x) => x.id)).size !== v.cases.length)
    c.addIssue({ code: 'custom', message: 'Duplicate case' });
  const dev = new Set(v.cases.filter((x) => x.split === 'DEVELOPMENT').map((x) => x.family));
  if (v.version < 3 && v.cases.some((x) => x.split === 'CONFIRMATION' && dev.has(x.family)))
    c.addIssue({ code: 'custom', message: 'Task families must be split before search' });
});
export type EvaluationPack = z.infer<typeof EvaluationPackSchema>;
export const EvaluationCostSchema = z.strictObject({
  modelCalls: z.number().int().nonnegative(),
  verificationCalls: z.number().int().nonnegative(),
  elapsedMs: z.number().nonnegative(),
  repeatedWork: z.number().int().nonnegative(),
  costMicroUsd: z.number().int().nonnegative(),
});
export type EvaluationCost = z.infer<typeof EvaluationCostSchema>;
export interface EvaluationOutcome {
  slotId?: string;
  gradeHash?: string;
  gradingStatus?: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'HARNESS_ERROR';
  accountingStatus?: 'COMPLETE' | 'PENDING';
  terminalReason?: string;
  trialId?: string;
  attemptId: string;
  caseId: string;
  policyHash: string;
  status: 'PASS' | 'FAIL' | 'INTERRUPTED' | 'HARNESS_ERROR' | 'PENDING';
  outputHash: string | null;
  receiptHash: string;
  cost: EvaluationCost;
}
export interface EvaluationReport {
  agentMdComparison?: AgentMdComparisonSummary;
  prefixPreparationCost?: EvaluationCost;
  version?: 3;
  confirmationDesign?: NonNullable<EvaluationPack['confirmationDesign']>;
  reasonCodes?: string[];
  protocolVerified?: boolean;
  coverage?: {
    planned: number;
    started: number;
    terminal: number;
    graded: number;
    pending: number;
    infrastructureFailed: number;
    passed: number;
    successLower: number;
    successUpper: number;
  };
  harnessComparison?: EvaluationPack['harnessComparison'];
  delegationComparisons?: Array<{
    arm: string;
    policyHash: string;
    architecture: 'SINGLE' | 'ULTRA';
    selectedArchitecture: 'SINGLE' | 'ULTRA';
    mean: number;
    lower95: number;
    upper95: number;
    criticalRegressions: string[];
  }>;
  runBound?: boolean;
  byArchitecture?: Array<{
    architecture: 'SINGLE' | 'ULTRA';
    familyCount: number;
    mean: number;
    lower95: number;
    upper95: number;
    eligible: boolean;
  }>;
  capabilities?: Array<{
    architecture: 'SINGLE' | 'ULTRA';
    capability: string;
    baseline: number;
    candidate: number;
    difference: number;
  }>;
  purpose: 'MECHANISM' | 'MODEL_QUALITY';
  architectures: Array<'SINGLE' | 'ULTRA'>;
  experimentId: string;
  packHash: string;
  baselineHash: string;
  candidateHash: string;
  grader: 'CANONICAL_JSON_EXACT_V1';
  split: 'CONFIRMATION';
  outcomes: EvaluationOutcome[];
  searchCost: EvaluationCost;
  familyCount: number;
  meanQualityDifference: number;
  lower95: number;
  upper95: number;
  interval:
    | 'PAIRED_FAMILY_HOEFFDING_95'
    | 'PAIRED_FAMILY_BOOTSTRAP_95_V2'
    | 'PAIRED_INDEPENDENT_GROUP_HOEFFDING_95_V3';
  criticalRegressions: string[];
  protocolPassed: boolean;
  eligibleForDefault: boolean;
  reason: string;
}
export interface RuntimeLearningView {
  sourceDetail?: {
    source: import('./context-runtime.js').ContextSourceRef;
    content: string;
    offsetBytes: number;
    totalBytes: number;
    nextOffsetBytes: number | null;
  };
  sharedMemories?: ProjectExperience[];
  procedureDetail?: unknown;
  procedureCase?: { caseHash: string; expected: 'PASS' | 'REJECT'; family: string };
  memories?: import('./context-runtime.js').TaskMemoryEntry[];
  maintenance?: Array<{
    id: string;
    state: string;
    reason: string | null;
    calls: number;
    allocation: number;
    eventCutoff: number;
  }>;
  procedures?: Array<{
    version: string;
    title: string;
    conditions: import('./context-memory.js').MemoryConditions;
    state: 'CANDIDATE' | 'PUBLISHED';
    validationLevel?: 'INDEPENDENT_CASES_V1' | 'LEGACY';
  }>;
  costs?: { unit: string; solving: number; memoryMaintenance: number; offlineSearch: number };
  memoryFeedback?: MemoryFeedbackView;
  taskId: string;
  revision: number;
  currentPolicyHash: string | null;
  nextPolicyHash: string | null;
  policies: HarnessPolicyVersion[];
  project: {
    personal?: { entries: ProjectExperience[]; proposals: ProjectExperience[] };
    projectId: string | null;
    entries: ProjectExperience[];
    proposals: ProjectExperience[];
    omitted: Array<{ id: string; reason: string }>;
  };
  trace: Array<{ sequence: number; type: string; payload: unknown }>;
}

function checkManualArms(v: z.infer<typeof EvaluationPackShape>, c: z.RefinementCtx) {
  if (!v.harnessComparison) return;
  const { axis, armBindings } = v.harnessComparison;
  if (axis === 'AGENT_MD') {
    const invalid =
      v.version !== 3 ||
      v.purpose !== 'MODEL_QUALITY' ||
      v.harnessComparison.phase !== v.confirmationDesign?.phase ||
      !!v.delegation ||
      !!v.baselineRecipes ||
      armBindings.some((a) => !a.agentMd) ||
      v.cases.some((item) => {
        const arms = armBindings.filter((a) => a.architecture === item.architecture);
        const resources = arms.map((a) => item.armResources?.[a.policyHash] ?? a.resourcesHash);
        return (
          !item.agentMdMode ||
          arms.length < 2 ||
          new Set(arms.map((a) => a.arm)).size !== arms.length ||
          new Set(resources).size !== 1 ||
          resources[0] !== (item.resourcesHash ?? v.resourcesHash) ||
          arms.some(
            (a) =>
              (item.armArchitectures?.[a.policyHash] ?? item.architecture) !== item.architecture,
          ) ||
          new Set(arms.map((a) => a.agentMd?.map((r) => r.hash).join('/'))).size !== arms.length
        );
      });
    if (invalid)
      c.addIssue({
        code: 'custom',
        message: 'Compare distinct AgentMD originals in matched v3 model trials',
      });
  } else if (armBindings.some((a) => a.agentMd)) {
    c.addIssue({
      code: 'custom',
      message: 'AgentMD overrides require the AGENT_MD comparison axis',
    });
  }
}
