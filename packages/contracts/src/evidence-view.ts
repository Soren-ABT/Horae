import { WireIdentifierSchema as Id, Sha256HexSchema as Hash } from './protocol-primitives.js';
import { z } from 'zod';
import { ResearchPatchSchema, ResearchDossierRefSchema } from './research.js';
export const EvidenceKindSchema = z.enum(['claims', 'sources', 'analyses', 'links', 'unresolved']);
export type EvidenceKind = z.infer<typeof EvidenceKindSchema>;
export const EvidenceObjectVersionSchema = z.strictObject({
  kind: EvidenceKindSchema,
  id: Id,
  version: Hash,
});
export const EvidenceSelectionSchema = z.strictObject({
  claims: z.array(Id).max(64).default([]),
  sources: z.array(Id).max(128).default([]),
  analyses: z.array(Id).max(64).default([]),
  links: z.array(Id).max(256).default([]),
  unresolved: z.array(Id).max(64).default([]),
});
export const EvidenceViewGrantSchema = z.strictObject({
  viewId: Id,
  scopeId: Id,
  informationKind: z.enum(['FACT', 'CONCLUSION', 'CONSTRAINT']).default('CONCLUSION'),
  dossier: ResearchDossierRefSchema,
  selection: EvidenceSelectionSchema,
  editableKinds: z.array(EvidenceKindSchema).max(5),
  allowNewKinds: z.array(EvidenceKindSchema).max(5).default([]),
});
export const EvidencePatchInputSchema = z.strictObject({
  patchId: Id,
  viewId: Id,
  viewHash: Hash,
  baseDossierRevision: z.number().int().positive(),
  readSet: z.array(EvidenceObjectVersionSchema).max(128),
  patch: ResearchPatchSchema,
  reason: z.string().trim().min(1).max(2048),
  counterexamples: z.array(z.string().max(2048)).max(16).default([]),
  unresolved: z.array(z.string().max(2048)).max(16).default([]),
});
export const EvidenceToolCallSchema = z.discriminatedUnion('name', [
  z.strictObject({
    name: z.literal('research.view.read'),
    arguments: z.strictObject({
      viewId: Id,
      viewHash: Hash,
      section: EvidenceKindSchema,
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(8).default(4),
    }),
  }),
  z.strictObject({
    name: z.literal('research.patch.propose'),
    arguments: EvidencePatchInputSchema,
  }),
]);
export type EvidenceToolCall = z.infer<typeof EvidenceToolCallSchema>;
export interface EvidenceView extends z.infer<typeof EvidenceViewGrantSchema> {
  taskId: string;
  scopeEpoch: number;
  authorizationVersion: number;
  viewHash: string;
  objects: Array<z.infer<typeof EvidenceObjectVersionSchema>>;
  newIdPrefix: string;
}
export interface EvidencePatch extends z.infer<typeof EvidencePatchInputSchema> {
  taskId: string;
  scopeId: string;
  scopeEpoch: number;
  operationId: string;
  turnId: string;
  artifactHash: string;
  writeSet: Array<{ kind: EvidenceKind; id: string; previousVersion: string | null }>;
}
