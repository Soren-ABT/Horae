import { z } from 'zod';
import { GetUserReasoningInputSchema, type UserReasoningView } from './reasoning-assist.js';

export const ReasoningViewDigest = z.string().regex(/^[0-9a-f]{64}$/);
export const GetUserReasoningChangesInputSchema = GetUserReasoningInputSchema.extend({
  knownDigest: ReasoningViewDigest.optional(),
});
export type UserReasoningChanges = { digest: string; view: UserReasoningView | null };
