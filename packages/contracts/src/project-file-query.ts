import { Sha256HexSchema as Hash, RevisionSchema as Revision } from './protocol-primitives.js';
import { z } from 'zod';
import { ModelGetSchema } from './model-execution.js';
import type { ProjectEntry } from './project.js';

const Id = ModelGetSchema.shape.taskId;
export const PROJECT_FILE_QUERY_RESPONSE_BYTES = 128 * 1024;
export const ProjectFileQueryScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('navigation'),
    projectId: Id,
    projectRevision: Revision,
    rootId: Id,
    snapshotId: Id,
    manifestHash: Hash,
  }),
  z.strictObject({
    kind: z.literal('task'),
    taskId: Id,
    snapshotId: Id,
    manifestHash: Hash,
  }),
]);
export type ProjectFileQueryScope = z.infer<typeof ProjectFileQueryScopeSchema>;
export const QueryProjectFileNamesInputSchema = z.strictObject({
  scope: ProjectFileQueryScopeSchema,
  query: z.string().trim().max(256).default(''),
  limit: z.number().int().min(1).max(50).default(50),
  cursor: z
    .strictObject({ catalogHash: Hash, offset: z.number().int().min(0).max(5000) })
    .optional(),
});
export type QueryProjectFileNamesInput = z.input<typeof QueryProjectFileNamesInputSchema>;
export interface ProjectFileNamesPage {
  items: ProjectEntry[];
  scope: ProjectFileQueryScope;
  total: number;
  catalogHash: string;
  nextCursor: { catalogHash: string; offset: number } | null;
  searchScope: 'registered-snapshot-file-paths-only';
}
