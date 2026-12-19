import { t } from '../../i18n.js';
import type { z } from 'zod';
import type { KnowledgeDocument } from '../../../../../../packages/contracts/src/knowledge.js';
import { type KnowledgeDocumentScopeSchema } from '../../../../../../packages/contracts/src/pdf-api.js';

export type KnowledgeReaderScope = z.infer<typeof KnowledgeDocumentScopeSchema>;

export interface KnowledgeReaderProps {
  document: KnowledgeDocument;
  collectionId: string;
  generationHash: string;
  scope: KnowledgeReaderScope;
}

export const failureText = (error: unknown) =>
  error instanceof Error ? error.message : t('暂时无法读取，请重试。');

export const readerIdentity = (props: KnowledgeReaderProps) =>
  JSON.stringify([
    props.collectionId,
    props.generationHash,
    props.document.id,
    props.document.artifactHash,
    props.scope,
  ]);
