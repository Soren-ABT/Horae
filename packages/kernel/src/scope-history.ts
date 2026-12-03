import { HoraeError, type Task } from '../../contracts/src/index.js';
import type { ClusterScope, ClusterMessage, ClusterTurn } from '../../contracts/src/cluster.js';
import type { WorkProposal } from '../../contracts/src/user-task.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { orderedScopeToolResults } from './scope-tool-history.js';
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
  view(task: Task, scope: ClusterScope, request: LocalRecall = {}) {
    const messages = this.store
      .recordsForTask<ClusterMessage>('cluster-message', task.id)
      .filter(
        (m) =>
          m.planId === scope.planId &&
          (m.to === scope.id || m.from === scope.id) &&
          m.authorizationVersion === task.authorizationVersion,
      )
      .sort((a, b) => a.sequence - b.sequence);
    const turns = this.store
      .recordsForTask<ClusterTurn>('cluster-turn', task.id)
      .filter(
        (t) =>
          t.scopeId === scope.id &&
          t.planId === scope.planId &&
          t.observed &&
          t.responseArtifactHash &&
          t.authorizationVersion === task.authorizationVersion,
      )
      .sort((a, b) => a.scopeEpoch - b.scopeEpoch || a.ordinal - b.ordinal);
    const tools = orderedScopeToolResults(this.store, scope.id).filter((r) => {
      if (
        r.authorizationVersion !== undefined &&
        r.authorizationVersion !== task.authorizationVersion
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
      return (
        !r.knowledge ||
        new KnowledgeAuthority(this.store, this.artifacts).bindingAuthorized(task.id, r.knowledge)
      );
    });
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
        'Only this scope history is visible. Directory entries are references, not proof that their contents were read. Use recallMessageIds, recallToolRequestIds, recallStages or history to retrieve the indexed sources.',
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
