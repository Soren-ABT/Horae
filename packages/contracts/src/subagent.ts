import { z } from 'zod';
import { MAX_BUDGET_UNITS } from './limits.js';

const Id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:@-]+$/);
export const SUBAGENT_LIMITS = Object.freeze({ depth: 1, perTask: 32, active: 4 });
export const DelegateArgumentsSchema = z.strictObject({
  goal: z.string().trim().min(1).max(8192),
  budgetLimit: z.number().int().min(1).max(MAX_BUDGET_UNITS),
  maxSteps: z.number().int().min(1).max(16).default(4),
  timeoutMs: z.number().int().min(100).max(300000).default(120000),
});
export const DelegateToolCallSchema = z.strictObject({
  name: z.literal('agent.delegate'),
  arguments: DelegateArgumentsSchema,
});
export type DelegateToolCall = z.infer<typeof DelegateToolCallSchema>;
export const GetSubagentInputSchema = z.strictObject({ taskId: Id, subagentId: Id });
export const ListSubagentsInputSchema = z.strictObject({ taskId: Id });
export interface SubagentRecord {
  id: string;
  taskId: string;
  childTaskId: string;
  toolRequestId: string;
  operationId: string;
  parentRunId: string;
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
  ownerEpoch: number;
  depth: 1;
  budgetLimit: number;
  maxSteps: number;
  deadline: string;
  state: 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'ORPHANED' | 'UNKNOWN';
  reason: string | null;
  resultArtifactHash: string | null;
  createdAt: string;
  settledAt: string | null;
}

/** A parent-facing read can also resolve the goal from its original tool request. */
export interface UserSubagentView extends SubagentRecord {
  goal?: string;
}
