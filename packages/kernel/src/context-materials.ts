import { createHash } from 'node:crypto';
import { AGENT_MD_GUIDANCE, buildInstructionTemplate } from './root-instructions.js';
import { agentMdPacket } from './agent-md-packet.js';
import { validatedAgentMdSelection } from './agent-md-selection-cache.js';
import { PROJECT_INSTRUCTION_BYTES } from './project-instructions.js';
import { DirectedReviewSchema } from '../../contracts/src/collaboration.js';
import { z } from 'zod';
import { type KnowledgeBinding } from '../../contracts/src/knowledge.js';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import { SourceSchema, type ContextInput } from './context-source-schema.js';
import { validateReasoningHistory } from './reasoning-history-window.js';
import { DEFAULT_USER_CONTEXT_BYTES, type UserContextSource } from './user-context-types.js';
import { hash, bindingWithin } from './context-provenance.js';

function validateKnowledge(
  input: ContextInput,
  knowledgeBindings: KnowledgeBinding[],
  knowledgeAuthorization: number | undefined,
  knowledgeTools: string[],
): void {
  if (
    (input.knowledgeBindings !== undefined) !== (input.knowledgeSources !== undefined) ||
    new Set(knowledgeBindings.map((binding) => binding.collectionId + ':' + binding.generationHash))
      .size !== knowledgeBindings.length ||
    (input.knowledgeSources &&
      ((!knowledgeBindings.length && knowledgeTools.length) ||
        (input.reasoning &&
          input.reasoning.authorizationVersion !== input.knowledgeSources.authorizationVersion) ||
        (input.knowledge?.state === 'ACTIVE' &&
          (input.knowledge.authorizationVersion !== input.knowledgeSources.authorizationVersion ||
            !knowledgeBindings.some((binding) => bindingWithin(input.knowledge!, binding))))))
  )
    throw new HoraeError(
      'CONTEXT_REFERENCE_INVALID',
      'Knowledge directory and frozen scopes must agree',
    );
  if (input.knowledgeMaterials) {
    const page = input.knowledgeMaterials;
    if (
      !input.knowledgeSources ||
      page.taskId !== input.taskId ||
      page.authorizationVersion !== knowledgeAuthorization ||
      page.offset + page.items.length > page.total ||
      (page.nextOffset !== null && page.nextOffset !== page.offset + page.items.length) ||
      (page.nextOffset === null) !== (page.offset + page.items.length === page.total) ||
      page.items.some(
        (row) =>
          !knowledgeBindings.some(
            (binding) =>
              binding.collectionId === row.target.collectionId &&
              binding.generationHash === row.target.generationHash &&
              (row.kind === 'LIBRARY'
                ? binding.documentIds === undefined &&
                  row.summary.id === row.target.collectionId &&
                  row.summary.generationHash === row.target.generationHash
                : binding.documentIds === undefined ||
                  binding.documentIds.includes(row.documentId)),
          ),
      )
    )
      throw new HoraeError(
        'CONTEXT_REFERENCE_INVALID',
        'Knowledge material page is outside the current frozen document scope',
      );
  }
}

function validateResearchFrame(input: ContextInput, autoFrame: boolean): void {
  if (
    input.research &&
    (input.research.taskId !== input.taskId ||
      input.research.inputVersion !== input.inputVersion ||
      input.research.contractVersion !== input.contractVersion ||
      input.reasoning ||
      input.collaboration?.phase === 'REVIEW' ||
      (input.research.state !== 'ACTIVE' && input.research.allowedTools.length))
  )
    throw new HoraeError(
      'RESEARCH_CONTEXT_INVALID',
      'Research access must be current root input and unavailable inside local reasoning or reviewer frames',
    );
  if (
    autoFrame &&
    (input.reasoning!.checks.length ||
      input.knowledgeSources ||
      input.knowledgeMaterials ||
      input.knowledgeBindings ||
      [input.project, input.workspace, input.knowledge].some(
        (scope) => scope?.state === 'ACTIVE' && scope.allowedTools?.length,
      ))
  )
    throw new HoraeError(
      'REASONING_CONTEXT_INVALID',
      'AUTO diagnostic frames cannot advertise tools or check receipts',
    );
}

function validateAutoAdvisory(
  input: ContextInput,
  autoAdvisory: ContextInput['reasoningAutoAdvisory'],
): void {
  if (
    autoAdvisory &&
    (autoAdvisory.taskId !== input.taskId ||
      autoAdvisory.inputVersion !== input.inputVersion ||
      autoAdvisory.contractVersion !== input.contractVersion ||
      input.reasoning ||
      input.collaboration ||
      input.cluster ||
      hash(autoAdvisory.reportContent) !== autoAdvisory.reportArtifactHash ||
      hash(autoAdvisory.candidateContent) !== autoAdvisory.candidateArtifactHash)
  )
    throw new HoraeError(
      'REASONING_CONTEXT_INVALID',
      'AUTO advisory source, current root versions or complete artifact content disagree',
    );
}

function validateReasoning(input: ContextInput): void {
  if (input.reasoning) {
    const frame = input.reasoning;
    if (
      frame.taskId !== input.taskId ||
      frame.inputVersion !== input.inputVersion ||
      frame.contractVersion !== input.contractVersion ||
      input.collaboration ||
      input.cluster ||
      (input.workspace?.state === 'ACTIVE' &&
        input.workspace.allowedTools?.some((name) =>
          ['workspace.edit', 'workspace.run'].includes(name),
        ))
    )
      throw new HoraeError(
        'REASONING_CONTEXT_INVALID',
        'Reasoning frame ownership, versions or read-only stage projection disagree',
      );
    if (
      (frame.target.kind === 'ROOT'
        ? frame.targetContent !== null
        : frame.targetContent === null ||
          hash(frame.targetContent) !== frame.target.artifactHash) ||
      (frame.candidate && hash(frame.candidate.content) !== frame.candidate.artifactHash) ||
      new Set(frame.checks.map((check) => check.id)).size !== frame.checks.length ||
      new Set(frame.userMessages.map((message) => message.id)).size !== frame.userMessages.length ||
      frame.userMessages.some((message) => hash(message.text) !== message.artifactHash)
    )
      throw new HoraeError(
        'REASONING_CONTEXT_INVALID',
        'Reasoning target, candidate content, local answer or check identity is invalid',
      );
    validateReasoningHistory(frame);
    const execution = frame.execution;
    const localStages = frame.localStageHistory ?? [];
    const localPages = frame.localStageRecallPages ?? [];
    const roleForPhase = {
      SOLVE: 'SOLVER',
      CRITIQUE: 'CRITIC',
      SYNTHESIZE: 'SYNTHESIS',
    } as const;
    if (
      ((localStages.length || localPages.length) && frame.origin !== 'MANUAL') ||
      new Set(localStages.map((stage) => stage.stageId)).size !== localStages.length ||
      new Set(localStages.map((stage) => stage.turnId)).size !== localStages.length ||
      new Set(localStages.map((stage) => stage.ordinal)).size !== localStages.length ||
      localStages.some(
        (stage) =>
          stage.epoch > frame.epoch ||
          ('executionKind' in stage
            ? !!execution
            : !execution ||
              stage.role !== roleForPhase[stage.phase] ||
              (stage.phase === 'SOLVE' && stage.round !== 1) ||
              stage.round > execution.rounds),
      ) ||
      new Set(localPages.map((page) => page.stageId + ':' + page.offsetBytes)).size !==
        localPages.length ||
      localPages.reduce((sum, page) => sum + Buffer.byteLength(page.content), 0) > 49152
    )
      throw new HoraeError(
        'REASONING_CONTEXT_INVALID',
        'Local stage history identity, role, source epoch or aggregate recall bound is invalid',
      );
    for (const page of localPages) {
      const stage = localStages.find((stage) => stage.stageId === page.stageId);
      if (
        !stage ||
        stage.turnId !== page.turnId ||
        stage.artifactHash !== page.artifactHash ||
        hash(page.content) !== page.contentHash ||
        Buffer.byteLength(page.content) > 16384 ||
        page.endOffsetBytes - page.offsetBytes !== Buffer.byteLength(page.content) ||
        page.endOffsetBytes <= page.offsetBytes ||
        page.endOffsetBytes > page.totalBytes ||
        page.nextOffsetBytes !==
          (page.endOffsetBytes < page.totalBytes ? page.endOffsetBytes : null) ||
        page.complete !== (page.offsetBytes === 0 && page.endOffsetBytes === page.totalBytes) ||
        (page.complete && hash(page.content) !== page.artifactHash)
      )
        throw new HoraeError(
          'REASONING_CONTEXT_INVALID',
          'Local stage recall page differs from its registered source, full hash or UTF-8 range',
        );
    }
    if (execution) {
      const expectedRole = roleForPhase[execution.phase];
      if (
        frame.origin !== 'MANUAL' ||
        execution.role !== expectedRole ||
        execution.round > execution.rounds ||
        (execution.phase === 'SOLVE'
          ? execution.round !== 1 ||
            execution.candidate !== null ||
            execution.review !== null ||
            execution.initialCandidate !== null
          : !execution.candidate ||
            !execution.initialCandidate ||
            (execution.phase === 'CRITIQUE' ? execution.review !== null : !execution.review)) ||
        [execution.candidate, execution.review, execution.initialCandidate].some(
          (ref) => ref && hash(ref.content) !== ref.artifactHash,
        ) ||
        (execution.phase !== 'SOLVE' &&
          execution.round === 1 &&
          (execution.candidate?.turnId !== execution.initialCandidate?.turnId ||
            execution.candidate?.artifactHash !== execution.initialCandidate?.artifactHash))
      )
        throw new HoraeError(
          'REASONING_CONTEXT_INVALID',
          'Local execution role, round, required artifacts or full source hashes disagree',
        );
      if (execution.review) {
        try {
          const review = z
            .object({ kind: z.literal('review'), review: DirectedReviewSchema })
            .parse(JSON.parse(execution.review.content)).review;
          if (
            review.candidateTurnId !== execution.candidate!.turnId ||
            review.candidateArtifactHash !== execution.candidate!.artifactHash
          )
            throw new Error('Wrong candidate identity');
        } catch {
          throw new HoraeError(
            'REASONING_CONTEXT_INVALID',
            'Local critique is not a directed review of the exact current candidate',
          );
        }
      }
    }
  }
}

function validateHandoffs(
  input: ContextInput,
  handoffs: NonNullable<ContextInput['reasoningHandoffs']>,
): void {
  if (
    new Set(handoffs.map((handoff) => handoff.handoffId)).size !== handoffs.length ||
    new Set(handoffs.map((handoff) => handoff.adoptionId)).size !== handoffs.length ||
    handoffs.some(
      (handoff) =>
        handoff.inputVersion !== input.inputVersion ||
        handoff.contractVersion !== input.contractVersion ||
        hash(handoff.reportContent) !== handoff.reportArtifactHash,
    )
  )
    throw new HoraeError(
      'REASONING_CONTEXT_INVALID',
      'Reasoning handoff versions, report content or adoption identity is invalid',
    );
}

function validateCollaboration(input: ContextInput): void {
  if (input.collaboration) {
    const c = input.collaboration;
    if (
      c.inputVersion !== input.inputVersion ||
      c.contractVersion !== input.contractVersion ||
      c.round > c.rounds ||
      (c.phase === 'REVIEW' && !c.candidate) ||
      (c.phase === 'REVISE' && (!c.candidate || !c.review))
    )
      throw new HoraeError(
        'COLLABORATION_CONTEXT_INVALID',
        'Collaboration phase or versions do not match required work',
      );
    for (const reference of [c.candidate, c.review])
      if (
        reference &&
        createHash('sha256').update(reference.content).digest('hex') !== reference.artifactHash
      )
        throw new HoraeError(
          'COLLABORATION_CONTEXT_INVALID',
          'Required collaboration artifact content differs from its hash',
        );
  }
  if (
    input.handoff &&
    (input.handoff.contractVersion > input.contractVersion || input.handoff.toMode !== input.mode)
  )
    throw new HoraeError(
      'CONTEXT_REFERENCE_INVALID',
      'Handoff does not match the current strategy',
    );
  if (input.executionAccess && input.executionAccess.taskId !== input.taskId)
    throw new HoraeError('CONTEXT_REFERENCE_INVALID', 'Execution grant belongs to another task');
  if (input.knowledge && input.knowledge.taskId !== input.taskId)
    throw new HoraeError('CONTEXT_REFERENCE_INVALID', 'Knowledge grant belongs to another task');
}

function validateProjectInstructions(
  input: ContextInput,
  workspaceTools: NonNullable<NonNullable<ContextInput['workspace']>['allowedTools']>,
  projectInstructions: NonNullable<ContextInput['projectInstructions']>,
): void {
  if (
    projectInstructions.reduce((sum, item) => sum + Buffer.byteLength(item.content), 0) >
    PROJECT_INSTRUCTION_BYTES
  )
    throw new HoraeError(
      'PROJECT_INSTRUCTIONS_LIMIT',
      'Project instructions exceed their bounded allocation',
    );
  const directories = new Set<string>();
  for (const instruction of projectInstructions) {
    const slash = instruction.path.lastIndexOf('/'),
      directory = slash < 0 ? '' : instruction.path.slice(0, slash),
      name = instruction.path.slice(slash + 1);
    const scope = instruction.source === 'working-copy' ? input.workspace : input.project;
    const allowed: ReadonlyArray<string> =
      instruction.source === 'working-copy' ? workspaceTools : (input.project?.allowedTools ?? []);
    if (
      !scope ||
      scope.state !== 'ACTIVE' ||
      !allowed.includes(
        instruction.source === 'working-copy' ? 'workspace.read' : 'project.read',
      ) ||
      scope.snapshotId !== instruction.snapshotId ||
      scope.manifestHash !== instruction.manifestHash ||
      scope.authorizationVersion !== instruction.authorizationVersion ||
      (instruction.source === 'working-copy' &&
        input.workspace?.revisionHash !== instruction.revisionHash) ||
      instruction.scopeDirectory !== directory ||
      !['AGENTS.md', 'AGENTS.override.md'].includes(name) ||
      directories.has(directory) ||
      hash(instruction.content) !== instruction.artifactHash
    )
      throw new HoraeError(
        'PROJECT_INSTRUCTIONS_INVALID',
        'Project instruction scope, authorization or content differs from its source',
      );
    directories.add(directory);
  }
}
/** Detach and authenticate material identities before allocating any optional history. */
export function prepareContext(
  source: UserContextSource,
  selectedAgentMd?: UserContextSource['agentMd'],
  compactText = false,
) {
  const input = SourceSchema.parse(JSON.parse(canonicalJson(source)));
  if (selectedAgentMd) {
    if (input.agentMd) throw new HoraeError('CONTEXT_REFERENCE_INVALID', 'AgentMD supplied twice');
    input.agentMd = validatedAgentMdSelection(selectedAgentMd);
  }
  const autoFrame = input.reasoning?.origin === 'AUTO';
  const knowledgeBindings =
    input.knowledgeBindings ?? (input.knowledge?.state === 'ACTIVE' ? [input.knowledge] : []);
  const knowledgeAuthorization =
    input.knowledgeSources?.authorizationVersion ?? input.knowledge?.authorizationVersion;
  const knowledgeTools =
    input.knowledgeSources?.allowedTools ??
    (input.knowledge?.state === 'ACTIVE' ? (input.knowledge.allowedTools ?? []) : []);
  validateKnowledge(input, knowledgeBindings, knowledgeAuthorization, knowledgeTools);
  validateResearchFrame(input, autoFrame);
  const autoAdvisory = input.reasoningAutoAdvisory;
  validateAutoAdvisory(input, autoAdvisory);
  validateReasoning(input);
  const handoffs = input.reasoningHandoffs ?? [];
  validateHandoffs(input, handoffs);
  validateCollaboration(input);
  const ultraCommander =
    !!input.cluster &&
    typeof input.cluster === 'object' &&
    'resourcePolicy' in input.cluster &&
    (input.cluster as { resourcePolicy?: { version?: number } }).resourcePolicy?.version === 2;
  const workspaceTools = (input.workspace?.allowedTools ?? []).filter(
    (name) =>
      !(ultraCommander && ['workspace.edit', 'workspace.run'].includes(name)) &&
      (!['workspace.run', 'workspace.log'].includes(name) ||
        (input.executionAccess?.state === 'ACTIVE' &&
          input.workspace?.state === 'ACTIVE' &&
          input.executionAccess.authorizationVersion === input.workspace.authorizationVersion)),
  );
  const projectInstructions = input.projectInstructions ?? [];
  validateProjectInstructions(input, workspaceTools, projectInstructions);
  const needsExecutionProtocol =
    workspaceTools.some((name) => ['workspace.run', 'workspace.log'].includes(name)) ||
    (input.toolResults ?? []).some((result) =>
      ['workspace.run', 'workspace.log'].includes(result.name),
    );
  const needsKnowledgeProtocol =
    !!input.knowledge ||
    !!input.knowledgeSources ||
    (input.toolResults ?? []).some((result) => !!result.knowledge);
  const tools = [
    ...(input.project?.state === 'ACTIVE' ? (input.project.allowedTools ?? []) : []),
    ...(input.workspace?.state === 'ACTIVE' ? workspaceTools : []),
    ...knowledgeTools,
    ...(input.research?.state === 'ACTIVE' ? input.research.allowedTools : []),
    ...(input.objects?.allowedTools ?? []),
    ...(input.webSearch ? ['net.search'] : []),
    ...(input.mcp?.allowedTools ?? []),
  ];
  const template = buildInstructionTemplate({
    compactText,
    ...(input.checkDelivery && { checkDelivery: true }),
    ...(input.deliveryProgress && { fileTargets: true }),
    ...(input.requestedRead && { requestedRead: true }),
    ...(input.toolRecovery && { toolRecovery: input.toolRecovery }),
    ...(input.deliveryGuide && { deliveryGuide: input.deliveryGuide }),
    mode: input.mode,
    ...(input.agentMd ? { modeGuide: AGENT_MD_GUIDANCE } : {}),
    tools: [
      ...new Set([
        ...tools,
        ...(needsExecutionProtocol ? ['workspace.log'] : []),
        ...(needsKnowledgeProtocol ? ['knowledge.read'] : []),
      ]),
    ],
    stages: !!input.stageHistory?.length,
    cluster: !!input.cluster,
    ultraCommander,
    requestReasoning: ultraCommander && input.allowLegacyReasoningRequest !== false,
    repository:
      projectInstructions.length > 0 ||
      !!input.skillCatalog?.items.length ||
      !!input.skills?.catalog.length,
    reasoning: !!input.reasoning,
    reasoningSingle: !!input.reasoning?.singlePass,
    reasoningHandoffs: handoffs.length > 0,
    dialogueReports: !!input.dialogueReports?.length,
    unreadDialogueInputs: !!input.dialogueReports?.some((r) => r.page?.unreadInputIds?.length),
    dialogueRequest: !!input.dialogueRequest,
    dialogueRequestDeclined: !!input.dialogueRequest?.lastDeclined,
    ongoingDiscussion: !!input.ongoingDiscussion,
    reasoningAuto: autoFrame,
    reasoningAutoAdvisory: !!autoAdvisory,
  });
  const maxBytes = input.maxBytes ?? DEFAULT_USER_CONTEXT_BYTES;
  return {
    input,
    compactText,
    agentMd: input.agentMd ? agentMdPacket(input.agentMd) : undefined,
    autoFrame,
    knowledgeBindings,
    knowledgeAuthorization,
    knowledgeTools,
    autoAdvisory,
    handoffs,
    ultraCommander,
    workspaceTools,
    projectInstructions,
    template,
    maxBytes,
  };
}
export type ContextMaterial = ReturnType<typeof prepareContext>;
