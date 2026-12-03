import { createHash } from 'node:crypto';
import { type ResearchBinding } from '../../contracts/src/research-tool.js';
import { type KnowledgeBinding } from '../../contracts/src/knowledge.js';
import { canonicalJson } from '../../contracts/src/index.js';

export const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export function maskedKnowledgeBinding<T extends KnowledgeBinding>(binding: T) {
  const { documentIds, ...metadata } = binding;
  return {
    ...metadata,
    ...(documentIds
      ? { documentScopeHash: hash(canonicalJson(documentIds)), documentCount: documentIds.length }
      : {}),
  };
}

export function bindingWithin(actual: KnowledgeBinding, authorized: KnowledgeBinding) {
  return (
    actual.collectionId === authorized.collectionId &&
    actual.generationHash === authorized.generationHash &&
    actual.catalogHash === authorized.catalogHash &&
    (authorized.documentIds === undefined ||
      (actual.documentIds !== undefined &&
        actual.documentIds.every((id) => authorized.documentIds!.includes(id))))
  );
}

export function sameResearchBinding(a: ResearchBinding, b: ResearchBinding): boolean {
  return a.policyRevision === b.policyRevision && a.policyArtifactHash === b.policyArtifactHash;
}
