import { z } from 'zod';
import { ProjectPathSchema } from './project.js';
import { ActiveSkillRecordSchema, SkillCardSchema, SkillNameSchema } from './skills.js';
import { Hash, Id, Revision } from './user-task-shared.js';

// A desktop caller can select a known skill for one task. No command discriminator,
// resource path list, skill body or review decision crosses this API.
export const SkillCatalogQuerySchema = z.strictObject({
  taskId: Id,
  path: ProjectPathSchema.nullable(),
});
export const ActivateSkillInputSchema = SkillCatalogQuerySchema.extend({
  name: SkillNameSchema,
  contentHash: Hash,
  expectedRevision: Revision.nullable(),
});
export const DeactivateSkillInputSchema = z.strictObject({
  taskId: Id,
  expectedRevision: Revision,
});
export const SkillProfileViewSchema = z.array(SkillCardSchema.extend({ owner: z.literal('USER') }));
export const SkillCatalogViewSchema = z.strictObject({
  catalog: z.array(SkillCardSchema),
  activation: ActiveSkillRecordSchema.nullable(),
});

export type SkillCatalogQuery = z.infer<typeof SkillCatalogQuerySchema>;
export type ActivateSkillInput = z.infer<typeof ActivateSkillInputSchema>;
export type DeactivateSkillInput = z.infer<typeof DeactivateSkillInputSchema>;
export type SkillCatalogView = z.infer<typeof SkillCatalogViewSchema>;
