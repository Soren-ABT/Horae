import { Sha256HexSchema as Hash } from './protocol-primitives.js';
import { z } from 'zod';
import type { KnowledgeGeneration } from './knowledge.js';
export const paperFolderId = (collectionId: string) =>
  /^(papers-[0-9a-f]{20})-[0-9a-f]{24}(?:-pdf)?$/.exec(collectionId)?.[1] ?? null;
export const QueryKnowledgeLibraryInputSchema = z
  .strictObject({
    query: z.string().trim().max(256).default(''),
    scope: z.enum(['metadata', 'content']).optional(),
    folder: z.string().min(1).max(128).optional(),
    sort: z.enum(['recent', 'name']).default('recent'),
    mediaType: z.enum(['text/markdown', 'text/plain', 'application/pdf']).optional(),
    limit: z.number().int().min(1).max(50).default(50),
    cursor: z
      .strictObject({ catalogHash: Hash, offset: z.number().int().min(0).max(10_000_000) })
      .optional(),
  })
  .refine(
    (input) =>
      input.scope !== 'content' ||
      (!!input.query &&
        new TextEncoder().encode(input.query).length <= 256 &&
        !/[\x00-\x1f\x7f\p{Surrogate}]/u.test(input.query)),
    { path: ['query'], message: 'Enter a searchable phrase of up to 256 UTF-8 bytes' },
  );
export interface KnowledgeLibraryPage {
  items: Array<
    KnowledgeGeneration['documents'][number] & {
      collectionId: string;
      collectionLabel: string;
      generationHash: string;
      importedAt: string;
      match?: {
        excerpt: string;
        startLine: number;
        endLine: number;
        offsetBytes: number;
        bytesRead: number;
        pageIndex?: number;
        unmatchedIdentifiers?: string[];
        score: number;
      };
    }
  >;
  total: number;
  catalogHash: string;
  nextCursor: { catalogHash: string; offset: number } | null;
  searchScope: 'all-registered-document-names-and-sources' | 'all-registered-document-content';
}
