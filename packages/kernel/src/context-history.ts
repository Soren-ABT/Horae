import { isObjectTool } from '../../contracts/src/objects.js';
import { type ContextNavigationCard } from './context-navigation.js';
import { ResearchToolResultSchema } from '../../contracts/src/research-tool.js';
import { type KnowledgeBinding } from '../../contracts/src/knowledge.js';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import type { ContextInput } from './context-source-schema.js';
import type { ContextMaterial } from './context-materials.js';
import { hash, bindingWithin, sameResearchBinding } from './context-provenance.js';

function prepareMessages(input: ContextInput) {
  const messages = input.messages.toSorted((a, b) => a.sequence - b.sequence);
  const ids = new Set<string>();
  const sequences = new Set<number>();
  for (const message of messages) {
    if (ids.has(message.id) || sequences.has(message.sequence))
      throw new HoraeError(
        'CONTEXT_REFERENCE_INVALID',
        'Message identity or sequence is duplicated',
      );
    if (
      message.inputVersion > input.inputVersion ||
      message.contractVersion > input.contractVersion
    )
      throw new HoraeError(
        'CONTEXT_REFERENCE_INVALID',
        'A message belongs to a future task version',
      );
    ids.add(message.id);
    sequences.add(message.sequence);
  }
  for (const list of [input.root.hardConstraints, input.root.acceptanceCriteria]) {
    if (new Set(list.map((entry) => entry.id)).size !== list.length)
      throw new HoraeError('CONTEXT_REFERENCE_INVALID', 'Root obligation IDs are duplicated');
  }
  const recalled = [...new Set(input.recallMessageIds ?? [])];
  if (recalled.some((id) => !ids.has(id)))
    throw new HoraeError(
      'CONTEXT_REFERENCE_INVALID',
      'Recall must reference an existing message in this task',
    );
  if (input.frontier?.sourceMessageId && !ids.has(input.frontier.sourceMessageId))
    throw new HoraeError('CONTEXT_REFERENCE_INVALID', 'Frontier source is not a task message');
  return { messages, recalled };
}
function validateToolResults(
  input: ContextInput,
  knowledgeBindings: KnowledgeBinding[],
  knowledgeAuthorization: number | undefined,
) {
  const toolResults = input.toolResults ?? [];
  const toolIds = new Set<string>();
  const currentToolIds = new Set<string>();
  for (const result of toolResults) {
    if (
      toolIds.has(result.requestId) ||
      result.inputVersion > input.inputVersion ||
      result.contractVersion > input.contractVersion
    )
      throw new HoraeError(
        'CONTEXT_REFERENCE_INVALID',
        'Tool observation identity or version is invalid',
      );
    toolIds.add(result.requestId);
    const isWorkspace = result.name.startsWith('workspace.');
    const isBrowser = result.name === 'browser.control';
    const isDelegate = result.name === 'agent.delegate';
    const isObject = isObjectTool(result.name);
    const isKnowledge = result.name.startsWith('knowledge.');
    const isResearch = result.name.startsWith('research.');
    if (isResearch !== !!result.research)
      throw new HoraeError(
        'RESEARCH_CONTEXT_INVALID',
        'Research observation binding is missing or attached to a different tool kind',
      );
    if (isResearch) {
      const scope = input.research;
      const parsed = ResearchToolResultSchema.safeParse(
        (() => {
          try {
            return JSON.parse(result.content) as unknown;
          } catch {
            return null;
          }
        })(),
      );
      if (
        !scope ||
        scope.state !== 'ACTIVE' ||
        result.inputVersion !== input.inputVersion ||
        result.contractVersion !== input.contractVersion ||
        result.authorizationVersion !== scope.authorizationVersion ||
        result.snapshotId !== input.taskId ||
        result.manifestHash !== scope.policyArtifactHash ||
        result.research!.policyRevision !== scope.policyRevision ||
        result.research!.policyArtifactHash !== scope.policyArtifactHash ||
        !parsed.success ||
        parsed.data.taskId !== input.taskId ||
        parsed.data.status !== result.status ||
        !sameResearchBinding(parsed.data.research, scope) ||
        hash(result.content) !== result.resultArtifactHash
      )
        throw new HoraeError(
          'RESEARCH_CONTEXT_INVALID',
          'Research observation is not an exact complete result under the current root policy and authorization',
        );
    }
    if (
      isKnowledge !== !!result.knowledge ||
      (result.knowledge &&
        (result.snapshotId !== result.knowledge.collectionId ||
          result.manifestHash !== result.knowledge.generationHash))
    )
      throw new HoraeError(
        'CONTEXT_REFERENCE_INVALID',
        'Knowledge tool identity or generation disagrees',
      );
    if (
      isWorkspace
        ? !(result.workspaceId && result.revisionHash && result.resultRevisionHash)
        : Boolean(result.workspaceId || result.revisionHash || result.resultRevisionHash)
    )
      throw new HoraeError(
        'CONTEXT_REFERENCE_INVALID',
        'Tool source kind and revision identity disagree',
      );
    const authorizedSource = isWorkspace
      ? Boolean(
          input.workspace &&
          input.workspace.state === 'ACTIVE' &&
          result.workspaceId === input.workspace.id &&
          result.snapshotId === input.workspace.snapshotId &&
          result.resultRevisionHash === input.workspace.revisionHash &&
          result.authorizationVersion === input.workspace.authorizationVersion,
        )
      : false;
    const currentProject = Boolean(
      input.project &&
      input.project.state === 'ACTIVE' &&
      result.snapshotId === input.project.snapshotId &&
      result.manifestHash === input.project.manifestHash &&
      result.authorizationVersion === input.project.authorizationVersion,
    );
    const currentKnowledge = Boolean(
      result.knowledge &&
      knowledgeBindings.some((binding) => bindingWithin(result.knowledge!, binding)) &&
      result.authorizationVersion === knowledgeAuthorization,
    );
    const currentVersion =
      result.inputVersion === input.inputVersion &&
      result.contractVersion === input.contractVersion &&
      (isDelegate
        ? result.authorizationVersion === input.delegation?.authorizationVersion
        : isBrowser || result.name === 'net.search'
          ? result.authorizationVersion ===
            (isBrowser ? input.browser : input.webSearch)?.authorizationVersion
          : result.name === 'mcp.catalog' || result.name === 'mcp.call'
            ? result.authorizationVersion === input.mcp?.authorizationVersion &&
              input.mcp.serverIds.includes(result.snapshotId)
            : isObject
              ? result.authorizationVersion === input.objects?.authorizationVersion
              : isResearch
                ? true
                : isKnowledge
                  ? currentKnowledge
                  : isWorkspace
                    ? authorizedSource
                    : currentProject);
    if (currentVersion) currentToolIds.add(result.requestId);
    else if (result.required)
      throw new HoraeError(
        'CONTEXT_REFERENCE_INVALID',
        'A required tool observation is not current authorized input',
      );
  }
  return { toolResults, toolIds, currentToolIds };
}
function prepareStages(input: ContextInput) {
  const stages = input.stageHistory ?? [];
  const stagePages = input.stageRecallPages ?? [];
  const stageIds = new Set<string>(),
    stageOrdinals = new Set<number>();
  let previousStageOrdinal = 0;
  for (const stage of stages) {
    if (
      stage.taskId !== input.taskId ||
      stage.inputVersion > input.inputVersion ||
      stage.contractVersion > input.contractVersion ||
      stageIds.has(stage.id) ||
      stageOrdinals.has(stage.ordinal) ||
      stage.ordinal <= previousStageOrdinal
    )
      throw new HoraeError(
        'CONTEXT_REFERENCE_INVALID',
        'Stage history scope, version or ordering is invalid',
      );
    stageIds.add(stage.id);
    stageOrdinals.add(stage.ordinal);
    previousStageOrdinal = stage.ordinal;
  }
  if (
    stagePages.reduce((sum, page) => sum + Buffer.byteLength(page.content), 0) > 49152 ||
    new Set(stagePages.map((page) => `${page.source.id}:${page.offsetBytes}`)).size !==
      stagePages.length
  )
    throw new HoraeError(
      'CONTEXT_REFERENCE_INVALID',
      'Stage recall page budget or identity is invalid',
    );
  for (const page of stagePages) {
    const source = stages.find((stage) => stage.id === page.source.id);
    if (
      !source ||
      canonicalJson(source) !== canonicalJson(page.source) ||
      source.recallEligibility !== 'AUTHORIZED' ||
      hash(page.content) !== page.contentHash ||
      page.endOffsetBytes - page.offsetBytes !== Buffer.byteLength(page.content) ||
      page.endOffsetBytes <= page.offsetBytes ||
      page.endOffsetBytes > page.totalBytes ||
      page.nextOffsetBytes !==
        (page.endOffsetBytes < page.totalBytes ? page.endOffsetBytes : null) ||
      page.complete !== (page.offsetBytes === 0 && page.endOffsetBytes === page.totalBytes) ||
      (page.complete && hash(page.content) !== source.artifactHash)
    )
      throw new HoraeError(
        'CONTEXT_REFERENCE_INVALID',
        'Stage recall page does not match its authenticated source and byte range',
      );
  }
  return { stages, stagePages };
}
/** The directory may need a smaller page when long user messages compete for space. */
export function historyPage(
  input: ContextInput,
  kind: 'messages' | 'tools' | 'stages',
  total: number,
  limit: number,
) {
  const offset = input.history?.kind === kind ? input.history.offset : Math.max(0, total - limit);
  return {
    offset,
    limit,
    total,
    nextOffset: offset + limit < total ? offset + limit : null,
    previousOffset: offset > 0 ? Math.max(0, Math.min(offset, total) - limit) : null,
  };
}

/** Select user instructions and explicit recalls before optional assistant products. */
export function prepareContextHistory(material: ContextMaterial) {
  const { input, knowledgeBindings, knowledgeAuthorization } = material;
  const { messages, recalled } = prepareMessages(input);
  const { toolResults, toolIds, currentToolIds } = validateToolResults(
    input,
    knowledgeBindings,
    knowledgeAuthorization,
  );
  const selectedTools = new Set(
    toolResults.filter((result) => result.required).map((result) => result.requestId),
  );
  const recalledTools = [...new Set(input.recallToolRequestIds ?? [])];
  if (recalledTools.some((id) => !toolIds.has(id)))
    throw new HoraeError(
      'CONTEXT_REFERENCE_INVALID',
      'Recall must reference an eligible recorded tool result',
    );
  for (const id of recalledTools) selectedTools.add(id);
  const assistantHistory = messages.filter((message) => message.role === 'assistant');
  const { stages, stagePages } = prepareStages(input);
  // Preserve the assistant-only directory for single-page exchanges. Once
  // paging is needed, keep the same positions even if a later request moves
  // older user inputs out of the packet.
  const directory = input.adaptiveHistory && messages.length > 32 ? messages : assistantHistory;
  const historyPages = {
    messages: historyPage(input, 'messages', directory.length, 32),
    tools: historyPage(input, 'tools', toolResults.length, 16),
    stages: historyPage(input, 'stages', stages.length, 16),
  };
  const messageIndex = directory.slice(
    historyPages.messages.offset,
    historyPages.messages.offset + 32,
  );
  const toolIndex = toolResults.slice(historyPages.tools.offset, historyPages.tools.offset + 16);
  const selected = new Set(messages.filter((message) => message.role === 'user').map((m) => m.id));
  for (const id of recalled) selected.add(id);
  const messageNavigation = new Map<string, ContextNavigationCard>();
  const toolNavigation = new Map<string, ContextNavigationCard>();
  return {
    messages,
    digest: undefined as import('./context-history-digest.js').HistoryDigest | undefined,
    userWindow: undefined as
      { omittedCount: number; excerptBytes: number; pageBytes: number } | undefined,
    assistantHistory,
    recalled,
    toolResults,
    currentToolIds,
    recalledTools,
    stages,
    stagePages,
    historyPages,
    messageIndex,
    toolIndex,
    selected,
    selectedTools,
    messageNavigation,
    toolNavigation,
  };
}
export type ContextHistory = ReturnType<typeof prepareContextHistory>;
