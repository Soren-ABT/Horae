import { z } from 'zod';
import { Id } from './user-task-shared.js';
import {
  GetUserClusterInputSchema,
  ConfigureUserClusterInputSchema,
  UserClusterActionInputSchema,
  type ClusterMessage,
  type UserClusterView,
} from './cluster.js';

export const TeamInboxInputSchema = GetUserClusterInputSchema.extend({
  planId: Id,
  scopeId: Id,
  direction: z.enum(['inbound', 'outbound', 'both']).default('inbound'),
});
export interface TeamInboxPage {
  scopeId: string;
  planId: string;
  messages: Array<ClusterMessage & { message: string; truncated: boolean }>;
  nextAfterSequence: number | null;
}
export const TeamCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('get'), input: GetUserClusterInputSchema }),
  z.strictObject({ action: z.literal('inbox'), input: TeamInboxInputSchema }),
  z.strictObject({
    action: z.literal('configure'),
    requestId: Id,
    input: ConfigureUserClusterInputSchema,
  }),
  z.strictObject({ action: z.literal('member'), input: UserClusterActionInputSchema }),
]);
export type TeamCommand = z.input<typeof TeamCommandSchema>;
export type TeamReply<C extends TeamCommand> = C['action'] extends 'inbox'
  ? TeamInboxPage
  : UserClusterView;
