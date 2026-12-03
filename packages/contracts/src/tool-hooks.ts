import { z } from 'zod';
import { IdentifierSchema, RevisionSchema } from './index.js';
import { ToolRuleScopeSchema } from './tool-rules.js';

export const ToolHookInputSchema = z.strictObject({
  version: z.literal(1),
  phase: z.enum(['PROPOSAL', 'RELEASE']),
  taskId: IdentifierSchema,
  requestId: IdentifierSchema,
  tool: z.string().min(1).max(96),
  authorizationVersion: RevisionSchema,
});

export const ToolHookDecisionSchema = z.discriminatedUnion('decision', [
  z.strictObject({ decision: z.literal('ALLOW') }),
  z.strictObject({
    decision: z.literal('ASK'),
    reason: z.string().min(1).max(256),
    scope: ToolRuleScopeSchema,
  }),
  z.strictObject({
    decision: z.literal('VETO'),
    reason: z.string().min(1).max(256),
    scope: ToolRuleScopeSchema.optional(),
  }),
]);

export const ToolHookObservationSchema = z.strictObject({
  hook: IdentifierSchema,
  input: ToolHookInputSchema,
  outcome: ToolHookDecisionSchema,
  ruleFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  bash: z
    .strictObject({
      status: z.enum(['READY', 'PARTIAL', 'INVALID', 'LIMIT', 'UNAVAILABLE']),
      commands: z.number().int().nonnegative(),
      redirections: z.number().int().nonnegative(),
    })
    .optional(),
});

export type ToolHookInput = z.infer<typeof ToolHookInputSchema>;
export type ToolHookDecision = z.infer<typeof ToolHookDecisionSchema>;
export type ToolHookObservation = z.infer<typeof ToolHookObservationSchema>;
