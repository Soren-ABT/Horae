import { z } from 'zod';
import {
  ImportKnowledgePdfsInputSchema,
  GetKnowledgePdfImportInputSchema,
  ListKnowledgePdfImportsInputSchema,
  ControlKnowledgePdfImportInputSchema,
  GetKnowledgeDocumentTextPageInputSchema,
  GetKnowledgeDocumentInputSchema,
  GetKnowledgePdfPageInputSchema,
} from '../../../../../packages/contracts/src/pdf-api.js';
import { QueryKnowledgeLibraryInputSchema } from '../../../../../packages/contracts/src/knowledge-library.js';
import {
  BindUserKnowledgeInputSchema,
  RevokeUserKnowledgeInputSchema,
  GetKnowledgeCollectionInputSchema,
  ListKnowledgeCollectionsInputSchema,
} from '../../../../../packages/contracts/src/user-knowledge.js';

export const knowledgeCallSchemas = [
  z.strictObject({
    method: z.literal('getKnowledgeDocument'),
    args: GetKnowledgeDocumentInputSchema,
  }),
  z.strictObject({
    method: z.literal('importKnowledgePdfs'),
    args: ImportKnowledgePdfsInputSchema,
  }),
  z.strictObject({
    method: z.literal('getKnowledgePdfImport'),
    args: GetKnowledgePdfImportInputSchema,
  }),
  z.strictObject({
    method: z.literal('listKnowledgePdfImports'),
    args: ListKnowledgePdfImportsInputSchema,
  }),
  z.strictObject({
    method: z.literal('cancelKnowledgePdfImport'),
    args: ControlKnowledgePdfImportInputSchema,
  }),
  z.strictObject({
    method: z.literal('resumeKnowledgePdfImport'),
    args: ControlKnowledgePdfImportInputSchema,
  }),
  z.strictObject({
    method: z.literal('getKnowledgeDocumentTextPage'),
    args: GetKnowledgeDocumentTextPageInputSchema,
  }),
  z.strictObject({
    method: z.literal('getKnowledgePdfPage'),
    args: GetKnowledgePdfPageInputSchema,
  }),
  z.strictObject({
    method: z.literal('queryKnowledgeLibrary'),
    args: QueryKnowledgeLibraryInputSchema,
  }),
  z.strictObject({
    method: z.literal('listKnowledgeCollections'),
    args: ListKnowledgeCollectionsInputSchema,
  }),
  z.strictObject({
    method: z.literal('getKnowledgeCollection'),
    args: GetKnowledgeCollectionInputSchema,
  }),
  z.strictObject({
    method: z.literal('bindUserKnowledge'),
    args: BindUserKnowledgeInputSchema,
  }),
  z.strictObject({
    method: z.literal('revokeUserKnowledge'),
    args: RevokeUserKnowledgeInputSchema,
  }),
] as const;
