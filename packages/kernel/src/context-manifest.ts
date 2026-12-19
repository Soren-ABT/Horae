import { InstructionManifestSchema } from '../../contracts/src/instructions.js';
import { canonicalJson } from '../../contracts/src/index.js';
import { USER_CONTEXT_POLICY, type UserContextManifest } from './user-context-types.js';
import type { ContextMaterial } from './context-materials.js';
import type { ContextHistory } from './context-history.js';
import type { ContextAllocation } from './context-budget.js';
import { hash } from './context-provenance.js';
import { projectedAgentMdManifest } from './agent-md-packet.js';

function materialManifest(
  material: ContextMaterial,
  history: ContextHistory,
): Pick<UserContextManifest, 'knowledgeMaterials' | 'research' | 'instructions'> {
  const { input, knowledgeBindings, projectInstructions, template } = material;
  const { messages } = history;
  return {
    ...(input.knowledgeMaterials
      ? {
          knowledgeMaterials: {
            catalogHash: input.knowledgeMaterials.catalogHash,
            bindingsHash: hash(canonicalJson(knowledgeBindings)),
            authorizationVersion: input.knowledgeMaterials.authorizationVersion,
            query: input.knowledgeMaterials.query,
            offset: input.knowledgeMaterials.offset,
            nextOffset: input.knowledgeMaterials.nextOffset,
          },
        }
      : {}),
    research: input.research
      ? {
          policyRevision: input.research.policyRevision,
          policyArtifactHash: input.research.policyArtifactHash,
          dossier: input.research.dossier,
        }
      : null,
    instructions: InstructionManifestSchema.parse({
      version: 1,
      templateVersion: template.templateVersion,
      templateHash: template.templateHash,
      taskId: input.taskId,
      turnId: input.turnId,
      inputVersion: input.inputVersion,
      contractVersion: input.contractVersion,
      reconstruction: 'external-authority-every-turn',
      providerRoleBoundary: 'application-serialized-text',
      rootContractHash: hash(canonicalJson(input.root)),
      modules: template.modules,
      ...(input.agentMd && material.agentMd
        ? { agentMd: projectedAgentMdManifest(input.agentMd, material.agentMd) }
        : {}),
      rootSources: [
        {
          kind: 'goal',
          id: 'goal',
          source: 'user-root',
          textHash: hash(input.root.goal),
          inputVersion: input.inputVersion,
          contractVersion: input.contractVersion,
          required: true,
        },
        ...input.root.hardConstraints.map((item) => ({
          kind: 'hard-constraint',
          id: item.id,
          source: 'user-root',
          textHash: hash(item.text),
          inputVersion: input.inputVersion,
          contractVersion: input.contractVersion,
          required: true,
        })),
        ...input.root.acceptanceCriteria.map((item) => ({
          kind: 'acceptance-criterion',
          id: item.id,
          source: 'user-root',
          textHash: hash(item.text),
          inputVersion: input.inputVersion,
          contractVersion: input.contractVersion,
          required: true,
        })),
        ...messages
          .filter((item) => item.role === 'user' && history.selected.has(item.id))
          .map((item) => ({
            kind: 'user-supplement',
            id: item.id,
            source: 'user-message',
            textHash: hash(item.text),
            artifactHash: item.artifactHash,
            inputVersion: item.inputVersion,
            contractVersion: item.contractVersion,
            required: true,
          })),
      ],
      projectSources: projectInstructions.map(({ content, ...source }) => ({
        ...source,
        contentHash: hash(content),
        byteLength: Buffer.byteLength(content),
        loaded: true,
      })),
    }),
  };
}

function reasoningManifest(
  material: ContextMaterial,
): Pick<UserContextManifest, 'reasoning' | 'reasoningHandoffRefs' | 'reasoningAutoAdvisory'> {
  const { input, autoAdvisory, handoffs } = material;
  return {
    reasoning: input.reasoning
      ? {
          workUnitId: input.reasoning.workUnitId,
          epoch: input.reasoning.epoch,
          origin: input.reasoning.origin,
          targetArtifactHash:
            input.reasoning.target.kind === 'ROOT' ? null : input.reasoning.target.artifactHash,
          candidateArtifactHash: input.reasoning.candidate?.artifactHash ?? null,
          checkArtifactHashes: input.reasoning.checks.map((check) => check.artifactHash),
          userMessageArtifactHashes: [
            ...(input.reasoning.localHistoryWindow?.inputs.map((i) => i.artifactHash) ?? []),
            ...input.reasoning.userMessages.map((message) => message.artifactHash),
          ],
          ...(input.reasoning.localStageRecallPages?.length
            ? {
                localStageSourceRefs: input.reasoning.localStageRecallPages.map((page) => ({
                  stageId: page.stageId,
                  turnId: page.turnId,
                  artifactHash: page.artifactHash,
                  epoch: input.reasoning!.localStageHistory!.find(
                    (stage) => stage.stageId === page.stageId,
                  )!.epoch,
                  offsetBytes: page.offsetBytes,
                  endOffsetBytes: page.endOffsetBytes,
                  contentHash: page.contentHash,
                })),
              }
            : {}),
          ...(input.reasoning.execution
            ? {
                execution: (() => {
                  const { candidate, review, initialCandidate, ...identity } =
                    input.reasoning.execution;
                  return {
                    ...identity,
                    exposedArtifacts: (
                      [
                        ['candidate', candidate],
                        ['review', review],
                        ['initialCandidate', initialCandidate],
                      ] as const
                    ).flatMap(([purpose, ref]) =>
                      ref ? [{ purpose, turnId: ref.turnId, artifactHash: ref.artifactHash }] : [],
                    ),
                  };
                })(),
              }
            : {}),
        }
      : null,
    reasoningHandoffRefs: handoffs.map((handoff) => ({
      handoffId: handoff.handoffId,
      workUnitId: handoff.workUnitId,
      reportArtifactHash: handoff.reportArtifactHash,
      adoptionId: handoff.adoptionId,
      adoptionArtifactHash: handoff.adoptionArtifactHash,
      decision: handoff.decision,
    })),
    reasoningAutoAdvisory: autoAdvisory
      ? {
          triggerId: autoAdvisory.triggerId,
          workUnitId: autoAdvisory.workUnitId,
          workUnitEpoch: autoAdvisory.workUnitEpoch,
          reportArtifactHash: autoAdvisory.reportArtifactHash,
          candidateTurnId: autoAdvisory.candidateTurnId,
          candidateArtifactHash: autoAdvisory.candidateArtifactHash,
        }
      : null,
  };
}

function sourceManifest(
  material: ContextMaterial,
  history: ContextHistory,
): Pick<
  UserContextManifest,
  | 'stageSourceRefs'
  | 'capabilityManifestHash'
  | 'workspaceRevisionHash'
  | 'knowledgeGenerationHash'
  | 'includedToolRequestIds'
  | 'omittedToolRequestIds'
  | 'toolSourceRefs'
  | 'sourceRefs'
> {
  const { input } = material;
  const { messages, toolResults, stagePages, selectedTools } = history;
  return {
    stageSourceRefs: stagePages.map((page) => ({
      stageId: page.source.id,
      artifactHash: page.source.artifactHash,
      stageArtifactHash: page.source.stageArtifactHash,
      offsetBytes: page.offsetBytes,
      endOffsetBytes: page.endOffsetBytes,
      contentHash: page.contentHash,
    })),
    capabilityManifestHash:
      input.workspace?.capabilityManifestHash ??
      input.project?.capabilityManifestHash ??
      input.knowledge?.capabilityManifestHash ??
      input.knowledgeSources?.capabilityManifestHash ??
      input.research?.capabilityManifestHash ??
      null,
    workspaceRevisionHash: input.workspace?.revisionHash ?? null,
    knowledgeGenerationHash: input.knowledge?.generationHash ?? null,
    includedToolRequestIds: toolResults
      .filter((result) => selectedTools.has(result.requestId))
      .map((result) => result.requestId),
    omittedToolRequestIds: toolResults
      .filter((result) => !selectedTools.has(result.requestId))
      .map((result) => result.requestId),
    toolSourceRefs: toolResults.map((result) => ({
      requestId: result.requestId,
      ...(result.receiptArtifactHash ? { receiptArtifactHash: result.receiptArtifactHash } : {}),
      resultArtifactHash: result.resultArtifactHash,
      contentHash: hash(result.content),
      snapshotId: result.snapshotId,
      manifestHash: result.manifestHash,
      authorizationVersion: result.authorizationVersion,
      inputVersion: result.inputVersion,
      contractVersion: result.contractVersion,
      ...(result.knowledge ? { knowledge: result.knowledge } : {}),
      ...(result.research ? { research: result.research } : {}),
      ...(result.workspaceId
        ? {
            workspaceId: result.workspaceId,
            revisionHash: result.revisionHash!,
            resultRevisionHash: result.resultRevisionHash!,
          }
        : {}),
    })),
    sourceRefs: messages.map((message) => ({
      id: message.id,
      artifactHash: message.artifactHash,
      textHash: hash(message.text),
      inputVersion: message.inputVersion,
      contractVersion: message.contractVersion,
    })),
  };
}

export function buildContextManifest(
  material: ContextMaterial,
  history: ContextHistory,
  allocation: ContextAllocation,
): UserContextManifest {
  const { input, maxBytes } = material;
  const { recalled, recalledTools } = history;
  const { prompt, navigation, includedMessageIds, omittedMessageIds } = allocation;
  return {
    ...materialManifest(material, history),
    version: 1,
    policyVersion: USER_CONTEXT_POLICY,
    taskId: input.taskId,
    turnId: input.turnId,
    turnOrdinal: input.turnOrdinal,
    inputVersion: input.inputVersion,
    contractVersion: input.contractVersion,
    rootContractHash: hash(canonicalJson(input.root)),
    handoffArtifactHash: input.handoff?.artifactHash ?? null,
    ...reasoningManifest(material),
    promptHash: hash(prompt),
    maxBytes,
    byteLength: Buffer.byteLength(prompt),
    navigation,
    includedMessageIds,
    omittedMessageIds,
    ...(history.userWindow
      ? {
          omittedUserMessageIds: history.messages
            .filter((m) => m.role === 'user' && !history.selected.has(m.id))
            .map((m) => m.id),
        }
      : {}),
    recalledMessageIds: recalled,
    recalledToolRequestIds: recalledTools,
    history: input.history ?? null,
    ...sourceManifest(material, history),
  };
}
