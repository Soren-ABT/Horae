import { z } from 'zod';
import { IdentifierSchema, ArtifactHashSchema } from './index.js';

export const MESSAGE_SEARCH_LIMITS = Object.freeze({
  sourcesPerCall: 64,
  readBytesPerCall: 1024 * 1024,
  messageBytes: 64 * 1024,
  rootBytes: 128 * 1024,
  responseBytes: 128 * 1024,
  sourceResponseBytes: 256 * 1024,
  sessions: 4,
  sessionBytes: 8 * 1024 * 1024,
  ttlMs: 5 * 60 * 1000,
  excerptBytes: 1024,
});
export const QueryUserMessagesInputSchema = z.strictObject({
  taskId: IdentifierSchema,
  query: z.string().trim().min(1).max(256),
  role: z.enum(['all', 'user', 'assistant']).default('all'),
  history: z.enum(['all', 'current-at-start']).default('all'),
  limit: z.number().int().min(1).max(50).default(20),
  cursor: ArtifactHashSchema.optional(),
});
export type QueryUserMessagesInput = z.input<typeof QueryUserMessagesInputSchema>;
export const UserMessageSearchSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('ROOT_GOAL'),
    taskId: IdentifierSchema,
    contentHash: ArtifactHashSchema,
  }),
  z.strictObject({
    kind: z.literal('MESSAGE'),
    taskId: IdentifierSchema,
    messageId: IdentifierSchema,
    sequence: z.number().int().min(1).max(2000),
    artifactHash: ArtifactHashSchema,
  }),
]);
export type UserMessageSearchSource = z.infer<typeof UserMessageSearchSourceSchema>;
export const OpenUserMessageSearchSourceInputSchema = z.strictObject({
  source: UserMessageSearchSourceSchema,
});
export interface UserMessageSearchHit {
  source: UserMessageSearchSource;
  role: 'user' | 'assistant';
  messageKind:
    'root_goal' | 'supplement' | 'progress' | 'needs_input' | 'candidate' | 'answer' | 'review';
  historicalAtStart: boolean;
  excerpt: string;
  /** All three offsets count UTF-16 code units in the complete source text. */
  excerptStart: number;
  matchStart: number;
  matchEnd: number;
  /** Complete UTF-8 source byte length, not the excerpt size. */
  size: number;
}
export interface UserMessageSearchPage {
  taskId: string;
  query: string;
  role: 'all' | 'user' | 'assistant';
  history: 'all' | 'current-at-start';
  searchScope: 'registered-root-goal-and-public-message-bodies';
  snapshot: {
    inputVersion: number;
    contractVersion: number;
    authorizationVersion: number;
    ownerEpoch: number;
    cancelled: boolean;
  };
  catalogHash: string;
  maxSequence: number;
  totalSources: number;
  items: UserMessageSearchHit[];
  /** Cumulative work completed within this frozen scan. */
  scannedSources: number;
  scannedBytes: number;
  matchedSoFar: number;
  complete: boolean;
  total: number | null;
  nextCursor: string | null;
  newerMessagesAvailable: boolean;
}
export interface UserMessageSearchSourceView {
  source: UserMessageSearchSource;
  text: string;
  size: number;
  contentHash: string;
  historical: boolean;
}
