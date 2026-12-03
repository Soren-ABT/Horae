import { z } from 'zod';
import { Hash, Id, Revision } from './user-task-shared.js';
import type { ProjectExperience } from './runtime-learning.js';
import type { SkillCandidate, SkillCandidateDetail } from './skills.js';

const target = z.enum(['PROJECT', 'PERSONAL']);
const skill = z.strictObject({ kind: z.literal('skill'), candidateId: Id });
const experience = z.strictObject({
  kind: z.literal('experience'),
  taskId: Id,
  target,
  candidateId: Id,
});
const source = experience.extend({
  sourceIndex: z.number().int().min(0).max(127),
  offset: z.number().int().min(0).default(0),
});
const decision = z.enum(['approve', 'reject']);
export const ExperienceReviewQuerySchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list'), taskId: Id, includeReviewed: z.boolean() }),
  z.strictObject({ action: z.literal('inspect'), ref: experience }),
  z.strictObject({ action: z.literal('source'), ref: source }),
]);
export const ReviewCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('list'),
    taskId: Id.optional(),
    includeReviewed: z.boolean().default(false),
  }),
  z.strictObject({
    action: z.literal('inspect'),
    ref: z.discriminatedUnion('kind', [skill, experience]),
  }),
  z.strictObject({ action: z.literal('source'), ref: source }),
  z.strictObject({
    action: z.literal('decide'),
    decision,
    ref: z.discriminatedUnion('kind', [
      skill.extend({ artifactHash: Hash }),
      experience.extend({
        proposalHash: Hash,
        expectedRevision: Revision,
        reason: z.string().trim().min(1).max(2048).optional(),
      }),
    ]),
  }),
]);
export type ReviewCommand = z.input<typeof ReviewCommandSchema>;

export interface ExperienceReviewDetail {
  candidate: ProjectExperience;
  previous: string;
  proposed: string;
  diff: string;
  taskRevision: number;
  target: 'PROJECT' | 'PERSONAL';
}
export interface ExperienceReviewSource {
  id: string;
  artifactHash: string;
  offset: number;
  nextOffset: number | null;
  content: string;
  encoding: 'utf8' | 'base64';
}
export type ReviewReply =
  | {
      skills: SkillCandidate[];
      experience: Array<{ target: 'PROJECT' | 'PERSONAL'; candidate: ProjectExperience }>;
    }
  | SkillCandidate
  | SkillCandidateDetail
  | ExperienceReviewDetail
  | ExperienceReviewSource
  | { revision: number };
