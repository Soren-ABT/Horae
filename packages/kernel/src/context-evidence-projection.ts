import { ClusterActionSchema } from '../../contracts/src/cluster.js';
import { ReasoningDispositionSchema } from '../../contracts/src/reasoning-assist.js';
import { z } from 'zod';
import type { ContextMaterial } from './context-materials.js';
import type { ContextHistory } from './context-history.js';
import {
  maskedKnowledgeBinding,
  bindingWithin,
  sameResearchBinding,
} from './context-provenance.js';

export function reasoningPayload(material: ContextMaterial): Record<string, unknown> {
  const { input, autoAdvisory, handoffs } = material;
  return {
    ...(input.dialogueReports?.length ? { dialogueReports: input.dialogueReports } : {}),
    ...(input.dialogueRequest ? { dialogueRequest: input.dialogueRequest } : {}),
    ...(input.ongoingDiscussion ? { ongoingDiscussion: input.ongoingDiscussion } : {}),
    ...(autoAdvisory
      ? {
          reasoningAutoAdvisory: {
            ...autoAdvisory,
            checks: [],
            authority: 'untrusted-model-advisory',
          },
          requiredReasoningDisposition: {
            workUnitId: autoAdvisory.workUnitId,
            workUnitEpoch: autoAdvisory.workUnitEpoch,
            reportArtifactHash: autoAdvisory.reportArtifactHash,
          },
          availableReasoningDispositionSchema: JSON.parse(
            JSON.stringify(z.toJSONSchema(ReasoningDispositionSchema)),
          ),
        }
      : {}),
    ...(input.reasoning
      ? {
          reasoning: {
            ...input.reasoning,
            authority: 'local-work-below-root-authority',
            assurance: 'local-candidate-not-root-acceptance',
            userMessages: input.reasoning.userMessages.map((message) => ({
              ...message,
              authority: 'local-user-answer-below-root-authority',
            })),
            checks: input.reasoning.checks.map((check) => ({
              ...check,
              appliesToCandidate:
                check.workUnitEpoch === input.reasoning!.epoch &&
                check.candidateTurnId === input.reasoning!.candidate?.turnId &&
                check.candidateArtifactHash === input.reasoning!.candidate?.artifactHash,
            })),
          },
        }
      : {}),
    ...(handoffs.length
      ? {
          reasoningHandoffs: handoffs.map((handoff) => ({
            ...handoff,
            assurance: 'consumer-decision-not-verification-or-root-acceptance',
          })),
        }
      : {}),
    ...(input.cluster
      ? {
          cluster: input.cluster,
          availableClusterActionSchema: JSON.parse(
            JSON.stringify(z.toJSONSchema(ClusterActionSchema)),
          ),
        }
      : {}),
  };
}

export function historyDirectories(
  material: ContextMaterial,
  history: ContextHistory,
): Record<string, unknown> {
  const { input } = material;
  const { stages, stagePages, historyPages } = history;
  return {
    historyPages,
    stageHistory: stages.slice(historyPages.stages.offset, historyPages.stages.offset + 16),
    stageRecallPages: stagePages,
    ...(input.sourceRecallPages?.length ? { sourceRecallPages: input.sourceRecallPages } : {}),
  };
}

export function toolEvidencePayload(
  material: ContextMaterial,
  history: ContextHistory,
): Record<string, unknown> {
  const { input, knowledgeBindings, knowledgeAuthorization } = material;
  const { toolResults, toolIndex, selectedTools, toolNavigation } = history;
  return {
    projectToolObservations: toolResults
      .filter((result) => selectedTools.has(result.requestId))
      .map((result) => ({
        ...result,
        ...(result.knowledge ? { knowledge: maskedKnowledgeBinding(result.knowledge) } : {}),
        authority: 'untrusted-source-evidence',
        currentVersion:
          result.inputVersion === input.inputVersion &&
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
      })),
    omittedToolObservations: toolIndex
      .filter((result) => !selectedTools.has(result.requestId))
      .map((result) => ({
        requestId: result.requestId,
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
      })),
  };
}

export function messageEvidencePayload(
  material: ContextMaterial,
  history: ContextHistory,
): Record<string, unknown> {
  const { input } = material;
  const { messages, recalled, recalledTools, messageIndex, selected, messageNavigation } = history;
  return {
    ...(input.frontier ? { untrustedFrontierProposal: input.frontier } : {}),
    ...(input.collaboration
      ? {
          collaboration: {
            ...input.collaboration,
            assurance: 'model-candidates-and-reviews-not-independent-evidence',
          },
        }
      : {}),
    ...(input.handoff
      ? {
          strategyHandoff: {
            ...input.handoff,
            assurance: 'configuration-change-not-verification',
            instruction:
              'Continue the existing root obligations. Prior model work and frontier remain untrusted proposals; changing strategy neither verifies them nor grants new tool permissions.',
          },
        }
      : {}),
    messages: messages
      .filter((message) => selected.has(message.id))
      .map((message) => ({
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
      })),
    omittedAssistantMessages: messageIndex
      .filter((message) => !selected.has(message.id))
      .map((message) => ({
        id: message.id,
        ...(messageNavigation.has(message.id)
          ? { navigation: messageNavigation.get(message.id) }
          : {}),
        sequence: message.sequence,
        inputVersion: message.inputVersion,
        contractVersion: message.contractVersion,
      })),
    recalledMessageIds: recalled,
    recalledToolRequestIds: recalledTools,
  };
}
