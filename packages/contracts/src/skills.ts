import { z } from 'zod';
import { ProjectPathSchema } from './project.js';
import { Hash, Id, Revision } from './user-task-shared.js';

export const SKILL_BYTES = 32_768;
export const SkillNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u);
export const SkillCardSchema = z.strictObject({
  name: SkillNameSchema,
  description: z.string().min(1).max(256),
  version: z.string().min(1).max(48),
  owner: z.enum(['USER', 'PROJECT', 'PLUGIN', 'BUILTIN']),
  locator: z.string().min(1).max(1024),
  sourceHash: Hash,
  contentHash: Hash,
  scope: ProjectPathSchema.nullable(),
});
export type SkillCard = z.infer<typeof SkillCardSchema>;
export const ActiveSkillRecordSchema = z.strictObject({
  taskId: Id,
  revision: Revision,
  authorizationVersion: Revision,
  card: SkillCardSchema.nullable(),
  requestedPath: ProjectPathSchema.nullable(),
});
export type ActiveSkillRecord = z.infer<typeof ActiveSkillRecordSchema>;

export const SkillSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('FILE'), label: z.string().trim().min(1).max(256) }),
  z.strictObject({ kind: z.literal('MESSAGE'), taskId: Id, messageId: Id }),
]);
export const SkillCandidateSchema = z.strictObject({
  id: Id,
  name: SkillNameSchema,
  baseHash: Hash.nullable(),
  artifactHash: Hash,
  source: SkillSourceSchema,
  sourceHash: Hash,
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CONFLICTED']),
  createdAt: z.iso.datetime(),
  reviewedAt: z.iso.datetime().nullable(),
});
export type SkillCandidate = z.infer<typeof SkillCandidateSchema>;
export const UserSkillRecordSchema = z.strictObject({
  card: SkillCardSchema,
  candidateId: Id,
  previousHash: Hash.nullable(),
});
export const ActiveSkillContextSchema = z.strictObject({
  card: SkillCardSchema,
  content: z.string().max(SKILL_BYTES),
});
export type ActiveSkillContext = z.infer<typeof ActiveSkillContextSchema>;
export const SkillSurfaceSchema = z.strictObject({
  catalog: z.array(SkillCardSchema).max(32),
  active: ActiveSkillContextSchema.nullable(),
});
export type SkillSurface = z.infer<typeof SkillSurfaceSchema>;

const scope = { taskId: Id, path: ProjectPathSchema.nullable().default(null) };
export const SkillCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('resources'),
    ...scope,
    name: SkillNameSchema,
    paths: z.array(z.string().min(1).max(256)).min(1).max(12),
  }),
  z.strictObject({ action: z.literal('catalog'), ...scope }),
  z.strictObject({ action: z.literal('profile') }),
  z.strictObject({
    action: z.literal('activate'),
    ...scope,
    name: SkillNameSchema,
    contentHash: Hash,
    expectedRevision: Revision.nullable(),
  }),
  z.strictObject({ action: z.literal('deactivate'), taskId: Id, expectedRevision: Revision }),
  z.strictObject({
    action: z.literal('propose'),
    content: z.string().max(SKILL_BYTES),
    source: SkillSourceSchema,
    expectedBaseHash: Hash.nullable(),
  }),
  z.strictObject({ action: z.literal('candidates'), includeReviewed: z.boolean().default(false) }),
  z.strictObject({ action: z.literal('candidate'), candidateId: Id }),
  z.strictObject({
    action: z.literal('decide'),
    candidateId: Id,
    artifactHash: Hash,
    decision: z.enum(['approve', 'reject']),
  }),
]);
export type SkillCommand = z.input<typeof SkillCommandSchema>;
export interface SkillCandidateDetail {
  candidate: SkillCandidate;
  previous: string;
  proposed: string;
  diff: string;
  source: { hash: string; content: string };
}
export type SkillReply =
  | { files: { path: string; content: string }[] }
  | SkillCard[]
  | SkillCandidate[]
  | SkillCandidate
  | SkillCandidateDetail
  | {
      catalog: SkillCard[];
      activation: ActiveSkillRecord | null;
    }
  | ActiveSkillRecord;
