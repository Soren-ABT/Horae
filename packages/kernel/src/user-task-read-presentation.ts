import { modelFailureMessage } from '../../contracts/src/model-execution.js';
import { createHash } from 'node:crypto';
import { isInternalMessage } from './report-work-message.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { canonicalJson, type Operation, type Task } from '../../contracts/src/index.js';
import {
  USER_TASK_LIMITS,
  type UserMessageRecord,
  type UserTaskView,
  type UserToolRequest,
  type UserTurnRecord,
} from '../../contracts/src/user-task.js';
import {
  RealModelBindingSchema,
  type ModelExecutionRecord,
} from '../../contracts/src/model-execution.js';
import type { AttachmentAssociation } from '../../contracts/src/attachments.js';
import {
  InstructionManifestSchema,
  type InstructionManifest,
} from '../../contracts/src/instructions.js';

interface MessageSource {
  historicalToolMessage(message: UserMessageRecord): { text: string; invalid: boolean } | undefined;
  result(operationId: string):
    | {
        taskId: string;
        failure?: import('../../contracts/src/model-execution.js').ModelFailure;
        reasoningSummary?: string;
        reasoningSummaryTruncated?: true;
      }
    | undefined
    | null;
  turn(turnId: string): UserTurnRecord | undefined;
  execution(taskId: string, operationId: string): ModelExecutionRecord | null;
  operation(taskId: string, operationId: string): Operation;
  fail(code: string, message: string): never;
}
type ReadArtifacts = Pick<ArtifactStore, 'read'>;

const sentences = new Intl.Segmenter('und', { granularity: 'sentence' });
const characters = new Intl.Segmenter('und', { granularity: 'grapheme' });

/** Give a new conversation a readable title without a second model request. */
export function defaultConversationTitle(goal: string): string {
  const firstLine = goal.trim().split(/\r?\n/, 1)[0]!.trim();
  const text = goal.trim().replace(/\s+/gu, ' ');
  if (text.length <= 48) return text;
  const first = firstLine.length >= 8 ? firstLine : text;
  let title = '';
  for (const { segment } of sentences.segment(first)) {
    title += segment;
    if (title.trim().length >= 8) break;
  }
  title = title.trim();
  if (title.length <= 64) return title;
  let prefix = '';
  for (const { segment } of characters.segment(title)) {
    if (prefix.length + segment.length > 63) break;
    prefix += segment;
  }
  const boundary = prefix.lastIndexOf(' ');
  if (boundary >= 45 && !/\s/u.test(title[prefix.length] ?? '')) prefix = prefix.slice(0, boundary);
  return prefix.trimEnd() + '…';
}

/** Immutable CAS reuse is scoped to exactly one synchronous reply, never the actor lifetime. */
export function userReadArtifacts(source: ReadArtifacts): ReadArtifacts {
  const verified = new Map<string, Buffer>();
  let retainedBytes = 0;
  return {
    read(hash: string) {
      const previous = verified.get(hash);
      if (previous) return previous;
      const bytes = source.read(hash);
      if (retainedBytes + bytes.length <= 256 * 1024) {
        verified.set(hash, bytes);
        retainedBytes += bytes.length;
      }
      return bytes;
    },
  };
}

export function presentUserMessages(
  artifacts: ReadArtifacts,
  task: Task,
  page: UserMessageRecord[],
  associations: AttachmentAssociation[],
  source: MessageSource,
): UserTaskView['messages'] {
  return page.map((message) => {
    const execution =
      message.role === 'assistant' && message.operationId
        ? source.execution(task.id, message.operationId)
        : null;
    if (execution && execution.operationId !== message.operationId)
      source.fail('MODEL_SOURCE_CONFLICT', 'Message source does not match its recorded operation');
    const binding = execution ? RealModelBindingSchema.parse(execution.binding) : null;
    const internal = isInternalMessage(message, source.turn);
    const result =
      !internal &&
      message.role === 'assistant' &&
      message.operationId &&
      (message.kind === 'invalid' || binding?.provider === 'openai')
        ? source.result(message.operationId)
        : null;
    const failure = message.kind === 'invalid' ? result?.failure : undefined;
    const replacement = internal ? undefined : source.historicalToolMessage(message);
    const bytes = internal
      ? Buffer.alloc(0)
      : replacement
        ? Buffer.from(replacement.text)
        : artifacts.read(message.artifactHash);
    const unexecutedTool = replacement?.invalid;
    let excerpt = bytes.subarray(0, USER_TASK_LIMITS.excerptBytes).toString('utf8');
    if (bytes.length > USER_TASK_LIMITS.excerptBytes) excerpt = excerpt.replace(/\uFFFD$/, '');
    const diagnosis = failure && modelFailureMessage(failure);
    const diagnosisOnly = diagnosis && !excerpt.startsWith(diagnosis);
    const truncated = !diagnosisOnly && bytes.length > USER_TASK_LIMITS.excerptBytes;
    const operation =
      task.status !== 'CANCELLED' && message.operationId !== null
        ? source.operation(task.id, message.operationId)
        : null;
    return {
      ...message,
      ...(unexecutedTool && { kind: 'invalid' as const }),
      ...(internal ? { internal: true } : {}),
      ...(message.attachmentAssociationId
        ? {
            attachments: associations.filter((item) => item.id === message.attachmentAssociationId),
          }
        : {}),
      modelSource: binding
        ? { provider: binding.provider, model: binding.model, revision: binding.revision }
        : null,
      excerpt: diagnosisOnly ? diagnosis : excerpt,
      ...(failure && { failure }),
      ...(result?.taskId === task.id &&
      result.reasoningSummary &&
      !unexecutedTool &&
      !message.reasoningWorkUnitId &&
      message.kind !== 'invalid'
        ? {
            reasoningSummary: result.reasoningSummary,
            ...(result.reasoningSummaryTruncated && { reasoningSummaryTruncated: true as const }),
          }
        : {}),
      truncated,
      ...(replacement &&
        truncated && {
          bodyProjection:
            message.kind === 'tool' ? ('tool-commentary' as const) : ('reply' as const),
        }),
      historical:
        task.status === 'CANCELLED' ||
        (operation !== null &&
          (operation.authorizationVersion !== task.authorizationVersion ||
            operation.ownerEpoch !== task.ownerEpoch)) ||
        message.inputVersion !== task.inputVersion ||
        message.contractVersion !== task.contractVersion,
    };
  });
}

export function presentResearchAccess(
  store: Store,
  task: Pick<Task, 'mode' | 'id'>,
  migrated: boolean,
): Pick<UserTaskView, 'priorResearchPolicy'> {
  return task.mode !== 'research' && migrated && store.getRecord('research-policy', task.id)
    ? { priorResearchPolicy: true }
    : {};
}

export function presentPaperSearchTurns(
  messages: Pick<UserMessageRecord, 'kind' | 'turnId'>[],
  requests: UserToolRequest[],
): Pick<UserTaskView, 'paperSearchTurnIds'> {
  if (!requests.length) return {};
  // The receipt table shows only the latest 20 calls. History pages can contain earlier searches.
  const searches = new Set<string>();
  for (const { call, sourceTurnId } of requests) {
    if (call.name !== 'mcp.call') continue;
    const { tool, serverId } = call.arguments;
    if (
      (serverId === 'arxiv' && tool === 'search_papers') ||
      (serverId === 'openalex' && tool === 'search_works')
    )
      searches.add(sourceTurnId);
  }
  if (!searches.size) return {};
  const turns = messages.flatMap((m) =>
    m.kind === 'tool' && m.turnId && searches.has(m.turnId) ? [m.turnId] : [],
  );
  return turns.length ? { paperSearchTurnIds: [...new Set(turns)] } : {};
}

export function presentTaskTools(
  artifacts: ReadArtifacts,
  task: Task,
  requests: UserToolRequest[],
): UserTaskView['toolRequests'] {
  const shown: UserTaskView['toolRequests'] = [];
  let pageBytes = 0;
  for (const request of requests.slice(-20).reverse()) {
    if (request.call.name === 'browser.control' || request.call.name === 'agent.delegate') continue;
    const bytes = request.resultArtifactHash ? artifacts.read(request.resultArtifactHash) : null;
    const item = {
      ...request,
      call: request.call as UserTaskView['toolRequests'][number]['call'],
      ...(request.knowledge?.documentIds
        ? {
            knowledge: {
              collectionId: request.knowledge.collectionId,
              generationHash: request.knowledge.generationHash,
              catalogHash: request.knowledge.catalogHash,
              documentScopeHash: createHash('sha256')
                .update(canonicalJson(request.knowledge.documentIds))
                .digest('hex'),
              documentCount: request.knowledge.documentIds.length,
            },
          }
        : {}),
      historical:
        task.status === 'CANCELLED' ||
        request.inputVersion !== task.inputVersion ||
        request.contractVersion !== task.contractVersion ||
        request.authorizationVersion !== task.authorizationVersion,
      excerpt: bytes
        ? bytes
            .subarray(0, 8192)
            .toString('utf8')
            .replace(/\uFFFD$/, '')
        : null,
      truncated: !!bytes && bytes.length > 8192,
    };
    const size = Buffer.byteLength(canonicalJson(item));
    if (shown.length && pageBytes + size > 256 * 1024) break;
    shown.unshift(item);
    pageBytes += size;
  }
  return shown;
}

/** Diagnostic context is not authority; unavailable metadata must not prevent cancellation. */
export function presentInstructionManifest(
  artifacts: ReadArtifacts,
  taskId: string,
  turn: UserTurnRecord | undefined,
): InstructionManifest | null {
  if (!turn) return null;
  try {
    const context = JSON.parse(artifacts.read(turn.contextArtifactHash).toString('utf8')) as {
      manifest?: { instructions?: unknown };
    };
    if (!context.manifest?.instructions) return null;
    const manifest = InstructionManifestSchema.parse(context.manifest.instructions);
    return manifest.taskId === taskId &&
      manifest.turnId === turn.id &&
      manifest.inputVersion === turn.inputVersion &&
      manifest.contractVersion === turn.contractVersion
      ? manifest
      : null;
  } catch {
    return null;
  }
}
