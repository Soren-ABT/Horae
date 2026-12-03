import { z } from 'zod';
import { ExternalMcpToolSchema } from './external-mcp.js';
import { Hash, Id } from './user-task-shared.js';

export const OpenMcpAppSchema = z.strictObject({ taskId: Id, requestId: Id });
export type OpenMcpApp = z.infer<typeof OpenMcpAppSchema>;
export interface McpAppSession {
  appId: string;
  url: string;
  expiresAt: string;
  serverId: string;
  tool: string;
}
export const CloseMcpAppSchema = z.strictObject({ appId: z.uuid() });

export const McpAppToolInputSchema = z.strictObject({
  name: ExternalMcpToolSchema.shape.name,
  arguments: z.record(z.string(), z.unknown()).default({}),
});
export const McpAppReleaseSchema = OpenMcpAppSchema.extend({
  appId: z.uuid(),
  actionId: z.uuid(),
  call: McpAppToolInputSchema,
});
export const McpAppSettleSchema = z.strictObject({
  actionId: z.uuid(),
  status: z.enum(['SUCCEEDED', 'FAILED']),
  resultDigest: Hash.nullable(),
});
