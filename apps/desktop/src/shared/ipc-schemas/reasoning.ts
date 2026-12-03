import { z } from 'zod';
import { GetUserReasoningChangesInputSchema } from '../../../../../packages/contracts/src/reasoning-view-read.js';
import { GetUserReasoningHistoryInputSchema } from '../../../../../packages/contracts/src/reasoning-history-index.js';
import {
  StartUserReasoningInputSchema,
  GetUserReasoningInputSchema,
  ListUserReasoningInputSchema,
  ControlUserReasoningInputSchema,
  CheckUserReasoningInputSchema,
  HandoffUserReasoningInputSchema,
  AdoptUserReasoningInputSchema,
  ConfigureUserReasoningPolicyInputSchema,
  GetUserReasoningPolicyInputSchema,
  GetUserReasoningTriggersInputSchema,
} from '../../../../../packages/contracts/src/reasoning-assist.js';

export const reasoningCallSchemas = [
  z.strictObject({
    method: z.literal('configureUserReasoningPolicy'),
    args: ConfigureUserReasoningPolicyInputSchema,
  }),
  z.strictObject({
    method: z.literal('getUserReasoningPolicy'),
    args: GetUserReasoningPolicyInputSchema,
  }),
  z.strictObject({
    method: z.literal('getUserReasoningTriggers'),
    args: GetUserReasoningTriggersInputSchema,
  }),
  z.strictObject({
    method: z.literal('startUserReasoning'),
    args: StartUserReasoningInputSchema,
  }),
  z.strictObject({
    method: z.literal('getUserReasoning'),
    args: GetUserReasoningInputSchema,
  }),
  z.strictObject({
    method: z.literal('getUserReasoningChanges'),
    args: GetUserReasoningChangesInputSchema,
  }),
  z.strictObject({
    method: z.literal('listUserReasoning'),
    args: ListUserReasoningInputSchema,
  }),
  z.strictObject({
    method: z.literal('getUserReasoningHistory'),
    args: GetUserReasoningHistoryInputSchema,
  }),
  z.strictObject({
    method: z.literal('controlUserReasoning'),
    args: ControlUserReasoningInputSchema,
  }),
  z.strictObject({
    method: z.literal('checkUserReasoning'),
    args: CheckUserReasoningInputSchema,
  }),
  z.strictObject({
    method: z.literal('handoffUserReasoning'),
    args: HandoffUserReasoningInputSchema,
  }),
  z.strictObject({
    method: z.literal('adoptUserReasoning'),
    args: AdoptUserReasoningInputSchema,
  }),
] as const;
