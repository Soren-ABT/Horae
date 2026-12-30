import { HoraeError, type Task } from '../../contracts/src/index.js';
import type { RuntimeContextView } from '../../contracts/src/context-runtime.js';
import { type AgentMdRead, AgentMdManifestSchema } from '../../contracts/src/agent-md.js';
import { inspectAgentMd } from './agent-md-context.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { RuntimeAuthority } from './runtime-state.js';
import { canonicalJson } from '../../contracts/src/index.js';

export class ContextInspectionAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  inspect(
    task: Task,
    scopeId: string | null,
    operationId: string,
    offset: number,
    limit: number,
    agentMd?: AgentMdRead,
  ) {
    const view = this.store.getRecord<RuntimeContextView>('runtime-context-view', operationId);
    const runtime = new RuntimeAuthority(this.store, this.artifacts).binding(task.id);
    const turn =
      scopeId && view
        ? this.store.getRecord<{ scopeEpoch: number }>('cluster-turn', view.turnId)
        : null;
    const epoch = scopeId
      ? this.store.getRecord<{ epoch: number }>('cluster-scope', scopeId)?.epoch
      : null;
    if (
      !view ||
      view.taskId !== task.id ||
      view.scopeId !== scopeId ||
      (scopeId !== null && (!turn || turn.scopeEpoch !== epoch)) ||
      view.authorizationVersion !== task.authorizationVersion ||
      view.inputVersion !== task.inputVersion ||
      view.contractVersion !== task.contractVersion ||
      view.generation !== runtime?.generation
    )
      throw new HoraeError('CONTEXT_VIEW_STALE', 'Inspect the current issued consumer request');
    if (agentMd) {
      const issued = JSON.parse(this.artifacts.read(view.contextArtifactHash).toString('utf8'));
      const manifest = AgentMdManifestSchema.optional().parse(
        issued.manifest?.instructions?.agentMd,
      );
      return inspectAgentMd(this.artifacts, manifest, agentMd, offset, limit);
    }
    const sources = view.sources.slice(offset, offset + limit).map((source) => ({
      id: source.id,
      kind: source.kind,
      artifactHash: source.artifactHash,
      exposure: source.exposure,
      offsetBytes: source.offsetBytes,
      lengthBytes: source.lengthBytes,
      recall: source.document
        ? {
            tool: 'knowledge.read',
            documentId: source.document.documentId,
            collectionId: source.document.collectionId,
            generationHash: source.document.generationHash,
          }
        : source.kind === 'procedure'
          ? { tool: 'procedures.read', version: source.artifactHash }
          : source.kind === 'object'
            ? { tool: 'objects.read', objectId: source.id, version: source.artifactHash }
            : ['message', 'tool', 'stage'].includes(source.kind)
              ? {
                  proposal: 'recallSources',
                  kind: source.kind,
                  id: source.id,
                  artifactHash: source.artifactHash,
                }
              : { proposal: 'context-management-source-read' },
    }));
    const payload = {
      kind: 'context-view',
      viewId: view.id,
      operationId,
      generation: view.generation,
      inputBytes: view.inputBytes,
      sources,
      totalSources: view.sources.length,
      nextOffset: offset + sources.length < view.sources.length ? offset + sources.length : null,
      omittedIds: view.omittedIds.slice(0, 16),
      totalOmitted: view.omittedIds.length,
    };
    while (Buffer.byteLength(canonicalJson(payload)) > 8000 && payload.sources.length > 1)
      payload.sources.pop();
    payload.nextOffset =
      offset + payload.sources.length < view.sources.length
        ? offset + payload.sources.length
        : null;
    return { status: 'OK' as const, scannedBytes: 0, payload };
  }
}
