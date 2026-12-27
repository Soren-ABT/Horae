import { z } from 'zod';
import { InstructionManifestSchema } from '../../contracts/src/instructions.js';
import { AgentMdManifestSchema } from '../../contracts/src/agent-md.js';
import { ReasoningConsumerSchema } from '../../contracts/src/reasoning-assist.js';
import { BilateralDialogueMarkerSchema } from '../../contracts/src/reasoning-dialogue.js';
import { USER_CONTEXT_POLICY } from './user-context-types.js';
import { FileCheckpointSchema } from './file-checkpoint.js';
import { RequestedReadSchema } from './read-request.js';
import { USER_RECORD_FIELDS } from './retention-user-record-fields.js';
import {
  applyUserRecordRule,
  closedObject,
  combineRetention,
  referencedArtifacts,
  retentionEdge,
  retentionResult,
  type UserFormat,
  type UserRetentionResult,
} from './retention-user-common.js';

const sourceFields =
  'readViewId readOperationId memoryIdentity visual id kind artifactHash contentHash offsetBytes lengthBytes exposure derivedFrom document';
export function contextSourceRetention(raw: unknown, path = ''): UserRetentionResult {
  const value = closedObject(raw, sourceFields, 'context-source');
  const format: UserFormat =
    value.kind === 'document-report'
      ? 'context-reading-report'
      : value.kind === 'procedure'
        ? 'procedure-definition'
        : ['memory', 'project-memory', 'personal-memory', 'memory-case'].includes(
              String(value.kind),
            )
          ? 'memory-source'
          : 'opaque';
  return retentionResult([
    retentionEdge(value.artifactHash, format, `${path}.artifactHash`),
    ...referencedArtifacts(value, [
      ['derivedFrom.*.artifactHash', 'opaque'],
      ['document.generationHash', 'knowledge-generation'],
      ['document.originalPdfHash', 'opaque'],
      ['visual.originalPdfHash', 'opaque'],
      ['visual.imageHash', 'opaque'],
      ['visual.generationHash', 'knowledge-generation'],
    ]),
  ]);
}
export function runtimeContextViewRetention(raw: unknown): UserRetentionResult {
  const value = closedObject(
    raw,
    USER_RECORD_FIELDS['runtime-context-view']!,
    'runtime-context-view',
  );
  if (!Array.isArray(value.sources)) throw new Error('MISSING_RUNTIME_CONTEXT_SOURCES');
  if (value.ownSources != null && !Array.isArray(value.ownSources))
    throw new Error('INVALID_RUNTIME_CONTEXT_OWN_SOURCES');
  return combineRetention(
    retentionResult(
      referencedArtifacts(value, [
        ['artifactHash', 'runtime-context-view'],
        ['contextArtifactHash', 'user-context'],
        ['instructionsHash', 'opaque'],
        ['workingStateHash', 'opaque'],
        ['actualInputHash', 'opaque'],
        ['requiredRefs.*', 'opaque'],
        ['policyHash', 'harness-policy'],
        ['retainedNativeTurns.*.promptHash', 'opaque'],
        ['retainedNativeTurns.*.completionHash', 'opaque'],
        ['toolResultPruning.*.originalArtifactHash', 'opaque'],
      ]),
    ),
    ...value.sources.map((source, index) => contextSourceRetention(source, `sources[${index}]`)),
    ...((value.ownSources ?? []) as unknown[]).map((source, index) =>
      contextSourceRetention(source, `ownSources[${index}]`),
    ),
  );
}
const manifestFields =
  'knowledgeMaterials research instructions version policyVersion taskId turnId turnOrdinal inputVersion contractVersion rootContractHash handoffArtifactHash reasoning reasoningHandoffRefs reasoningAutoAdvisory promptHash maxBytes byteLength navigation includedMessageIds omittedMessageIds recalledMessageIds recalledToolRequestIds history stageSourceRefs capabilityManifestHash workspaceRevisionHash knowledgeGenerationHash includedToolRequestIds omittedToolRequestIds toolSourceRefs sourceRefs contextJobId omittedManagedBlockIds contextBudget';
const manifestReferences = [
  ['handoffArtifactHash', 'user-handoff'],
  ['capabilityManifestHash', 'capability-manifest'],
  ['workspaceRevisionHash', 'workspace-revision'],
  ['knowledgeGenerationHash', 'knowledge-generation'],
  ['research.policyArtifactHash', 'research-policy'],
  ['research.dossier.artifactHash', 'research-dossier'],
  ['reasoning.targetArtifactHash', 'opaque'],
  ['reasoning.candidateArtifactHash', 'model-output'],
  ['reasoning.checkArtifactHashes.*', 'reasoning-check' as UserFormat],
  ['reasoning.userMessageArtifactHashes.*', 'opaque'],
  ['reasoning.localStageSourceRefs.*.artifactHash', 'model-output'],
  ['reasoning.execution.configArtifactHash', 'reasoning-execution-config'],
  ['reasoning.execution.exposedArtifacts.*.artifactHash', 'model-output'],
  ['reasoningHandoffRefs.*.reportArtifactHash', 'reasoning-report'],
  ['reasoningHandoffRefs.*.adoptionArtifactHash', 'reasoning-adoption'],
  ['reasoningAutoAdvisory.reportArtifactHash', 'reasoning-report'],
  ['reasoningAutoAdvisory.candidateArtifactHash', 'model-output'],
  ['navigation.sources.*.sourceArtifactHash', 'opaque'],
  ['stageSourceRefs.*.artifactHash', 'model-output'],
  ['stageSourceRefs.*.stageArtifactHash', 'collaboration-stage'],
  ['sourceRefs.*.artifactHash', 'opaque'],
] as const;
function toolSourceRetention(raw: unknown): UserRetentionResult {
  const value = closedObject(
    raw,
    'requestId receiptArtifactHash resultArtifactHash contentHash snapshotId manifestHash workspaceId revisionHash resultRevisionHash knowledge research authorizationVersion inputVersion contractVersion',
    'context-tool-source',
  );
  const edges = referencedArtifacts(value, [
    ['receiptArtifactHash', 'user-tool-receipt'],
    ['resultArtifactHash', 'user-tool-result'],
    ['revisionHash', 'workspace-revision'],
    ['resultRevisionHash', 'workspace-revision'],
    ['knowledge.generationHash', 'knowledge-generation'],
    ['research.policyArtifactHash', 'research-policy'],
  ]);
  if (value.manifestHash && value.manifestHash !== '0'.repeat(64))
    edges.push(
      retentionEdge(
        value.manifestHash,
        value.knowledge
          ? 'knowledge-generation'
          : value.research
            ? 'research-policy'
            : 'project-manifest',
        'manifestHash',
      ),
    );
  return retentionResult(edges);
}
function contextManifestRetention(raw: unknown): UserRetentionResult {
  const value = closedObject(
    raw,
    manifestFields + ' omittedUserMessageIds',
    'user-context-manifest',
  );
  z.literal(1).parse(value.version);
  z.literal(USER_CONTEXT_POLICY).parse(value.policyVersion);
  const instructions = InstructionManifestSchema.parse(value.instructions);
  if (!Array.isArray(value.toolSourceRefs)) throw new Error('MISSING_CONTEXT_TOOL_SOURCES');
  if (!Array.isArray(value.sourceRefs)) throw new Error('MISSING_CONTEXT_MESSAGE_SOURCES');
  return combineRetention(
    retentionResult(referencedArtifacts(value, manifestReferences)),
    retentionResult(
      referencedArtifacts(instructions, [
        ['rootSources.*.artifactHash', 'opaque'],
        ['agentMd.sources.*.hash', 'opaque'],
        ['projectSources.*.artifactHash', 'opaque'],
        ['projectSources.*.manifestHash', 'project-manifest'],
        ['projectSources.*.revisionHash', 'workspace-revision'],
      ]),
    ),
    ...value.toolSourceRefs.map(toolSourceRetention),
  );
}
const taskPacketFields =
  'version taskId turnId turnOrdinal mode inputVersion contractVersion rootAuthority sessionGoal taskPlan projectInstructions skillCatalog skills projectSnapshotAccess workspaceAccess executionAccess objects procedures procedureProtocol taskMemory coordination availableCompositionReportSchema availableCoordinationProposalSchema projectMemory availableExperienceActionSchema availableMemoryUpdateSchema availableMemoryApplicationSchema availableMemoryFeedbackSchema availableProcedureProposalSchema memoryPolicy knowledgeAccess delegationProtocol mcpAccess availableReadingAnalysesSchema readingPolicy knowledgeSources knowledgeMaterials availableKnowledgeTargetSchema availableKnowledgeRecallSchema knowledgeDocumentProtocol researchAccess researchProtocol toolSurface toolSurfaceProtocol availableToolCallSchema availableProjectToolCallSchema availableWorkspaceToolCallSchema availableKnowledgeToolCallSchema availableResearchToolCallSchema reasoningAutoAdvisory requiredReasoningDisposition availableReasoningDispositionSchema reasoning reasoningHandoffs dialogueReports dialogueRequest ongoingDiscussion cluster availableClusterActionSchema historyPages stageHistory stageRecallPages sourceRecallPages projectToolObservations omittedToolObservations untrustedFrontierProposal collaboration strategyHandoff messages omittedAssistantMessages recalledMessageIds recalledToolRequestIds managedContext documentReadings activeDomains sourceAccess';
function taskPacketRetention(raw: unknown): UserRetentionResult {
  const value = closedObject(
    raw,
    taskPacketFields +
      ' paperWorkflow agentMd personalMemory userHistoryWindow historyDigest continuationPoint deliveryProgress requestedRead',
    'task-context-packet',
  );
  z.literal(1).parse(value.version);
  // The checklist carries paths and recorded states only. No field names an artifact.
  if (value.deliveryProgress !== undefined) FileCheckpointSchema.parse(value.deliveryProgress);
  if (value.requestedRead !== undefined) RequestedReadSchema.parse(value.requestedRead);
  const blocks =
    (
      value.managedContext as
        { blocks?: Array<{ kind?: string; artifactHash?: unknown }> } | undefined
    )?.blocks ?? [];
  return retentionResult([
    ...referencedArtifacts(value, [
      ['projectInstructions.*.artifactHash', 'opaque'],
      ['projectInstructions.*.manifestHash', 'project-manifest'],
      ['projectInstructions.*.revisionHash', 'workspace-revision'],
      ['skillCatalog.manifestHash', 'project-manifest'],
      ['skillCatalog.revisionHash', 'workspace-revision'],
      ['skillCatalog.items.*.artifactHash', 'opaque'],
      ['skills.catalog.*.sourceHash', 'opaque'],
      ['skills.active.card.sourceHash', 'opaque'],
      ['projectSnapshotAccess.manifestHash', 'project-manifest'],
      ['projectSnapshotAccess.capabilityManifestHash', 'capability-manifest'],
      ['workspaceAccess.revisionHash', 'workspace-revision'],
      ['workspaceAccess.reviewedRevisionHash', 'workspace-revision'],
      ['workspaceAccess.manifestHash', 'project-manifest'],
      ['workspaceAccess.baseManifestHash', 'project-manifest'],
      ['workspaceAccess.capabilityManifestHash', 'capability-manifest'],
      ['objects.refs.*.version', 'opaque'],
      ['requestedRead.sourceHash', 'opaque'],
      ['procedures.cards.*.version', 'procedure-definition'],
      ['procedures.receipts.*.version', 'procedure-definition'],
      ['procedures.receipts.*.codeHash', 'opaque'],
      ['taskMemory.entries.*.version', 'task-memory-version'],
      ['taskMemory.directory.*.version', 'task-memory-version'],
      ['taskMemory.dependencyOmissions.*.version', 'memory-source'],
      ['taskMemory.conditionOmissions.*.version', 'memory-source'],
      ['taskMemory.procedures.*.version', 'procedure-definition'],
      ['taskMemory.receipts.*.receipts.*.currentVersion', 'task-memory-version'],
      ['projectMemory.entries.*.version', 'experience-memory'],
      ['projectMemory.proposals.*.proposalHash', 'experience-memory'],
      ['projectMemory.sourceOriginals.*', 'opaque'],
      ['projectMemory.personal.entries.*.version', 'experience-memory'],
      ['projectMemory.receipts.*.*.proposalHash', 'experience-memory'],
      ['projectMemory.receipts.*.*.version', 'experience-memory'],
      ['projectMemory.receipts.*.*.currentVersion', 'experience-memory'],
      ['knowledgeAccess.generationHash', 'knowledge-generation'],
      ['knowledgeAccess.capabilityManifestHash', 'capability-manifest'],
      ['knowledgeSources.capabilityManifestHash', 'capability-manifest'],
      ['knowledgeMaterials.items.*.target.generationHash', 'knowledge-generation'],
      ['researchAccess.policyArtifactHash', 'research-policy'],
      ['researchAccess.dossier.artifactHash', 'research-dossier'],
      ['researchAccess.capabilityManifestHash', 'capability-manifest'],
      ['reasoningAutoAdvisory.reportArtifactHash', 'reasoning-report'],
      ['reasoningAutoAdvisory.candidateArtifactHash', 'model-output'],
      ['requiredReasoningDisposition.reportArtifactHash', 'reasoning-report'],
      ['reasoning.target.artifactHash', 'opaque'],
      ['reasoning.candidate.artifactHash', 'model-output'],
      ['reasoning.checks.*.artifactHash', 'reasoning-check' as UserFormat],
      ['reasoning.userMessages.*.artifactHash', 'opaque'],
      ['reasoning.execution.configArtifactHash', 'reasoning-execution-config'],
      ['reasoning.execution.candidate.artifactHash', 'model-output'],
      ['reasoning.execution.review.artifactHash', 'model-output'],
      ['reasoning.execution.initialCandidate.artifactHash', 'model-output'],
      ['reasoningHandoffs.*.reportArtifactHash', 'reasoning-report'],
      ['reasoningHandoffs.*.adoptionArtifactHash', 'reasoning-adoption'],
      ['dialogueReports.*.reportArtifactHash', 'reasoning-dialogue-report'],
      ['stageHistory.*.artifactHash', 'model-output'],
      ['stageHistory.*.stageArtifactHash', 'collaboration-stage'],
      ['stageRecallPages.*.source.artifactHash', 'model-output'],
      ['stageRecallPages.*.source.stageArtifactHash', 'collaboration-stage'],
      ['sourceRecallPages.*.artifactHash', 'opaque'],
      ['projectToolObservations.*.resultArtifactHash', 'user-tool-result'],
      ['projectToolObservations.*.receiptArtifactHash', 'user-tool-receipt'],
      ['projectToolObservations.*.knowledge.generationHash', 'knowledge-generation'],
      ['projectToolObservations.*.research.policyArtifactHash', 'research-policy'],
      ['projectToolObservations.*.revisionHash', 'workspace-revision'],
      ['projectToolObservations.*.resultRevisionHash', 'workspace-revision'],
      ['omittedToolObservations.*.artifactHash', 'user-tool-result'],
      ['omittedToolObservations.*.receiptArtifactHash', 'user-tool-receipt'],
      ['omittedToolObservations.*.knowledge.generationHash', 'knowledge-generation'],
      ['omittedToolObservations.*.research.policyArtifactHash', 'research-policy'],
      ['omittedToolObservations.*.navigation.sourceArtifactHash', 'user-tool-result'],
      ['collaboration.candidate.artifactHash', 'model-output'],
      ['collaboration.review.artifactHash', 'model-output'],
      ['strategyHandoff.artifactHash', 'user-handoff'],
      ['messages.*.artifactHash', 'opaque'],
      ['omittedAssistantMessages.*.artifactHash', 'opaque'],
      ['omittedAssistantMessages.*.navigation.sourceArtifactHash', 'opaque'],
      ['userHistoryWindow.entries.*.artifactHash', 'opaque'],
      ['historyDigest.entries.*.artifactHash', 'opaque'],
      ['managedContext.blocks.*.artifactHash', 'opaque'],
      ['managedContext.blocks.*.derivedFrom.*.artifactHash', 'opaque'],
      ['managedContext.blocks.*.document.generationHash', 'knowledge-generation'],
      ['managedContext.recovery.*.artifactHash', 'opaque'],
      ['managedContext.recovery.*.knowledge.generationHash', 'knowledge-generation'],
      ['documentReadings.*.artifactHash', 'context-reading-report'],
    ]),
    ...blocks
      .filter((row) => row.kind === 'document-report')
      .map((row, index) =>
        retentionEdge(
          row.artifactHash,
          'context-reading-report',
          `managedContext.documentReports[${index}].artifactHash`,
        ),
      ),
  ]);
}
export function userContextArtifactRetention(
  format: string,
  raw: unknown,
): UserRetentionResult | undefined {
  if (format === 'runtime-context-view') return runtimeContextViewRetention(raw);
  if (format !== 'user-context') return undefined;
  const value = closedObject(raw, 'prompt manifest packet', format);
  const prompt = z.string().parse(value.prompt);
  const manifest = value.manifest as Record<string, unknown>;
  const packet = value.packet as Record<string, unknown> | undefined;
  if (manifest?.dialogue) {
    const dialogue = z
      .strictObject({
        promptHash: z.string().regex(/^[a-f0-9]{64}$/),
        consumer: ReasoningConsumerSchema.optional(),
        dialogue: BilateralDialogueMarkerSchema,
        dialogueSources: z.array(z.string()),
        agentMd: AgentMdManifestSchema.optional(),
      })
      .parse(manifest);
    return retentionResult([
      ...referencedArtifacts(dialogue, [['agentMd.sources.*.hash', 'opaque']]),
      retentionEdge(
        dialogue.dialogue.snapshotHash,
        'reasoning-dialogue-history',
        'manifest.dialogue.snapshotHash',
      ),
    ]);
  }
  const match = prompt.match(
    /BEGIN_(TASK|CLUSTER|SCOPED_REASONING|CONTEXT)_PACKET\n([\s\S]*?)\nEND_\1_PACKET/,
  );
  // Embedding/vision auxiliary requests explicitly freeze empty metadata and carry image CAS in the model request.
  if (
    !match &&
    manifest &&
    Object.keys(manifest).length === 0 &&
    packet &&
    Object.keys(packet).length === 0
  )
    return retentionResult();
  if (!match) throw new Error('UNSUPPORTED_CONTEXT_PACKET_MARKER');
  if (match[1] !== 'TASK') return undefined; // Context-manager/local-reasoning packet owners validate their own domains.
  return combineRetention(
    contextManifestRetention(value.manifest),
    taskPacketRetention(packet ?? JSON.parse(match[2]!)),
  );
}
export function userContextRecordRetention(
  kind: string,
  id: string,
  raw: unknown,
): UserRetentionResult | undefined {
  if (kind === 'runtime-context-view')
    return applyUserRecordRule(kind, id, raw, {
      fields: USER_RECORD_FIELDS[kind]!,
      inspect: runtimeContextViewRetention,
    });
  if (kind === 'runtime-context-current')
    return applyUserRecordRule(kind, id, raw, {
      fields: USER_RECORD_FIELDS[kind]!,
      references: [['artifactHash', 'runtime-context-view']],
    });
  return undefined;
}
