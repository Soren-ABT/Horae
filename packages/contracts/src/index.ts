import {
  IdentifierSchema,
  Sha256HexSchema as ArtifactHashSchema,
  RevisionSchema,
} from './protocol-primitives.js';
export { IdentifierSchema, ArtifactHashSchema, RevisionSchema };
import { z } from 'zod';
import { RealModelBindingSchema } from './model-execution.js';
import { RemoteEndpointSchema } from './endpoints.js';
import { MAX_BUDGET_UNITS } from './limits.js';
export { MAX_BUDGET_UNITS } from './limits.js';
export * from './model-execution.js';
export * from './runtime.js';
export * from './modes.js';

export const PROTOCOL_VERSION = 1 as const;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ]),
);

export const BudgetUnitsSchema = z.number().int().min(0).max(MAX_BUDGET_UNITS);
export const TimestampSchema = z.string().datetime();
export const LeaseDurationMsSchema = z.number().int().min(1_000).max(86_400_000);
export const EpochMillisSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const ModeSchema = z.enum(['coding', 'research', 'reasoning', 'general']);
export type Mode = z.infer<typeof ModeSchema>;
export const CheckStatusSchema = z.enum(['PASS', 'FAIL', 'INCONCLUSIVE', 'HARNESS_ERROR']);
export type CheckStatus = z.infer<typeof CheckStatusSchema>;
export const TaskStatusSchema = z.enum([
  'READY',
  'RUNNING',
  'VERIFYING',
  'ACCEPTED',
  'BLOCKED',
  'CANCELLED',
  'BUDGET_EXHAUSTED',
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

const DescriptionSchema = z.string().trim().min(1).max(8_192);
const TitleSchema = z.string().trim().min(1).max(512);
const CapabilityListSchema = z
  .array(IdentifierSchema)
  .max(128)
  .refine((values) => new Set(values).size === values.length, 'Duplicate capability');

export const CriterionSchema = z.strictObject({
  id: IdentifierSchema,
  description: DescriptionSchema,
  checkerId: IdentifierSchema,
});
export type Criterion = z.infer<typeof CriterionSchema>;
export const CriteriaSchema = z
  .array(CriterionSchema)
  .min(1)
  .max(128)
  .refine(
    (values) => new Set(values.map((value) => value.id)).size === values.length,
    'Duplicate criterion ID',
  );

const MockModelBindingSchema = z.strictObject({
  provider: z.literal('mock'),
  model: IdentifierSchema,
  revision: z.literal(1),
});
export const ModelBindingSchema = z.union([MockModelBindingSchema, RealModelBindingSchema]);
export type ModelBinding = z.infer<typeof ModelBindingSchema>;
function validateBudgetUnit(
  value: {
    modelBinding: { provider: string };
    budgetUnit?: 'fixture' | 'microUSD' | 'modelCalls' | undefined;
  },
  context: z.RefinementCtx,
): void {
  if (
    (value.modelBinding.provider === 'mock' &&
      value.budgetUnit !== undefined &&
      value.budgetUnit !== 'fixture') ||
    (value.modelBinding.provider !== 'mock' &&
      value.budgetUnit !== 'microUSD' &&
      value.budgetUnit !== 'modelCalls')
  )
    context.addIssue({
      code: 'custom',
      path: ['budgetUnit'],
      message:
        'Real model tasks require explicit microUSD or modelCalls; mock units remain fixture units',
    });
}

export const FrontierSchema = z.strictObject({
  summary: z.string().max(32_768),
  nextSteps: z.array(DescriptionSchema).max(128),
  unresolved: z.array(DescriptionSchema).max(128),
});
export type Frontier = z.infer<typeof FrontierSchema>;

export const TaskSchema = z
  .strictObject({
    id: IdentifierSchema,
    title: TitleSchema,
    mode: ModeSchema,
    revision: RevisionSchema,
    contractVersion: RevisionSchema,
    inputVersion: RevisionSchema,
    ownerEpoch: RevisionSchema,
    authorizationVersion: RevisionSchema,
    allowedCapabilities: CapabilityListSchema,
    status: TaskStatusSchema,
    stopReason: z.string().max(8_192).nullable(),
    budgetLimit: BudgetUnitsSchema,
    budgetUnit: z.enum(['fixture', 'microUSD', 'modelCalls']).optional(),
    spent: BudgetUnitsSchema,
    criteria: CriteriaSchema,
    frontier: FrontierSchema,
    modelBinding: ModelBindingSchema,
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
  })
  .superRefine(validateBudgetUnit);
export type Task = z.infer<typeof TaskSchema>;

export const ReplayPolicySchema = z.enum(['IDEMPOTENT', 'QUERYABLE', 'NEVER']);
export type ReplayPolicy = z.infer<typeof ReplayPolicySchema>;
export const OperationStatusSchema = z.enum([
  'ADMITTED',
  'DISPATCHED',
  'SUCCEEDED',
  'FAILED',
  'UNKNOWN',
  'CANCELLED',
]);
export type OperationStatus = z.infer<typeof OperationStatusSchema>;
const ArgumentsSchema = z.record(z.string(), JsonValueSchema);
export const OperationSchema = z.strictObject({
  id: IdentifierSchema,
  taskId: IdentifierSchema,
  attemptId: IdentifierSchema,
  ownerEpoch: RevisionSchema,
  authorizationVersion: RevisionSchema,
  inputVersion: RevisionSchema,
  contractVersion: RevisionSchema,
  capability: IdentifierSchema,
  resourceKey: z.string().trim().min(1).max(512),
  reserve: BudgetUnitsSchema,
  actualCost: BudgetUnitsSchema.nullable(),
  status: OperationStatusSchema,
  effectOutcome: z.enum(['SUCCEEDED', 'FAILED', 'UNKNOWN']).nullable(),
  arguments: ArgumentsSchema,
  replayPolicy: ReplayPolicySchema,
  artifactHash: ArtifactHashSchema.optional(),
});
export type Operation = z.infer<typeof OperationSchema>;

export const EvidenceReceiptSchema = z.strictObject({
  id: IdentifierSchema,
  taskId: IdentifierSchema,
  criterionId: IdentifierSchema,
  artifactHash: ArtifactHashSchema,
  checkerId: IdentifierSchema,
  checkerVersion: z.string().min(1).max(128),
  inputVersion: RevisionSchema,
  contractVersion: RevisionSchema,
  status: CheckStatusSchema,
  reason: z.string().max(16_384),
  createdAt: TimestampSchema,
});
export type EvidenceReceipt = z.infer<typeof EvidenceReceiptSchema>;

const TaskRef = { taskId: IdentifierSchema };
const OwnedTaskRef = { ...TaskRef, ownerEpoch: RevisionSchema };
const VersionedTaskRef = { ...OwnedTaskRef, expectedRevision: RevisionSchema };
const OperationRef = { ...OwnedTaskRef, operationId: IdentifierSchema };
const Envelope = { id: IdentifierSchema, protocolVersion: z.literal(PROTOCOL_VERSION) };

/** Used by the actor after resolving an approved local model connection. */
export const BoundTaskCreateCommandSchema = z.strictObject({
  ...Envelope,
  type: z.literal('task.create'),
  payload: z
    .strictObject({
      ...TaskRef,
      title: TitleSchema,
      mode: ModeSchema,
      budgetLimit: BudgetUnitsSchema,
      budgetUnit: z.enum(['fixture', 'microUSD', 'modelCalls']).optional(),
      criteria: CriteriaSchema,
      allowedCapabilities: CapabilityListSchema,
      modelBinding: ModelBindingSchema,
    })
    .superRefine(validateBudgetUnit),
});

export const CommandSchema = z.discriminatedUnion('type', [
  BoundTaskCreateCommandSchema.refine(
    ({ payload: { modelBinding } }) =>
      modelBinding.provider === 'mock' ||
      RemoteEndpointSchema.safeParse(modelBinding.endpoint).success,
    {
      path: ['payload', 'modelBinding', 'endpoint'],
      message: 'Use a registered backend for a local model connection',
    },
  ),
  z.strictObject({
    ...Envelope,
    type: z.literal('task.claim'),
    payload: z.strictObject(TaskRef),
  }),
  z.strictObject({
    ...Envelope,
    type: z.literal('task.revise'),
    payload: z
      .strictObject({
        ...VersionedTaskRef,
        title: TitleSchema.optional(),
        criteria: CriteriaSchema.optional(),
        inputChanged: z.boolean().optional(),
      })
      .refine(
        (value) =>
          value.title !== undefined || value.criteria !== undefined || value.inputChanged === true,
        'A revision must change the title, criteria, or input version',
      ),
  }),
  z.strictObject({
    ...Envelope,
    type: z.literal('task.authorize'),
    payload: z.strictObject({ ...VersionedTaskRef, allowedCapabilities: CapabilityListSchema }),
  }),
  z.strictObject({
    ...Envelope,
    type: z.literal('task.checkpoint'),
    payload: z.strictObject({ ...VersionedTaskRef, frontier: FrontierSchema }),
  }),
  z.strictObject({
    ...Envelope,
    type: z.literal('task.cancel'),
    payload: z.strictObject(VersionedTaskRef),
  }),
  z.strictObject({
    ...Envelope,
    type: z.literal('operation.admit'),
    payload: z.strictObject({
      ...VersionedTaskRef,
      operationId: IdentifierSchema,
      capability: IdentifierSchema,
      resourceKey: z.string().trim().min(1).max(512),
      reserve: BudgetUnitsSchema,
      arguments: ArgumentsSchema,
      replayPolicy: ReplayPolicySchema,
    }),
  }),
  z.strictObject({
    ...Envelope,
    type: z.literal('operation.dispatch'),
    payload: z.strictObject(OperationRef),
  }),
  z.strictObject({
    ...Envelope,
    type: z.literal('operation.settle'),
    payload: z.strictObject({
      ...OperationRef,
      outcome: z.enum(['SUCCEEDED', 'FAILED', 'UNKNOWN']),
      actualCost: BudgetUnitsSchema.nullable(),
      artifactHash: ArtifactHashSchema.optional(),
    }),
  }),
  z.strictObject({
    ...Envelope,
    type: z.literal('evidence.check'),
    payload: z.strictObject({
      ...OwnedTaskRef,
      criterionId: IdentifierSchema,
      artifactHash: ArtifactHashSchema,
    }),
  }),
  z.strictObject({
    ...Envelope,
    type: z.literal('task.accept'),
    payload: z.strictObject(VersionedTaskRef),
  }),
]);

export type Command = z.infer<typeof CommandSchema>;
export type CommandOf<T extends Command['type']> = Extract<Command, { type: T }>;

export class HoraeError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: JsonValue,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'HoraeError';
  }
}

/**
 * Canonical JSON for command identities. Rejects values JSON.stringify silently
 * drops/coerces, so two semantically different invalid inputs cannot share a hash.
 * This is our version-1 serialization, not an assertion of RFC 8785 compliance.
 */
export function canonicalJson(value: unknown): string {
  const ancestors = new Set<object>();
  function encode(current: unknown, depth: number): string {
    if (depth > 64) throw new HoraeError('INVALID_JSON', 'JSON nesting exceeds 64 levels');
    if (current === null) return 'null';
    if (typeof current === 'string' || typeof current === 'boolean') return JSON.stringify(current);
    if (typeof current === 'number') {
      if (!Number.isFinite(current))
        throw new HoraeError('INVALID_JSON', 'JSON numbers must be finite');
      return JSON.stringify(current);
    }
    if (typeof current !== 'object') throw new HoraeError('INVALID_JSON', 'Unsupported JSON value');
    if (ancestors.has(current)) throw new HoraeError('INVALID_JSON', 'Cyclic JSON value');
    ancestors.add(current);
    try {
      if (Array.isArray(current)) {
        if (
          Object.getOwnPropertyNames(current).length !== current.length + 1 ||
          Object.getOwnPropertySymbols(current).length
        ) {
          throw new HoraeError(
            'INVALID_JSON',
            'Arrays must be dense and contain no extra properties',
          );
        }
        const items: string[] = [];
        for (let i = 0; i < current.length; i += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(current, String(i));
          if (!descriptor || !('value' in descriptor) || !descriptor.enumerable)
            throw new HoraeError(
              'INVALID_JSON',
              'JSON accessors and hidden properties are forbidden',
            );
          items.push(encode(descriptor.value, depth + 1));
        }
        return `[${items.join(',')}]`;
      }
      const prototype: unknown = Object.getPrototypeOf(current);
      if (
        (prototype !== Object.prototype && prototype !== null) ||
        Object.getOwnPropertySymbols(current).length
      ) {
        throw new HoraeError('INVALID_JSON', 'Expected a plain JSON object');
      }
      const entries = Object.getOwnPropertyNames(current)
        .sort()
        .map((key) => {
          const descriptor = Object.getOwnPropertyDescriptor(current, key);
          if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
            throw new HoraeError(
              'INVALID_JSON',
              'JSON accessors and hidden properties are forbidden',
            );
          }
          return `${JSON.stringify(key)}:${encode(descriptor.value, depth + 1)}`;
        });
      return `{${entries.join(',')}}`;
    } finally {
      ancestors.delete(current);
    }
  }
  return encode(value, 0);
}

export * from './objects.js';
export * from './context-management.js';
export * from './context-recall.js';
export * from './context-reading.js';
export * from './context-memory.js';
export * from './reading-plan.js';
export * from './document-block.js';

export * from './host-exec.js';
export * from './background-job.js';
export * from './subagent.js';
export * from './task-branch.js';
export * from './browser.js';
export * from './capabilities.js';
export * from './settings-keys.js';
export * from './desktop-events.js';
export * from './desktop-envelope.js';
export * from './host-exec-grant.js';
export * from './net.js';
export * from './schedule.js';
export * from './runtime-learning.js';
export * from './memory-learning.js';
export * from './memory-control.js';
export * from './procedures.js';
export * from './review.js';
export * from './storage-breakdown.js';
export * from './activity.js';
