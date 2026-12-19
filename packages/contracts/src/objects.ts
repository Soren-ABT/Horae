import { z } from 'zod';
import { AgentMdReadSchema } from './agent-md.js';
import { ConditionDependencySchema } from './runtime-learning.js';
import { ProcedureReadSchema, ProcedureApplySchema } from './procedures.js';
const Id = z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9._:@-]+$/),
  Hash = z.string().regex(/^[a-f0-9]{64}$/);
export const ObjectRefSchema = z.strictObject({
  id: Id,
  version: Hash,
  kind: z.enum(['execution-file', 'tool-result', 'candidate', 'dataset']),
  size: z.number().int().nonnegative(),
  mediaType: z.string().max(128),
  label: z.string().max(1024),
});
export type ObjectRef = z.infer<typeof ObjectRefSchema>;
export const ObjectToolCallSchema = z.discriminatedUnion('name', [
  z.strictObject({
    name: z.literal('context.inspect'),
    arguments: z.strictObject({
      agentMd: AgentMdReadSchema.optional(),
      offset: z.number().int().nonnegative().default(0),
      limit: z.number().int().min(1).max(16).default(16),
    }),
  }),
  ProcedureReadSchema,
  ProcedureApplySchema,
  z.strictObject({
    name: z.literal('objects.assess'),
    arguments: z.strictObject({
      previous: ConditionDependencySchema,
      target: ConditionDependencySchema,
    }),
  }),
  z.strictObject({
    name: z.literal('objects.list'),
    arguments: z.strictObject({
      afterObjectId: Id.optional(),
      limit: z.number().int().min(1).max(16).default(16),
    }),
  }),
  z.strictObject({
    name: z.literal('objects.read'),
    arguments: z.strictObject({
      objectId: Id,
      version: Hash,
      offsetBytes: z.number().int().nonnegative().default(0),
      maxBytes: z.number().int().min(1).max(8192).default(4096),
    }),
  }),
  z.strictObject({
    name: z.literal('tools.discover'),
    arguments: z.strictObject({ names: z.array(z.string().min(1).max(80)).max(20).optional() }),
  }),
  z.strictObject({
    name: z.literal('objects.transform'),
    arguments: z.strictObject({
      language: z.enum(['node', 'python']),
      code: z.string().min(1).max(65536),
      parameters: z
        .record(z.string(), z.union([z.string(), z.number().finite(), z.boolean()]))
        .optional(),
      inputs: z
        .array(z.strictObject({ inputId: Id, objectId: Id, version: Hash }))
        .min(1)
        .max(128),
      expectedItemIds: z.array(Id).min(1).max(1000),
      timeoutMs: z.number().int().min(1000).max(60000),
    }),
  }),
]);
export type ObjectToolCall = z.infer<typeof ObjectToolCallSchema>;
export const ObjectToolResultSchema = z.strictObject({
  status: z.enum(['OK', 'INVALID_REQUEST', 'CONFLICT']),
  scannedBytes: z.number().int().nonnegative(),
  payload: z.unknown(),
});
export const OBJECT_TOOL_NAMES = [
  'context.inspect',
  'tools.discover',
  'objects.list',
  'objects.read',
  'objects.assess',
  'objects.transform',
  'procedures.read',
  'procedures.apply',
] as const;
export function isObjectTool(name: string) {
  return (OBJECT_TOOL_NAMES as readonly string[]).includes(name);
}
