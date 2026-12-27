import { HoraeError } from '../../contracts/src/index.js';
import { ContextSummaryQuery, type ContextSummary } from '../../contracts/src/global-memory.js';
import type { ModelExecutionRecord } from '../../contracts/src/model-execution.js';
import type { RuntimeContextView } from '../../contracts/src/context-runtime.js';
import type { UserTurnRecord } from '../../contracts/src/user-task.js';
import { createPriceProfile } from '../../providers/src/billing.js';
import { estimateModelInput } from '../../providers/src/input-meter.js';
import { reportedUsage } from '../../providers/src/reported-usage.js';
import type { ModelResultFacts } from './user-result-types.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { readGlobalProfile, readGlobalScope } from './global-memory.js';
import { contextDigest, contextParts } from './context-candidates.js';
import type { UserContextManifest, UserContextPackage } from './user-context-types.js';

type Memory = { entries?: Array<{ id: string; state?: string }> };
interface Packet {
  messages?: Array<{ id: string }>;
  historyDigest?: { entries: Array<{ id: string }> };
  projectToolObservations?: Array<{ requestId: string }>;
  sourceRecallPages?: Array<{
    kind: string;
    id: string;
    offsetBytes: number;
    nextOffsetBytes: number | null;
  }>;
  stageRecallPages?: unknown[];
  taskMemory?: Memory;
  projectMemory?: Memory & { personal?: Memory };
  personalMemory?: { entries: unknown[] };
  managedContext?: { blocks: Array<{ kind: string; id: string; representation: string }> };
}

/** A manager can move sources out of the original arrays. The manifest still
 * lists all eligible originals, including those removed by the final selection. */
export function contextPacketCounts(manifest: UserContextManifest, packet: Packet) {
  const complete = new Set([
    ...(packet.messages ?? []).map((m) => 'message:' + m.id),
    ...(packet.projectToolObservations ?? []).map((t) => 'tool:' + t.requestId),
  ]);
  const managed = packet.managedContext?.blocks ?? [];
  for (const block of managed) if (block.representation === 'ORIGINAL') complete.add(block.id);
  for (const page of packet.sourceRecallPages ?? [])
    if (page.offsetBytes === 0 && page.nextOffsetBytes === null)
      complete.add(page.kind + ':' + page.id);
  const digested = new Set(packet.historyDigest?.entries.map((entry) => entry.id));
  let includedMessages = 0;
  let summarizedMessages = 0;
  for (const { id } of manifest.sourceRefs) {
    if (complete.has('message:' + id)) includedMessages++;
    else if (digested.delete(id)) summarizedMessages++;
  }
  const includedTools = manifest.toolSourceRefs.filter((t) =>
    complete.has('tool:' + t.requestId),
  ).length;
  const memoryCount = (kind: string, memory?: Memory) => {
    const ids = new Set(
      (memory?.entries ?? [])
        .filter((m) => m.state !== 'INVALIDATED')
        .map((m) => kind + ':' + m.id),
    );
    for (const block of managed)
      if (
        block.kind === kind &&
        (block.representation === 'ORIGINAL' || block.representation === 'EXCERPT')
      )
        ids.add(block.id);
    return ids.size;
  };
  return {
    includedMessages,
    omittedMessages: manifest.sourceRefs.length - includedMessages,
    summarizedMessages,
    omittedUsers: (manifest.omittedUserMessageIds ?? []).filter(
      (id) => !complete.has('message:' + id),
    ).length,
    includedTools,
    omittedTools: manifest.toolSourceRefs.length - includedTools,
    recalled:
      manifest.recalledMessageIds.length +
      manifest.recalledToolRequestIds.length +
      (packet.sourceRecallPages?.length ?? 0) +
      (packet.stageRecallPages?.length ?? 0),
    globalEntries: packet.personalMemory?.entries.length ?? 0,
    projectEntries: memoryCount('project-memory', packet.projectMemory),
    taskEntries: memoryCount('memory', packet.taskMemory),
    experienceEntries: memoryCount('personal-memory', packet.projectMemory?.personal),
    managed: !!packet.managedContext,
  };
}

/** Inspect the last prepared main-model packet. Never return the request, source text or credentials. */
export function readContextSummary(
  store: Store,
  artifacts: ArtifactStore,
  raw: unknown,
): ContextSummary {
  const { taskId } = ContextSummaryQuery.parse(raw);
  if (!store.getRecord('user-root', taskId))
    throw new HoraeError('TASK_NOT_FOUND', '找不到当前会话。');
  const summary: ContextSummary = {
    taskId,
    enabled: readGlobalProfile(store).enabled,
    scope: readGlobalScope(store, taskId),
    latest: null,
  };
  const pointer = store.getRecord<{ operationId: string; id: string }>(
    'runtime-context-current',
    taskId + ':root:root',
  );
  if (!pointer) return summary;
  const view = store.getRecord<RuntimeContextView>('runtime-context-view', pointer.operationId);
  if (
    !view ||
    view.taskId !== taskId ||
    view.scopeId !== null ||
    view.id !== pointer.id ||
    view.operationId !== pointer.operationId
  )
    return summary;
  const turn = store.getRecord<UserTurnRecord>('user-turn', view.turnId);
  const execution = store.getRecord<ModelExecutionRecord>('model-execution', view.operationId);
  if (
    !turn ||
    turn.reasoning ||
    turn.taskId !== taskId ||
    turn.id !== view.turnId ||
    turn.operationId !== view.operationId ||
    turn.contextArtifactHash !== view.contextArtifactHash ||
    !execution ||
    execution.taskId !== taskId ||
    execution.operationId !== view.operationId ||
    execution.turnId !== turn.id ||
    execution.contextArtifactHash !== view.contextArtifactHash ||
    execution.requestArtifactHash !== turn.requestArtifactHash
  )
    return summary;
  const context = JSON.parse(
    artifacts.read(view.contextArtifactHash).toString('utf8'),
  ) as UserContextPackage;
  const manifest = context.manifest;
  if (!manifest || manifest.taskId !== taskId || manifest.turnId !== turn.id) return summary;
  const { packet } = contextParts(context);
  if (contextDigest(packet) !== view.workingStateHash) return summary;
  // Browser annotations and videos are attached after preparing the runtime view.
  // Meter the final request and use the original window before any image allowance.
  const meter = estimateModelInput(execution.request);
  const profile = createPriceProfile(execution.priceProfile);
  const result = store.getRecord<ModelResultFacts & { taskId: string; operationId: string }>(
    'model-result',
    execution.operationId,
  );
  // A rejected request can carry a diagnosis without a terminal usage record.
  const bound =
    result?.taskId === taskId && result.operationId === execution.operationId ? result : undefined;
  const settled = bound?.terminal ? bound : undefined;
  const reported = settled && reportedUsage(execution.binding.provider, settled.nativeUsage);
  summary.latest = {
    model: execution.binding.model,
    architecture: view.architecture,
    ordinal: turn.ordinal,
    status: turn.status,
    inputBytes: meter.inputBytes,
    inputEstimate: meter.inputTokens,
    inputCeiling: profile.inputTokenCeiling,
    outputReserve: meter.outputReserve,
    nativeTools: !!execution.request.native,
    ...(reported && { reported }),
    ...(bound?.contextWindowExceeded
      ? { contextLimited: true }
      : settled?.reason === 'truncated' && reported && reported.output >= meter.outputReserve
        ? { outputLimited: true }
        : {}),
    packetBytes: Buffer.byteLength(context.prompt),
    packetLimit: view.budget?.hardByteLimit ?? manifest.maxBytes,
    ...contextPacketCounts(manifest, packet),
    retainedTurns: view.retainedNativeTurns.length,
    prunedTools: view.toolResultPruning?.length ?? 0,
    instructions: manifest.instructions.agentMd?.loaded.length ?? 0,
  };
  return summary;
}
