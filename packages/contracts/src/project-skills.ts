import { Sha256HexSchema as Digest } from './protocol-primitives.js';
import { z } from 'zod';
import { IdentifierSchema, RevisionSchema } from './index.js';
import { ProjectPathSchema } from './project.js';

export const ProjectSkillCatalogSchema = z.strictObject({
  version: z.literal(1),
  owner: z.literal('PROJECT'),
  snapshotId: IdentifierSchema,
  manifestHash: Digest,
  authorizationVersion: RevisionSchema,
  revisionHash: Digest.optional(),
  readWith: z.enum(['project.read', 'workspace.read']),
  items: z
    .array(
      z.strictObject({
        name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
        description: z.string().min(1).max(256),
        version: z.string().min(1).max(48),
        path: ProjectPathSchema,
        artifactHash: Digest,
      }),
    )
    .max(12),
});
export type ProjectSkillCatalog = z.infer<typeof ProjectSkillCatalogSchema>;
