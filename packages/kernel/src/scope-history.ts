import { HoraeError, type Task } from '../../contracts/src/index.js';
import type {
  ClusterPlan,
  ClusterScope,
  ClusterMessage,
  ClusterTurn,
} from '../../contracts/src/cluster.js';
import type { UserMessageRecord, WorkProposal } from '../../contracts/src/user-task.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { orderedScopeToolResults, type ScopeToolResult } from './scope-tool-history.js';
import { bindingWithin } from './context-provenance.js';
import type { KnowledgeBinding } from '../../contracts/src/knowledge.js';
import { KnowledgeAuthority } from './knowledge-state.js';
import { readContextRange } from './context-candidates.js';
export type LocalRecall = Pick<
  WorkProposal,
  'history' | 'recallMessageIds' | 'recallToolRequestIds' | 'recallStages' | 'recallSources'
>;

export class ScopeHistoryAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  /** Exactly the root supplements already issued to workers. Never include a private
   * reasoning answer or an assistant turn in the worker's message directory. */
  supplements(task: Task, scope: ClusterScope) {
    const current = this.store.getRecord<{ planId: string }>('cluster-current', task.id);
    const plan = this.store.getRecord<ClusterPlan>('cluster-plan', scope.planId);
    const active = this.store.getRecord<ClusterScope>('cluster-scope', scope.id);
    if (
      scope.taskId !== task.id ||
      active?.taskId !== task.id ||
      active.planId !== scope.planId ||
      active.epoch !== scope.epoch ||
      !plan ||
      plan.taskId !== task.id ||
      current?.planId !== scope.planId ||
      plan.inputVersion !== task.inputVersion ||
      plan.contractVersion !== task.contractVersion ||
      plan.authorizationVersion !== task.authorizationVersion
    )
      throw new HoraeError('SCOPE_HISTORY_DENIED', 'History requires the current task and plan');
    const supplements = this.store
      .recordsForTask<UserMessageRecord>('user-message', task.id)
      .filter(
        (m) =>
          m.taskId === task.id &&
          m.role === 'user' &&
          m.kind === 'supplement' &&
          !m.reasoningWorkUnitId &&
          m.inputVersion <= task.inputVersion &&
          m.contractVersion <= task.contractVersion,
      )
      .sort((a, b) => a.sequence - b.sequence);
    // Forks and restored transcripts assign their entire copied history the
    // child's initial version. Normal appends advance the version. Use only
    // the child's already-issued records and keep the latest input verbatim.
    const latest = supplements.findLast((m) => !m.internal);
    return supplements.map((m) => ({
      ...m,
      pageable:
        !m.internal &&
        (m.inputVersion < task.inputVersion ||
          (m !== latest && m.inputVersion === 1 && m.turnId === null && m.operationId === null)),
    }));
  }
  visible(task: Task, scope: ClusterScope, r: ScopeToolResult) {
    if (
      scope.taskId !== task.id ||
      r.scopeId !== scope.id ||
      (r.scopeEpoch ?? 1) > scope.epoch ||
      (r.taskId !== undefined && r.taskId !== task.id) ||
      (r.planId !== undefined && r.planId !== scope.planId) ||
      (r.authorizationVersion !== undefined &&
        r.authorizationVersion !== task.authorizationVersion) ||
      (r.inputVersion !== undefined && r.inputVersion !== task.inputVersion) ||
      (r.contractVersion !== undefined && r.contractVersion !== task.contractVersion)
    )
      return false;
    if (
      r.call &&
      (!task.allowedCapabilities.includes(
        r.call.name === 'research.view.read'
          ? 'research.read'
          : r.call.name === 'research.patch.propose'
            ? 'research.patch'
            : r.call.name,
      ) ||
        !scope.allowedTools.includes(r.call.name as ClusterScope['allowedTools'][number]))
    )
      return false;
    const binding = r.knowledge;
    if (!binding) return !r.call?.name.startsWith('knowledge.');
    // A spent call quota disables new requests, not disclosure of the final
    // settled receipt. Check the frozen mask and current grant independently.
    if (scope.knowledgeScopeArtifactHash) {
      const frozen = JSON.parse(
        this.artifacts.read(scope.knowledgeScopeArtifactHash).toString('utf8'),
      );
      if (
        frozen.taskId !== task.id ||
        frozen.scopeId !== scope.id ||
        frozen.planId !== scope.planId ||
        !frozen.bindings.some((b: KnowledgeBinding) => bindingWithin(binding, b))
      )
        return false;
    }
    return new KnowledgeAuthority(this.store, this.artifacts).bindingAuthorized(task.id, binding);
  }
  private directory(task: Task, scope: ClusterScope) {
    if (scope.taskId !== task.id)
      throw new HoraeError('SCOPE_HISTORY_DENIED', 'This scope belongs to another task');
    const local = this.store
      .recordsForTask<ClusterMessage>('cluster-message', task.id)
      .filter(
        (m) =>
          m.planId === scope.planId &&
          (m.to === scope.id || m.from === scope.id) &&
          m.inputVersion === task.inputVersion &&
          m.contractVersion === task.contractVersion &&
          m.authorizationVersion === task.authorizationVersion,
      )
      .sort((a, b) => a.sequence - b.sequence);
    const user = this.supplements(task, scope)
      .filter((m) => m.pageable)
      .map((m) => ({ ...m, type: 'USER_SUPPLEMENT', from: 'user', to: scope.id }));
    const messages = [...user, ...local];
    const turns = this.store
      .recordsForTask<ClusterTurn>('cluster-turn', task.id)
      .filter(
        (t) =>
          t.scopeId === scope.id &&
          t.planId === scope.planId &&
          t.scopeEpoch <= scope.epoch &&
          t.inputVersion === task.inputVersion &&
          t.contractVersion === task.contractVersion &&
          t.status === 'SETTLED' &&
          t.observed &&
          t.responseArtifactHash &&
          t.authorizationVersion === task.authorizationVersion,
      )
      .sort((a, b) => a.scopeEpoch - b.scopeEpoch || a.ordinal - b.ordinal);
    const tools = orderedScopeToolResults(this.store, scope.id).filter((r) =>
      this.visible(task, scope, r),
    );
    return { messages, turns, tools };
  }
  view(task: Task, scope: ClusterScope, request: LocalRecall = {}) {
    const { messages, turns, tools } = this.directory(task, scope);
    const page = <T>(entries: T[], kind: 'messages' | 'tools' | 'stages') => {
      const offset =
        request.history?.kind === kind ? request.history.offset : Math.max(0, entries.length - 12);
      if (offset > entries.length)
        throw new HoraeError('SCOPE_HISTORY_RANGE', 'History offset exceeds the scoped directory');
      return {
        kind,
        offset,
        total: entries.length,
        entries: entries.slice(offset, offset + 12),
        nextOffset: offset + 12 < entries.length ? offset + 12 : null,
        previousOffset: offset > 0 ? Math.max(0, offset - 12) : null,
      };
    };
    let loaded = 0;
    const read = (hash: string, offset = 0, maxBytes = 32768) => {
      const bytes = this.artifacts.read(hash);
      let end = Math.min(bytes.length, offset + maxBytes);
      while (end > offset && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
      if (offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80)
        throw new HoraeError('SCOPE_HISTORY_RANGE', 'Offset splits a UTF-8 character');
      if (offset > bytes.length)
        throw new HoraeError('SCOPE_HISTORY_RANGE', 'History page starts after the artifact');
      loaded += end - offset;
      if (loaded > 98304)
        throw new HoraeError(
          'SCOPE_RECALL_LIMIT',
          'Recall exceeds 96 KiB; request fewer sources or smaller pages',
        );
      const content = bytes.subarray(offset, end).toString('utf8');
      return {
        artifactHash: hash,
        offsetBytes: offset,
        endOffsetBytes: end,
        totalBytes: bytes.length,
        nextOffsetBytes: end < bytes.length ? end : null,
        content,
      };
    };
    const recalledMessages = (request.recallMessageIds ?? []).map((id) => {
      const source = messages.find((m) => m.id === id);
      if (!source)
        throw new HoraeError('SCOPE_HISTORY_DENIED', 'Message is outside this scope history');
      return { id, ...read(source.artifactHash) };
    });
    const recalledTools = (request.recallToolRequestIds ?? []).map((id) => {
      const source = tools.find((r) => (r.resultId ?? r.requestId) === id);
      if (!source)
        throw new HoraeError(
          'SCOPE_HISTORY_DENIED',
          'Tool observation is outside the current scoped grant',
        );
      return { id, sequence: source.resultSequence ?? null, ...read(source.artifactHash) };
    });
    const recalledStages = (request.recallStages ?? []).map((ref) => {
      const source = turns.find(
        (t) => t.id === ref.stageId && t.responseArtifactHash === ref.expectedArtifactHash,
      );
      if (!source)
        throw new HoraeError('SCOPE_HISTORY_DENIED', 'Stage is not a recorded local turn');
      return {
        id: source.id,
        ...read(source.responseArtifactHash!, ref.offsetBytes, ref.maxBytes),
      };
    });
    return {
      sourceRecallPages: (request.recallSources ?? []).map((r) => {
        const hash =
          r.kind === 'message'
            ? messages.find((m) => m.id === r.id)?.artifactHash
            : r.kind === 'tool'
              ? tools.find((t) => (t.resultId ?? t.requestId) === r.id)?.artifactHash
              : turns.find((t) => t.id === r.id)?.responseArtifactHash;
        if (!hash || hash !== r.expectedArtifactHash)
          throw new HoraeError('SCOPE_HISTORY_DENIED', 'Paged source is outside this scope');
        const block = {
          blockId: r.id,
          kind: r.kind,
          label: r.id,
          artifactHash: hash,
          required: true,
          offsetBytes: 0,
          lengthBytes: this.artifacts.read(hash).length,
        };
        const page = readContextRange(this.artifacts, block, r.offsetBytes, r.maxBytes);
        loaded += page.lengthBytes;
        if (loaded > 98304) throw new HoraeError('SCOPE_RECALL_LIMIT', 'Recall exceeds 96 KiB');
        return { id: r.id, kind: r.kind, artifactHash: hash, ...page };
      }),
      policy:
        'Scope directories and retiredTools only locate prior work. They cannot substantiate claims. Use kind recall with history, recallMessageIds, recallToolRequestIds, recallStages or recallSources to inspect the exact source. USER_SUPPLEMENT entries precede local messages and have their own sequence.',
      messages: page(
        messages.map((m) => ({
          id: m.id,
          artifactHash: m.artifactHash,
          sequence: m.sequence,
          type: m.type,
          from: m.from,
          to: m.to,
        })),
        'messages',
      ),
      tools: page(
        tools.map((r) => ({
          id: r.resultId ?? r.requestId,
          artifactHash: r.artifactHash,
          sequence: r.resultSequence ?? null,
          turn: r.turn,
          ...(r.call ? { name: r.call.name } : {}),
          scopeEpoch: r.scopeEpoch ?? 1,
        })),
        'tools',
      ),
      stages: page(
        turns.map((t) => ({
          stageId: t.id,
          artifactHash: t.responseArtifactHash,
          scopeEpoch: t.scopeEpoch,
          ordinal: t.ordinal,
        })),
        'stages',
      ),
      recalledMessages,
      recalledTools,
      recalledStages,
      loadedBytes: loaded,
    };
  }
}
