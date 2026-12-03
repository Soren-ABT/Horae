import { z } from 'zod';
import {
  ExternalMcpCallSchema,
  ExternalMcpResultSchema,
  ExternalMcpToolSchema,
} from './external-mcp.js';
import { McpTaskBindingSchema, type McpTaskBinding } from './mcp-registry.js';
import { Hash, Id } from './user-task-shared.js';

export const MCP_TOOL_RESULT_BYTES = 32_768;
export const McpCallToolSchema = z.strictObject({
  name: z.literal('mcp.call'),
  arguments: ExternalMcpCallSchema.omit({ catalogHash: true }).extend({ serverId: Id }),
});
const offset = z
  .number()
  .int()
  .min(0)
  .max(128 * 1024);
export const McpCatalogToolSchema = z.strictObject({
  name: z.literal('mcp.catalog'),
  arguments: z.strictObject({
    serverId: Id,
    tool: ExternalMcpToolSchema.shape.name.optional(),
    offset: offset.default(0),
  }),
});
export const McpToolCallSchema = z.discriminatedUnion('name', [
  McpCallToolSchema,
  McpCatalogToolSchema,
]);
export type McpToolCall = z.infer<typeof McpToolCallSchema>;

const catalogIdentity = { serverId: Id, catalogHash: Hash, nextOffset: offset.nullable() };
const CatalogResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...catalogIdentity,
    kind: z.literal('tools'),
    items: z.array(ExternalMcpToolSchema.pick({ name: true, description: true })).max(8),
  }),
  z.strictObject({
    ...catalogIdentity,
    kind: z.literal('schema'),
    tool: ExternalMcpToolSchema.shape.name,
    content: z.string().max(8192),
  }),
]);
export const McpToolResultSchema = z.union([
  z.strictObject({
    name: z.literal('mcp.call'),
    status: z.literal('OK'),
    payload: ExternalMcpResultSchema,
  }),
  z.strictObject({
    name: z.literal('mcp.catalog'),
    status: z.literal('OK'),
    payload: CatalogResultSchema,
  }),
  z.strictObject({
    name: z.enum(['mcp.call', 'mcp.catalog']),
    status: z.literal('ERROR'),
    payload: z.strictObject({
      code: z.string().min(1).max(96),
      observation: ExternalMcpResultSchema.optional(),
    }),
  }),
]);
export type McpToolResult = z.infer<typeof McpToolResultSchema>;

export const McpToolLeaseSchema = z.strictObject({ taskId: Id, requestId: Id, attemptId: Id });
export const McpToolReceiptSchema = z.strictObject({
  version: z.literal(1),
  executorVersion: z.literal('managed-mcp-v1'),
  requestId: Id,
  attemptId: Id,
  argsHash: Hash,
  binding: McpTaskBindingSchema,
  resultArtifactHash: Hash,
});
export interface McpToolDescriptor {
  requestId: string;
  attemptId: string;
  argsHash: string;
  call: McpToolCall;
  mcp: McpTaskBinding;
}
