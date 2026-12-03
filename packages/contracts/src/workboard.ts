import { z } from 'zod';
import { Hash, Id, Revision } from './user-task-shared.js';

const text = z.string().trim().min(1).max(8192);
const millis = z.number().int().nonnegative();
const leaseMs = millis.min(250).max(3_600_000);
const team = z.strictObject({ taskId: Id, planId: Id, scopeId: Id.nullable() });
const definition = {
  title: z.string().trim().min(1).max(160),
  instructions: text,
  dependencies: z
    .array(Id)
    .max(24)
    .refine((ids) => new Set(ids).size === ids.length)
    .default([]),
  priority: z.number().int().min(-100).max(100).default(0),
  assignedTaskId: Id.nullable().default(null),
  team: team.nullable().default(null),
};
const worker = { workerTaskId: Id, workerScopeId: Id.nullable().default(null) };
const card = { cardId: Id };
const revision = { ...card, expectedRevision: Revision };
const leased = { ...revision, ...worker, leaseId: Id };

export const WorkboardDeliverySchema = z.strictObject({
  cardId: Id,
  workerTaskId: Id,
  workerScopeId: Id.nullable(),
  attempt: Revision,
  artifactHash: Hash,
  hash: Hash,
  summary: text,
  sessionRunId: Id.nullable(),
  messageId: Id.nullable(),
  submittedAt: millis,
});
export const WorkboardReviewSchema = z.strictObject({
  cardId: Id,
  deliveryHash: Hash,
  decision: z.enum(['ACCEPT', 'RETURN']),
  reason: text,
  reviewedAt: millis,
});
export const WorkboardStateSchema = z.enum(['OPEN', 'LEASED', 'REVIEW', 'DONE', 'CANCELLED']);
export const WorkboardCardSchema = z.strictObject({
  id: Id,
  ...definition,
  revision: Revision,
  state: WorkboardStateSchema,
  attempt: millis,
  createdAt: millis,
  updatedAt: millis,
  lease: z
    .strictObject({
      id: Id,
      ...worker,
      ownerEpoch: Revision,
      scopeEpoch: Revision.nullable(),
      expiresAt: millis,
    })
    .nullable(),
  delivery: WorkboardDeliverySchema.nullable(),
  review: WorkboardReviewSchema.nullable(),
});
export type WorkboardCard = z.output<typeof WorkboardCardSchema>;
export type WorkboardCardView = WorkboardCard & { blockedBy: string[] };

const deliverable = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('session'), runId: Id }),
  z.strictObject({ kind: z.literal('member'), candidateArtifactHash: Hash }),
  z.strictObject({ kind: z.literal('inline'), content: z.string().min(1).max(48_000) }),
]);
export const WorkboardCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('get'), ...card }),
  z.strictObject({ action: z.literal('list'), taskId: Id.optional(), planId: Id.optional() }),
  z.strictObject({ action: z.literal('history'), ...card }),
  z.strictObject({ action: z.literal('source'), ...card, deliveryHash: Hash }),
  z.strictObject({
    action: z.literal('save'),
    ...card,
    expectedRevision: Revision.nullable(),
    ...definition,
  }),
  z.strictObject({ action: z.literal('cancel'), ...revision }),
  z.strictObject({
    action: z.literal('claim'),
    ...worker,
    target: z.strictObject(revision).optional(),
    leaseMs: leaseMs.default(120_000),
  }),
  z.strictObject({ action: z.literal('heartbeat'), ...leased, leaseMs: leaseMs.default(120_000) }),
  z.strictObject({ action: z.literal('release'), ...leased }),
  z.strictObject({ action: z.literal('submit'), ...leased, summary: text, source: deliverable }),
  z.strictObject({
    action: z.literal('review'),
    ...revision,
    deliveryHash: Hash,
    decision: WorkboardReviewSchema.shape.decision,
    reason: text,
  }),
]);
export const WorkboardChangedSchema = z.strictObject({
  cardId: Id,
  revision: Revision,
  state: WorkboardStateSchema,
  attempt: millis,
  change: z.enum([
    'SAVED',
    'CANCELLED',
    'CLAIMED',
    'HEARTBEAT',
    'RELEASED',
    'EXPIRED',
    'SUBMITTED',
    'REVIEWED',
  ]),
});
export type WorkboardCommand = z.input<typeof WorkboardCommandSchema>;
export type WorkboardDelivery = z.infer<typeof WorkboardDeliverySchema>;
export type WorkboardReview = z.infer<typeof WorkboardReviewSchema>;
export type WorkboardReply<C extends WorkboardCommand> = C['action'] extends 'list'
  ? WorkboardCardView[]
  : C['action'] extends 'claim'
    ? WorkboardCardView | null
    : C['action'] extends 'history'
      ? { deliveries: WorkboardDelivery[]; reviews: WorkboardReview[] }
      : C['action'] extends 'source'
        ? { artifactHash: string; text: string; truncated: boolean }
        : WorkboardCardView;
