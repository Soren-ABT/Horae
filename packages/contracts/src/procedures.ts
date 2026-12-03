import { z } from 'zod';
import { MemoryConditionsSchema } from './context-memory.js';
const Id = z.string().min(1).max(128),
  Hash = z.string().regex(/^[a-f0-9]{64}$/);
export const ProcedureCheckerSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('NUMERIC_RECORDS'),
    version: z.literal(1),
    inputName: Id,
    tolerance: z.number().finite().nonnegative().max(1),
  }),
  z.strictObject({ kind: z.literal('WORKSPACE_COMMAND'), version: z.literal(1) }),
]);
export const ProcedureDefinitionSchema = z.strictObject({
  executor: z.enum(['OBJECT_TRANSFORM', 'WORKSPACE_RUN']).default('OBJECT_TRANSFORM'),
  key: z.string().trim().min(1).max(100),
  title: z.string().min(1).max(256),
  conditions: MemoryConditionsSchema,
  exclusions: MemoryConditionsSchema,
  inputs: z.array(z.strictObject({ name: Id, description: z.string().max(512) })).max(32),
  parameters: z
    .array(
      z.strictObject({
        name: Id,
        type: z.enum(['string', 'number', 'boolean']),
        required: z.boolean(),
      }),
    )
    .max(32),
  output: z.string().min(1).max(1024),
  language: z.enum(['node', 'python']),
  code: z.string().min(1).max(65536),
  environmentHash: Hash,
  tools: z
    .array(z.enum(['objects.transform', 'workspace.run']))
    .min(1)
    .max(2),
  checks: z
    .array(z.enum(['COMPLETE_ITEM_IDS', 'ALL_ITEMS_OK', 'EXIT_ZERO']))
    .min(1)
    .max(3),
  workspace: z
    .strictObject({
      argv: z
        .array(z.union([z.string().min(1).max(4096), z.strictObject({ parameter: Id })]))
        .min(1)
        .max(64),
      exportPaths: z.array(z.string().max(1024)).max(32),
    })
    .optional(),
  sourceHashes: z.array(Hash).min(1).max(16),
  checker: ProcedureCheckerSchema.optional(),
});
export type ProcedureDefinition = z.infer<typeof ProcedureDefinitionSchema>;
export const ProcedureReadSchema = z.strictObject({
  name: z.literal('procedures.read'),
  arguments: z.strictObject({
    version: Hash,
    offsetBytes: z.number().int().nonnegative().optional(),
    maxBytes: z.number().int().min(256).max(8192).optional(),
  }),
});
export const ProcedureApplySchema = z.strictObject({
  name: z.literal('procedures.apply'),
  arguments: z.strictObject({
    version: Hash,
    inputs: z.array(z.strictObject({ inputId: Id, objectId: Id, version: Hash })).max(128),
    parameters: z.record(
      z.string(),
      z.union([z.string().max(8192), z.number().finite(), z.boolean()]),
    ),
    conditions: MemoryConditionsSchema,
    expectedItemIds: z.array(Id).min(1).max(1000),
    timeoutMs: z.number().int().min(1000).max(60000),
    validationCaseHash: Hash.optional(),
  }),
});
export type ProcedureApply = z.infer<typeof ProcedureApplySchema>;
export const ProcedureValidationCaseSchema = z.strictObject({
  family: Id,
  expected: z.enum(['PASS', 'REJECT']),
  call: ProcedureApplySchema,
  expectedArtifacts: z
    .array(z.strictObject({ path: Id, artifactHash: Hash }))
    .max(32)
    .optional(),
});
export type ProcedureValidationCaseInput = z.infer<typeof ProcedureValidationCaseSchema>;
export const ProcedureValidationResultSchema = z.strictObject({
  requestId: Id,
  jobId: Id,
  procedureVersion: Hash,
  inputBindingsHash: Hash,
  outputManifestHash: Hash.nullable(),
  checker: ProcedureCheckerSchema.nullable(),
  structureStatus: z.enum(['PASS', 'ITEM_ERRORS', 'FAIL', 'UNVERIFIED']),
  semanticStatus: z.enum(['PASS', 'FAIL', 'UNVERIFIED']),
  reason: z.string().max(512),
});
export type ProcedureValidationResult = z.infer<typeof ProcedureValidationResultSchema>;
export const ProcedureCardSchema = z.strictObject({
  version: Hash,
  title: z.string().max(256),
  conditions: MemoryConditionsSchema,
  exclusions: MemoryConditionsSchema,
  inputs: z.array(z.strictObject({ name: Id, description: z.string().max(512) })).max(32),
  output: z.string().max(1024),
  tools: z.array(z.string()).max(2),
  state: z.enum(['CANDIDATE', 'PUBLISHED']),
  validationLevel: z.enum(['INDEPENDENT_CASES_V1', 'LEGACY']),
  checker: ProcedureCheckerSchema.nullable(),
});
export type ProcedureCard = z.infer<typeof ProcedureCardSchema>;
export const ProcedureCatalogSchema = z.strictObject({
  cards: z.array(ProcedureCardSchema).max(4),
  receipts: z
    .array(
      z.strictObject({
        version: Hash,
        codeHash: Hash,
        state: z.enum(['CANDIDATE', 'PUBLISHED']),
      }),
    )
    .max(4),
});
export type ProcedureCatalog = z.infer<typeof ProcedureCatalogSchema>;
export interface ProcedurePackage {
  version: string;
  definition: ProcedureDefinition;
  codeHash: string;
  taskId: string;
  scopeId: string | null;
  operationId: string;
  authorizationVersion: number;
  sourceBindings?: import('./context-runtime.js').ContextSourceRef[];
  state: 'CANDIDATE' | 'PUBLISHED';
  createdSequence: number;
  sourceProblemHash?: string;
  validation?: { level: 'INDEPENDENT_CASES_V1'; checkerHash: string };
}
