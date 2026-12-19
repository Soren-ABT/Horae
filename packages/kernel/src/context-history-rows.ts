import type { ContextMaterial } from './context-materials.js';
import type { ContextHistory } from './context-history.js';
import {
  maskedKnowledgeBinding,
  bindingWithin,
  sameResearchBinding,
} from './context-provenance.js';

type Message = ContextHistory['messages'][number];
type Tool = ContextHistory['toolResults'][number];

// Selection and rendering must agree on every field, including the provider-specific
// metadata that can cost more than a short observation itself.
export function toolRow(material: ContextMaterial, history: ContextHistory, result: Tool) {
  const { input, knowledgeBindings, knowledgeAuthorization } = material;
  return {
    ...result,
    ...(result.knowledge ? { knowledge: maskedKnowledgeBinding(result.knowledge) } : {}),
    authority: 'untrusted-source-evidence',
    // New contexts share the exact grant check used at admission. Preserve
    // the prior projection for deterministic replay of older context inputs.
    currentVersion: input.adaptiveHistory
      ? history.currentToolIds.has(result.requestId)
      : result.inputVersion === input.inputVersion &&
        result.contractVersion === input.contractVersion &&
        (result.research
          ? input.research?.state === 'ACTIVE' &&
            result.authorizationVersion === input.research.authorizationVersion &&
            sameResearchBinding(result.research, input.research)
          : result.knowledge
            ? result.authorizationVersion === knowledgeAuthorization &&
              knowledgeBindings.some((binding) => bindingWithin(result.knowledge!, binding))
            : result.workspaceId
              ? result.authorizationVersion === input.workspace?.authorizationVersion &&
                result.workspaceId === input.workspace?.id &&
                result.resultRevisionHash === input.workspace?.revisionHash
              : result.authorizationVersion === input.project?.authorizationVersion &&
                result.snapshotId === input.project?.snapshotId),
  };
}
export function omittedToolRow(material: ContextMaterial, history: ContextHistory, result: Tool) {
  const { toolNavigation } = history;
  return {
    requestId: result.requestId,
    ...(material.input.adaptiveHistory ? { artifactHash: result.resultArtifactHash } : {}),
    ...(toolNavigation.has(result.requestId)
      ? { navigation: toolNavigation.get(result.requestId) }
      : {}),
    ...(result.receiptArtifactHash ? { receiptArtifactHash: result.receiptArtifactHash } : {}),
    name: result.name,
    status: result.status,
    snapshotId: result.snapshotId,
    manifestHash: result.manifestHash,
    inputVersion: result.inputVersion,
    contractVersion: result.contractVersion,
    authorizationVersion: result.authorizationVersion,
    ...(result.knowledge ? { knowledge: maskedKnowledgeBinding(result.knowledge) } : {}),
    ...(result.research ? { research: result.research } : {}),
    ...(result.workspaceId
      ? {
          workspaceId: result.workspaceId,
          revisionHash: result.revisionHash,
          resultRevisionHash: result.resultRevisionHash,
        }
      : {}),
  };
}
export function messageRow(material: ContextMaterial, message: Message) {
  const { input } = material;
  return {
    id: message.id,
    ...(input.taskMemory ? { artifactHash: message.artifactHash } : {}),
    sequence: message.sequence,
    role: message.role,
    authority: message.role === 'user' ? 'active-user-instruction' : 'untrusted-assistant-work',
    inputVersion: message.inputVersion,
    contractVersion: message.contractVersion,
    currentVersion:
      message.inputVersion === input.inputVersion &&
      message.contractVersion === input.contractVersion,
    text: message.text,
  };
}
export function omittedMessageRow(
  material: ContextMaterial,
  history: ContextHistory,
  message: Message,
) {
  const { messageNavigation } = history;
  return {
    id: message.id,
    ...(material.input.adaptiveHistory ? { artifactHash: message.artifactHash } : {}),
    ...(messageNavigation.has(message.id) ? { navigation: messageNavigation.get(message.id) } : {}),
    sequence: message.sequence,
    inputVersion: message.inputVersion,
    contractVersion: message.contractVersion,
  };
}
