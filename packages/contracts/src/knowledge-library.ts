import { Sha256HexSchema as Hash } from './protocol-primitives.js';
import { z } from 'zod';
import type { KnowledgeGeneration } from './knowledge.js';
export const paperFolderId = (collectionId:string) => /^(papers-[0-9a-f]{20})-[0-9a-f]{24}(?:-pdf)?$/.exec(collectionId)?.[1] ?? null;
export const QueryKnowledgeLibraryInputSchema = z.strictObject({
  query: z.string().trim().max(256).default(''),
  folder: z.string().min(1).max(128).optional(),
  sort: z.enum(['recent', 'name']).default('recent'),
  mediaType: z.enum(['text/markdown', 'text/plain', 'application/pdf']).optional(),
  limit: z.number().int().min(1).max(50).default(50),
  cursor: z
    .strictObject({ catalogHash: Hash, offset: z.number().int().min(0).max(10_000_000) })
    .optional(),
});
export interface KnowledgeLibraryPage {
  items: Array<
    KnowledgeGeneration['documents'][number] & {
      collectionId: string;
      collectionLabel: string;
      generationHash: string;
      importedAt: string;
    }
  >;
  total: number;
  catalogHash: string;
  nextCursor: { catalogHash: string; offset: number } | null;
  searchScope: 'all-registered-document-names-and-sources';
}
