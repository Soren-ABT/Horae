import { z } from 'zod';
import { FrontierSchema } from '../../contracts/src/index.js';
import { ClusterTaskPacketSchema } from '../../contracts/src/cluster.js';
import { InstructionManifestSchema } from '../../contracts/src/instructions.js';
import { KnowledgeBindingSchema } from '../../contracts/src/knowledge.js';
import { ObjectRefSchema } from '../../contracts/src/objects.js';
import {
  closedObject,
  combineRetention,
  referencedArtifacts,
  type UserRetentionResult,
} from './retention-user-common.js';
import { knowledgeBindingRetention } from './retention-user-knowledge.js';
import { CLUSTER_TEXT_MESSAGE_TYPES } from './retention-execution-cluster-messages.js';
import { clusterArtifactRetentionPolicy } from './retention-execution-cluster.js';
import { Count, Hash, Id, refs, result } from './retention-execution-types.js';

// These are the three packet builders in ClusterTurnContext plus managed-context additions.
const packetFields =
  'taskId planId scopeId scopeEpoch inputVersion contractVersion authorizationVersion rootAuthority userSupplements userHistoryWindow projectInstructions local frontier coordination availableCoordinationProposalSchema availableCompositionReportSchema packetHash taskMemory projectMemory procedures availableExperienceActionSchema availableMemoryUpdateSchema availableMemoryApplicationSchema availableMemoryFeedbackSchema availableProcedureProposalSchema memoryLearningPolicy availableReadingAnalysesSchema readingPolicy localHistory objects evidenceViews reasoningHandoffs dialogueReports dialogueRequest handoff executorContract routeDecisionId reviewOf reasoningRequest allowedTools toolSurface toolSurfaceProtocol knowledgeBindings knowledgeMaterials knowledgeRecall availableToolCallSchema availableClusterActionSchema writePaths workspaceRevisionHash executionAccess dependencies messages messagesHaveMore toolResults artifacts managedContext';
const requiredPacketFields =
  'taskId planId scopeId scopeEpoch inputVersion contractVersion authorizationVersion rootAuthority userSupplements projectInstructions local frontier taskMemory projectMemory localHistory objects reasoningHandoffs allowedTools availableToolCallSchema availableClusterActionSchema writePaths workspaceRevisionHash executionAccess dependencies messages messagesHaveMore toolResults artifacts';
const sharedReferences = [
  ['localHistory.retiredTools.*.artifactHash', 'user-tool-result'],
  ['userHistoryWindow.entries.*.artifactHash', 'opaque'],
  ['projectInstructions.*.artifactHash', 'opaque'],
  ['projectInstructions.*.manifestHash', 'project-manifest'],
  ['projectInstructions.*.revisionHash', 'workspace-revision'],
  ['taskMemory.entries.*.version', 'task-memory-version'],
  ['taskMemory.directory.*.version', 'task-memory-version'],
  ['taskMemory.notices.*.version', 'task-memory-version'],
  ['taskMemory.procedures.*.version', 'procedure-definition'],
  ['taskMemory.receipts.*.receipts.*.currentVersion', 'task-memory-version'],
  ['taskMemory.dependencyOmissions.*.version', 'memory-source'],
  ['taskMemory.conditionOmissions.*.version', 'memory-source'],
  ['projectMemory.entries.*.version', 'experience-memory'],
  ['projectMemory.proposals.*.proposalHash', 'experience-memory'],
  ['projectMemory.sourceOriginals.*', 'opaque'],
  ['projectMemory.personal.entries.*.version', 'experience-memory'],
  ['projectMemory.notices.*.version', 'experience-memory'],
  ['projectMemory.receipts.*.*.proposalHash', 'experience-memory'],
  ['projectMemory.receipts.*.*.version', 'experience-memory'],
  ['projectMemory.receipts.*.*.currentVersion', 'experience-memory'],
  ['procedures.cards.*.version', 'procedure-definition'],
  ['procedures.receipts.*.version', 'procedure-definition'],
  ['procedures.receipts.*.codeHash', 'opaque'],
  ['objects.refs.*.version', 'opaque'],
  ['reasoningHandoffs.*.reportArtifactHash', 'reasoning-report'],
  ['reasoningHandoffs.*.adoptionArtifactHash', 'reasoning-adoption'],
  ['dialogueReports.*.reportArtifactHash', 'reasoning-dialogue-report'],
  ['reviewOf.artifactHash', 'model-output'],
  ['evidenceViews.*.viewHash', 'evidence-view'],
  ['evidenceViews.*.dossier.artifactHash', 'research-dossier'],
  ['knowledgeBindings.*.generationHash', 'knowledge-generation'],
  ['knowledgeMaterials.items.*.target.generationHash', 'knowledge-generation'],
  ['localHistory.sourceRecallPages.*.artifactHash', 'opaque'],
  ['localHistory.messages.entries.*.artifactHash', 'opaque'],
  ['localHistory.tools.entries.*.artifactHash', 'user-tool-result'],
  ['localHistory.stages.entries.*.artifactHash', 'model-output'],
  ['localHistory.recalledMessages.*.artifactHash', 'opaque'],
  ['localHistory.recalledTools.*.artifactHash', 'user-tool-result'],
  ['localHistory.recalledStages.*.artifactHash', 'model-output'],
  ['workspaceRevisionHash', 'workspace-revision'],
  ['dependencies.*.selectedObject.artifactHash', 'model-output'],
  ['dependencies.*.selectedObject.workspaceRevisionHash', 'workspace-revision'],
  ['dependencies.*.candidate.artifactHash', 'model-output'],
  ['dependencies.*.candidate.workspaceRevisionHash', 'workspace-revision'],
  ['dependencies.*.objectRefs.*.version', 'opaque'],
  ['artifacts.*.hash', 'opaque'],
  ['toolResults.*.receiptArtifactHash', 'user-tool-receipt'],
  ['toolResults.*.knowledge.generationHash', 'knowledge-generation'],
  ['managedContext.blocks.*.artifactHash', 'opaque'],
  ['managedContext.blocks.*.derivedFrom.*.artifactHash', 'opaque'],
  ['managedContext.blocks.*.document.generationHash', 'knowledge-generation'],
  ['managedContext.recovery.*.artifactHash', 'opaque'],
  ['managedContext.recovery.*.knowledge.generationHash', 'knowledge-generation'],
  ['packetHash', 'cluster-packet'],
  ['coordination.plan.version', 'work-plan'],
  ['coordination.plan.inputs.*.artifactHash', 'opaque'],
  ['coordination.plan.works.*.inputVersions.*.artifactHash', 'opaque'],
  ['coordination.plan.premises.*.witnessHashes.*', 'opaque'],
  ['coordination.plan.composition.*.checkerHash', 'opaque'],
  ['coordination.plan.objective.checkerHash', 'opaque'],
  ['coordination.actionChoices.procedureVersions.*', 'procedure-definition'],
  ['coordination.checks.*.reportHash', 'composition-report'],
  ['coordination.decisions.*.planVersion', 'work-plan'],
  ['coordination.decisions.*.choiceContext.hash', 'work-actions'],
  ['coordination.decisions.*.toolResults.*.resultHash', 'user-tool-result'],
  ['coordination.decisions.*.toolResults.*.receiptHash', 'user-tool-receipt'],
  ['coordination.decisions.*.observationHashes.*', 'opaque'],
  ['coordination.decisions.*.newObservationHashes.*', 'opaque'],
  ['coordination.decisions.*.finalDelivery.*.outputHash', 'model-output'],
  ['coordination.comparisons.*.prediction.artifactHash', 'comparison-prediction'],
  ['coordination.comparisons.*.results.*.artifactHash', 'comparison-result'],
  ['coordination.comparisons.*.confirmations.*.receiptHash', 'evaluation-trial-receipt'],
] as const;
function manifestRetention(raw: unknown) {
  const value = closedObject(
    raw,
    'instructions userSupplementSourceRefs knowledgeBindings promptHash byteLength contextJobId omittedManagedBlockIds contextBudget',
    'cluster-context-manifest',
  );
  const instructions = InstructionManifestSchema.parse(value.instructions);
  z.array(z.strictObject({ id: Id, artifactHash: Hash })).parse(value.userSupplementSourceRefs);
  if (value.knowledgeBindings) z.array(KnowledgeBindingSchema).parse(value.knowledgeBindings);
  return result(
    referencedArtifacts({ ...value, instructions }, [
      ['userSupplementSourceRefs.*.artifactHash', 'opaque'],
      ['knowledgeBindings.*.generationHash', 'knowledge-generation'],
      ['instructions.rootSources.*.artifactHash', 'opaque'],
      ['instructions.agentMd.sources.*.hash', 'opaque'],
      ['instructions.projectSources.*.artifactHash', 'opaque'],
      ['instructions.projectSources.*.manifestHash', 'project-manifest'],
      ['instructions.projectSources.*.revisionHash', 'workspace-revision'],
    ]),
  );
}
function packetRetention(raw: unknown): UserRetentionResult {
  const value = closedObject(raw, packetFields + ' agentMd', 'cluster-context-packet');
  for (const field of requiredPacketFields.split(' '))
    if (!(field in value)) throw new Error('MISSING_CLUSTER_CONTEXT_FIELD:' + field);
  z.strictObject({
    taskId: Id,
    planId: Id,
    scopeId: Id,
    scopeEpoch: Count,
    inputVersion: Count,
    contractVersion: Count,
    authorizationVersion: Count,
  }).parse(
    Object.fromEntries(
      [
        'taskId',
        'planId',
        'scopeId',
        'scopeEpoch',
        'inputVersion',
        'contractVersion',
        'authorizationVersion',
      ].map((key) => [key, value[key]]),
    ),
  );
  FrontierSchema.nullable().parse(value.frontier);
  const local = closedObject(
    value.local,
    Object.keys(ClusterTaskPacketSchema.shape).join(' ') + ' authority',
    'cluster-local-packet',
  );
  const { authority, ...packet } = local;
  z.literal('untrusted-dispatch-brief-below-root').parse(authority);
  const children: UserRetentionResult[] = [
    clusterArtifactRetentionPolicy('cluster-packet', packet)!,
  ];
  if (value.handoff)
    children.push(clusterArtifactRetentionPolicy('cluster-checkpoint', value.handoff)!);
  const objects = closedObject(value.objects, 'refs protocol', 'cluster-context-objects');
  z.array(ObjectRefSchema).parse(objects.refs);
  const tools = z
    .array(
      z.strictObject({
        artifactHash: Hash,
        result: z.unknown(),
        requestId: Id.optional(),
        receiptArtifactHash: Hash.optional(),
        call: z.strictObject({ name: z.string(), arguments: z.unknown() }).optional(),
        knowledge: z.unknown().optional(),
      }),
    )
    .parse(value.toolResults);
  children.push(
    ...tools.map((tool, index) =>
      tool.call
        ? result(
            refs(
              tool.artifactHash,
              `scope-tool-result:${tool.call.name}`,
              `toolResults[${index}].artifactHash`,
            ),
          )
        : result(refs(tool.artifactHash, 'user-tool-result', `toolResults[${index}].artifactHash`)),
    ),
  );
  if (value.knowledgeBindings)
    children.push(
      ...z
        .array(
          KnowledgeBindingSchema.omit({ documentIds: true }).extend({
            documentScopeHash: Hash.optional(),
            documentCount: Count.optional(),
          }),
        )
        .parse(value.knowledgeBindings)
        .map((binding, index) => knowledgeBindingRetention(binding, `knowledgeBindings[${index}]`)),
    );
  const messages = z
    .array(z.object({ type: z.string(), artifactHash: Hash }))
    .parse(value.messages);
  children.push(
    ...messages.map((message, index) =>
      result(
        refs(
          message.artifactHash,
          CLUSTER_TEXT_MESSAGE_TYPES.has(message.type)
            ? 'opaque'
            : `cluster-message:${message.type}`,
          `messages[${index}].artifactHash`,
        ),
      ),
    ),
  );
  return combineRetention(result(referencedArtifacts(value, sharedReferences)), ...children);
}
export function clusterContextArtifactRetentionPolicy(format: string, raw: unknown) {
  if (format !== 'user-context') return undefined;
  const value = closedObject(raw, 'prompt manifest packet', 'cluster-user-context');
  const prompt = z.string().parse(value.prompt),
    match = prompt.match(/BEGIN_CLUSTER_PACKET\n([\s\S]*?)\nEND_CLUSTER_PACKET/);
  if (!match) return undefined;
  // The compiler can narrow the rendered packet; retain both frozen projections explicitly.
  return combineRetention(
    manifestRetention(value.manifest),
    packetRetention(JSON.parse(match[1]!)),
    value.packet ? packetRetention(value.packet) : undefined,
  );
}
