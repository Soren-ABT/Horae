import { Sha256HexSchema as Hash } from './protocol-primitives.js';
import { z } from 'zod';
import { ModelGetSchema } from './model-execution.js';

const Id = ModelGetSchema.shape.taskId;
export const NAVIGATION_QUERY_LIMITS = Object.freeze({ responseBytes: 128 * 1024, items: 50 });
export const QueryNavigationIndexInputSchema = z
  .strictObject({
    realm: z.enum(['conversations', 'projects']),
    query: z.string().trim().max(256).default(''),
    limit: z.number().int().min(1).max(NAVIGATION_QUERY_LIMITS.items).default(20),
    /** Opt-in revision cursor. An unversioned cursor always retains the v1 content fingerprint. */
    cursorVersion: z.literal(2).optional(),
    cursor: z
      .strictObject({
        version: z.literal(2).optional(),
        catalogHash: Hash,
        offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      })
      .optional(),
    /**
     * Kept for the one existing caller; `archived` supersedes it because a page
     * of archived conversations needs "only archived", not "also archived" —
     * otherwise the cursor pages over every conversation and page one may show
     * no archived row at all.
     */
    includeArchived: z.boolean().optional(),
    archived: z.enum(['include', 'only', 'exclude']).optional(),
    projectId: Id.nullable().optional(),
  })
  .superRefine((input, context) => {
    if (
      input.realm === 'projects' &&
      (input.includeArchived !== undefined ||
        input.archived !== undefined ||
        input.projectId !== undefined)
    )
      context.addIssue({
        code: 'custom',
        message: 'Archive and project filters apply only to conversations',
      });
    if (input.includeArchived !== undefined && input.archived !== undefined)
      context.addIssue({
        code: 'custom',
        message: 'Use archived, not includeArchived, when a scope is needed',
      });
  });
export type QueryNavigationIndexInput = z.input<typeof QueryNavigationIndexInputSchema>;
export interface NavigationConversationItem {
  kind: 'conversation';
  taskId: string;
  revision: number;
  title: string;
  projectId: string | null;
  /** Project name at read time; `null` when the conversation is unfiled or the project is gone. */
  projectLabel: string | null;
  archived: boolean;
  pinned: boolean;
  /** Latest of the conversation's own timestamp and its task's. */
  updatedAt: string;
}
export interface NavigationProjectItem {
  kind: 'project';
  id: string;
  revision: number;
  name: string;
  primaryRootLabel: string | null;
  hasSnapshot: boolean;
}
export interface NavigationIndexCursor {
  version?: 2;
  catalogHash: string;
  offset: number;
}
interface NavigationIndexPageFields {
  total: number;
  catalogHash: string;
  nextCursor: NavigationIndexCursor | null;
}
export type NavigationIndexPage = NavigationIndexPageFields &
  (
    | {
        realm: 'conversations';
        items: NavigationConversationItem[];
        searchScope: 'registered-user-conversation-titles';
      }
    | {
        realm: 'projects';
        items: NavigationProjectItem[];
        searchScope: 'registered-project-names-and-primary-sources';
      }
  );
