import { Sha256HexSchema as Hash } from './protocol-primitives.js';
import { z } from 'zod';
import {
  KnowledgeBindingSchema,
  type KnowledgeSummary,
  type KnowledgeDocumentSchema,
  type KnowledgeToolCall,
} from './knowledge.js';
const Id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:@-]+$/);
const Revision = z.number().int().min(1);
export const BindUserKnowledgeInputSchema = z.strictObject({
  taskId: Id,
  expectedRevision: Revision,
  collectionId: Id,
  generationHash: Hash,
});
export const RevokeUserKnowledgeInputSchema = z.strictObject({
  taskId: Id,
  expectedRevision: Revision,
  expectedAuthorizationVersion: Revision,
});
export const GetKnowledgeCollectionInputSchema = z.strictObject({
  collectionId: Id,
  generationHash: Hash,
  afterDocumentId: Hash.optional(),
  limit: z.number().int().min(1).max(100).default(100),
});
export const ListKnowledgeCollectionsInputSchema = z
  .strictObject({
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(100).default(50),
  })
  .default({ offset: 0, limit: 50 });
export interface KnowledgeCollectionsPage {
  collections: KnowledgeSummary[];
  total: number;
  nextOffset: number | null;
}
export interface UserKnowledgeGrant {
  taskId: string;
  collectionId: string;
  generationHash: string;
  catalogHash: string;
  authorizationVersion: number;
  state: 'ACTIVE' | 'REVOKED';
}
export interface KnowledgeCollectionPage {
  summary: KnowledgeSummary;
  documents: Array<z.infer<typeof KnowledgeDocumentSchema>>;
  nextAfterDocumentId: string | null;
  hasMore: boolean;
}
export interface KnowledgeToolDescriptor {
  requestId: string;
  attemptId: string;
  argsHash: string;
  knowledge: z.infer<typeof KnowledgeBindingSchema>;
  call: KnowledgeToolCall;
}
export const KnowledgeToolReceiptSchema = z.strictObject({
  version: z.literal(1),
  executorVersion: z.literal('builtin-knowledge-mcp-v1'),
  requestId: Id,
  attemptId: Id,
  argsHash: Hash,
  knowledge: KnowledgeBindingSchema,
  resultArtifactHash: Hash,
});
