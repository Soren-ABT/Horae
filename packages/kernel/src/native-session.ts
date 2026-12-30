import { HarnessPolicyAuthority } from './harness-policy.js';
import {
  type RecordedCompletion,
  checkNativeReceipt,
  mapNativeResults,
  replayNativeCalls,
  rootRequestId,
  scopedRequestId,
} from './native-call-plan.js';
import { MAX_MODEL_CONTEXT_TOKENS } from '../../contracts/src/limits.js';
import {
  historicalAgentMdPrompt,
  historicalProtocolProjection,
} from './native-agent-md-history.js';
import { scopeTreatment } from './evaluation-intervention.js';
import { toolSurfacePolicy } from '../../contracts/src/runtime-learning.js';
import { ProcedureAuthority } from './procedure-state.js';
import { RuntimeContextAuthority } from './context-runtime.js';
import { knowledgeDisclosures } from './context-reading.js';
import { memorySourceChange, memoryIdentity } from './memory-lineage.js';
import { createHash } from 'node:crypto';
import {
  canonicalJson,
  HoraeError,
  type ModelExecutionRecord,
  type Task,
} from '../../contracts/src/index.js';
import type { UserToolRequest } from '../../contracts/src/user-task.js';
import type { RealModelBinding } from '../../contracts/src/model-execution.js';
import type { PriceProfile } from '../../contracts/src/pricing.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import {
  buildNativeConversation,
  type NativeCompletion,
  type NativeToolDeclaration,
} from '../../providers/src/native-conversation.js';
import {
  isolatedReadCalls,
  issuedBeforeEdit,
  nativeToolRejection,
  nativeToolProposal,
} from './native-tool-proposal.js';
import { nativeDialogueResult, NATIVE_DIALOGUE_FUNCTION } from './native-dialogue-control.js';
import { fitNativeHistory, nativeUserWindow, replayNativeUser } from './native-history-budget.js';
import { codingRecallHeader, fitCodingChat } from './coding-chat.js';
import { codingSourcesWithoutMemory } from './coding-chat-learning.js';
import { editGuide } from './coding-chat-guidance.js';
import type { ChatExchange } from './coding-chat-batch.js';
import { projectCodingTranscript } from './coding-wire.js';
import { survivingNativeSources } from './native-source-projection.js';
import { markReadRecovery } from './read-loop-recovery.js';
import type { ProviderRequest } from '../../providers/src/types.js';
import { orderedScopeToolResults } from './scope-tool-history.js';
import {
  nativeTurnProtocol,
  nativeReplyHeader,
  nativePacketText,
} from './native-reply-instructions.js';
import { STRUCTURED_FALLBACK, textProtocol } from './root-reply-protocol.js';
import { NATIVE_WORKSPACE_QUESTION } from './native-workspace-question.js';
import {
  NATIVE_HISTORY_FUNCTION,
  nativeHistoryResult,
  projectNativeNavigation,
} from './native-history-control.js';
import {
  nativeReportDeliveryResult,
  NATIVE_REPORT_DELIVERY_FUNCTION,
} from './native-report-delivery.js';
import type { ContextSourceRef, RuntimeContextView } from '../../contracts/src/context-runtime.js';
import { projectToolResults } from './native-tool-pruning.js';
import {
  CompactionAuthority,
  compactionCoverage,
  compactionRestore,
  degradedCompactionText,
  deterministicCompactionProvider,
  type CompactionInput,
  type CompactionProvider,
  type CompactionSource,
  type CompactionText,
  type CompactionTrigger,
  type CompactionTurn,
} from './compaction.js';

const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
export { advertisedToolsInPrompt, nativeToolProposal } from './native-tool-proposal.js';

interface SessionTurn {
  readPeriod?: import('./read-cycle.js').ReadPeriod;
  operationId: string;
  turnId: string;
  promptHash: string;
  completionHash: string;
  /** Names this turn advertised, recorded so replay never re-derives them. */
  advertisedTools?: string[];
}
interface NativeSession {
  /** Only sessions using this projection from the first issue can opt in. */
  readbackProjection?: true;
  clearRevision?: number;
  id: string;
  taskId: string;
  scopeId: string | null;
  bindingHash: string;
  boundaryHash: string;
  revision: number;
  turns: SessionTurn[];
  activeStart: number;
}
interface NativePending {
  readPeriod?: import('./read-cycle.js').ReadPeriod;
  sessionId: string;
  operationId: string;
  turnId: string;
  promptHash: string;
  advertisedTools?: string[];
}

function nativeMemoryBoundary(store: Store, taskId: string, scopeId: string | null) {
  const granted =
    store.getRecord<{ preferences: { memoryProjectIds?: string[] } }>('task-resources', taskId)
      ?.preferences.memoryProjectIds ?? [];
  const enabled =
    store.getRecord<{ memoryProjectIds?: string[] }>('resource-preferences', 'current')
      ?.memoryProjectIds ?? [];
  const intervention = scopeTreatment(store, taskId, scopeId);
  return {
    ...(intervention && intervention.treatment?.arm !== 'ORIGINAL'
      ? { memoryIntervention: intervention.treatmentHash ?? intervention }
      : {}),
    ...(granted.length
      ? { memoryReadScope: granted.filter((id) => enabled.includes(id)).sort() }
      : {}),
  };
}

/** Provider-native history references the existing execution and tool receipts. */
export class NativeSessionAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    /** The compaction seam. Defaults to the deterministic, model-free summarizer. */
    private compactionProvider: CompactionProvider = deterministicCompactionProvider,
  ) {}

  private sourceUnavailable(source: ContextSourceRef, task: Task, scopeId: string | null): boolean {
    const { kind, id, artifactHash } = source;
    if (
      memoryIdentity(kind, id, artifactHash) &&
      memorySourceChange(this.store, this.artifacts, [artifactHash])
    )
      return true;
    if (kind !== 'procedure') return false;
    try {
      new ProcedureAuthority(this.store, this.artifacts).validateReference(
        task,
        scopeId,
        artifactHash,
      );
      return false;
    } catch {
      return true;
    }
  }

  prepare(input: {
    task: Task;
    scopeId: string | null;
    scopeEpoch: number;
    turnId: string;
    operationId: string;
    contextArtifactHash?: string;
    binding: RealModelBinding;
    chatCompletions?: boolean;
    prompt: string;
    maxOutputTokens: number;
    inputCeiling: number;
    priceProfile?: PriceProfile;
    consumerKey?: string;
  }): { request: ProviderRequest; sessionId?: string } {
    if (input.binding.adapterProfile !== 'native-client-tools-v1') {
      const request = { prompt: input.prompt, maxOutputTokens: input.maxOutputTokens };
      if (input.contextArtifactHash)
        new RuntimeContextAuthority(this.store, this.artifacts).issue({
          ...input,
          contextArtifactHash: input.contextArtifactHash,
          request,
        });
      return { request };
    }
    const bindingHash = digest(input.binding);
    const policy = new HarnessPolicyAuthority(this.store, this.artifacts).current(input.task.id);
    const runId = this.store.getRecord<{ runId: string | null }>(
      'user-state',
      input.task.id,
    )?.runId;
    const contextConsumer = runId
      ? this.store.getRecord<{
          rebase: number;
          clearRevision?: number;
          clearArtifactHashes?: string[];
          clearActions?: Array<{ revision: number; artifactHashes: string[] }>;
        }>(
          'context-consumer',
          `${input.task.id}:${runId}:${input.scopeId ?? 'root'}:${input.scopeEpoch}`,
        )
      : null;
    const rebase = contextConsumer?.rebase ?? 0;
    const marker = input.scopeId ? 'BEGIN_CLUSTER_PACKET\n' : 'BEGIN_TASK_PACKET\n';
    const at = input.prompt.indexOf(marker);
    const end = input.prompt.indexOf(
      input.scopeId ? '\nEND_CLUSTER_PACKET' : '\nEND_TASK_PACKET',
      at,
    );
    const packet: Record<string, unknown> | null =
      at >= 0 && end > at ? JSON.parse(input.prompt.slice(at + marker.length, end)) : null;
    const boundaryHash = digest({
      ...nativeMemoryBoundary(this.store, input.task.id, input.scopeId),
      // Rebuild native history on edits, removal, suspension or budget-driven omission.
      ...(packet?.personalMemory ? { personalMemory: digest(packet.personalMemory) } : {}),
      ...(rebase && input.consumerKey !== 'REVIEW' ? { contextRebase: rebase } : {}),
      policyHash: policy.hash,
      input: input.task.inputVersion,
      contract: input.task.contractVersion,
      authorization: input.task.authorizationVersion,
      scopeEpoch: input.scopeEpoch,
      generation:
        this.store.getRecord<{ generation: number }>('task-runtime', input.task.id)?.generation ??
        0,
    });
    const id =
      'session-' +
      digest({
        taskId: input.task.id,
        scopeId: input.scopeId,
        consumerKey: input.consumerKey ?? 'main',
        bindingHash,
        boundaryHash,
      }).slice(0, 48);
    const stored = this.store.getRecord<NativeSession>('native-session', id);
    const session = stored ?? {
      id,
      taskId: input.task.id,
      scopeId: input.scopeId,
      bindingHash,
      boundaryHash,
      revision: 1,
      turns: [],
      activeStart: 0,
    };
    // A lock left by a crash is settled on the next turn, whether or not this turn cuts.
    if (stored)
      new CompactionAuthority(this.store, this.artifacts).reconcile({
        sessionId: id,
        revision: session.revision,
        activeStart: session.activeStart,
      });
    let toolSchema: unknown;
    let coordinationSchema: unknown;
    let tools: NativeToolDeclaration[] | undefined;
    let controls: NativeToolDeclaration[] = [];
    let advertised: readonly string[] = [];
    let user = input.prompt;
    let instructions = STRUCTURED_FALLBACK;
    let codingChat = false,
      codingRecall = false;
    const root = !input.scopeId && (!input.consumerKey || input.consumerKey === 'root');
    if (packet) {
      const protocol = nativeTurnProtocol(
        packet,
        root,
        input.prompt.slice(0, at).split('\n').includes(textProtocol.workspaceRequest),
      );
      ({ tools, toolSchema, coordinationSchema, advertised, controls } = protocol);
      codingChat =
        !!input.chatCompletions &&
        root &&
        packet.mode === 'coding' &&
        protocol.coding &&
        input.binding.provider === 'openai' &&
        !coordinationSchema;
      codingRecall =
        codingChat &&
        protocol.plan.output === 'answer' &&
        !!protocol.plan.historyFunction &&
        controls.length === 1;
      delete packet.availableToolCallSchema;
      if (protocol.plan.output === 'answer') projectNativeNavigation(packet);
      instructions = nativeReplyHeader(input.prompt.slice(0, at), packet, protocol.plan);
      if (root && protocol.coding) markReadRecovery(this.store, input.task, runId, packet);
      user = nativePacketText(
        packet,
        root,
        Array.isArray(input.task.allowedCapabilities) &&
          input.task.allowedCapabilities.includes('workspace.edit'),
        protocol.coding,
        codingChat && !controls.length,
      );
    }
    const exchanges = session.turns
      .slice(session.activeStart)
      .map((turn) => this.exchange(session, turn, input.task));
    const originalActiveStart = session.activeStart;
    const history = toolSurfacePolicy(policy.manifest)?.contextReuse.history;
    let start = history === 'REBASE' ? session.turns.length : session.activeStart;
    for (const [index, exchange] of exchanges.entries())
      if (
        exchange.sources.some((source) => this.sourceUnavailable(source, input.task, input.scopeId))
      ) {
        start = Math.max(start, session.activeStart + index + 1);
      }
    if (
      input.consumerKey !== 'REVIEW' &&
      (contextConsumer?.clearRevision ?? 0) > (session.clearRevision ?? 0)
    ) {
      const clearedHashes = new Set(
        contextConsumer!.clearActions
          ? contextConsumer!.clearActions
              .filter((action) => action.revision > (session.clearRevision ?? 0))
              .flatMap((action) => action.artifactHashes)
          : (contextConsumer!.clearArtifactHashes ?? []),
      );
      for (const [index, exchange] of exchanges.entries())
        if (exchange.sources.some((s) => clearedHashes.has(s.artifactHash)))
          start = Math.max(start, session.activeStart + index + 1);
      session.clearRevision = contextConsumer!.clearRevision!;
    }
    const currentInstructions = (index = start) =>
      index > originalActiveStart
        ? instructions +
          '\nHistory was shortened. Reconcile unfinished work with the latest user instructions and recorded outcomes. Check prior side effects before repeating an action.'
        : instructions;
    const currentUser = nativeUserWindow(
      this.store,
      this.artifacts,
      input.task.id,
      user,
      session.turns,
      start,
    );
    const limit = Math.min(input.inputCeiling, MAX_MODEL_CONTEXT_TOKENS);
    const target =
      history === 'KEEP' ? limit : Math.floor(limit * policy.manifest.context.capacityFraction);
    const projectHistory =
      root && packet && start < session.turns.length
        ? historicalProtocolProjection(user, input.task)
        : undefined;
    const forwarded = new Set<string>();
    // Only the selected window may contribute transport-only references.
    const messageViews = new WeakMap<ProviderRequest, Set<string>>();
    const chat =
      codingChat && !start && history !== 'REBASE' && tools && !controls.length
        ? fitCodingChat({
            ...input,
            prompt: user,
            originalPrompt: input.prompt,
            turns: session.turns,
            exchanges,
            tools,
            instructions,
            target,
            views: messageViews,
            editGuide: editGuide(this.store, this.artifacts, input.task.id, runId),
            readbackProjection: !session.turns.length || session.readbackProjection === true,
            memorySourcesClear: codingSourcesWithoutMemory(
              exchanges,
              this.store.getRecord<RuntimeContextView>('runtime-context-view', input.operationId),
            ),
          })
        : undefined;
    const fitted =
      chat ??
      fitNativeHistory(
        start,
        session.turns.length,
        target,
        (index, records, limits) => {
          const exchange = exchanges[index - originalActiveStart]!;
          const operationId = session.turns[index]!.operationId;
          return projectToolResults({
            exchange: projectHistory
              ? {
                  ...exchange,
                  user: projectHistory(exchange.user, (id, hash) =>
                    forwarded.add(JSON.stringify([operationId, id, hash])),
                  ),
                }
              : exchange,
            sourceOperationId: operationId,
            priceProfileHash: input.binding.priceProfileHash,
            priceProfile: input.priceProfile,
            artifacts: this.artifacts,
            pruning: records,
            limits,
          });
        },
        (index, retained, notes) => {
          return buildNativeConversation({
            coordinationSchema,
            provider: input.binding.provider,
            prompt: currentUser(index, notes),
            instructions: currentInstructions(index),
            maxOutputTokens: input.maxOutputTokens,
            exchanges: retained,
            ...(tools ? { tools } : {}),
            ...(controls.length ? { control: controls } : {}),
            ...(toolSchema ? { toolSchema } : {}),
          });
        },
        root && packet?.mode === 'coding' && tools
          ? (request) =>
              projectCodingTranscript(
                codingRecall ? codingRecallHeader(request) : request,
                input.task,
                messageViews,
                codingRecall,
              )
          : undefined,
      );
    start = fitted.start;
    const { request, estimated, pruning } = fitted;
    const overflow = estimated > target;
    if (estimated > limit)
      throw new HoraeError(
        'CONTEXT_REQUIRED_TOO_LARGE',
        'Required native context exceeds the model capacity',
      );
    const messageReferences = messageViews.get(request);
    const survivingSources = survivingNativeSources(
      exchanges.slice(start - originalActiveStart),
      session.turns.slice(start),
      pruning,
      forwarded,
      messageReferences,
    );
    if (start !== session.activeStart) {
      const from = session.activeStart;
      const shadowed = exchanges.slice(0, start - from);
      const retainedSources: CompactionSource[] = survivingSources.map((source) => ({
        id: source.id,
        kind: source.kind,
        artifactHash: source.artifactHash,
        exposure: source.exposure,
        turnId: null,
      }));
      const discarded: CompactionSource[] = shadowed.flatMap((exchange, index) =>
        exchange.sources.map((source) => ({
          id: source.id,
          kind: source.kind,
          artifactHash: source.artifactHash,
          exposure: source.exposure,
          turnId: session.turns[from + index]!.turnId,
        })),
      );
      let packet: Record<string, unknown> | null = null;
      try {
        const value = JSON.parse(user) as unknown;
        if (value && typeof value === 'object' && !Array.isArray(value))
          packet = value as Record<string, unknown>;
      } catch {
        packet = null;
      }
      const restore = compactionRestore({
        instructions: currentInstructions(),
        packet,
        toolNames: advertised,
        retainedSources,
      });
      const coverage = compactionCoverage({
        retainedTurns: session.turns.length - start,
        retainedSources,
        discarded,
        // A discarded original the surviving packet still names is a coverage gap.
        referencedHashes: [...new Set(user.match(/[a-f0-9]{64}/g) ?? [])],
      });
      const turns: CompactionTurn[] = shadowed.map((exchange, index) => {
        const names = new Map(exchange.completion.calls.map((call) => [call.id, call.name]));
        const turn = session.turns[from + index]!;
        return {
          seq: from + index,
          turnId: turn.turnId,
          operationId: turn.operationId,
          prompt: exchange.user,
          observations: exchange.results.map((result) => ({
            callId: result.callId,
            name: names.get(result.callId) ?? 'tool',
            failed: result.failed,
            artifactHash: exchange.pointers[result.callId] ?? null,
            content: result.content,
          })),
        };
      });
      const trigger: CompactionTrigger = overflow ? 'CONTEXT_OVERFLOW' : 'PRESSURE';
      const compactions = new CompactionAuthority(this.store, this.artifacts);
      const lockInput = {
        sessionId: id,
        taskId: input.task.id,
        consumerKey: input.consumerKey ?? 'main',
        trigger,
        baseRevision: session.revision,
        from,
        to: start,
        shadowed: session.turns
          .slice(from, start)
          .map((turn, index) => ({ seq: from + index, turnId: turn.turnId })),
      };
      const summaryInput: CompactionInput = {
        sessionId: id,
        trigger,
        from,
        to: start,
        turns,
        todo: restore.todo,
      };
      let lock = compactions.begin(lockInput);
      let text: CompactionText;
      if (compactions.autoSuspended(id)) {
        text = degradedCompactionText(summaryInput, 'the breaker stopped automatic summaries');
      } else {
        try {
          text = this.compactionProvider.summarize(summaryInput);
        } catch (error) {
          // A summary fault must not strand the task: the cut still happens, on pointers.
          compactions.failed(lock, error instanceof Error ? error.message : 'SUMMARY_FAILED');
          lock = compactions.begin(lockInput);
          text = degradedCompactionText(summaryInput, 'the summary provider failed');
        }
      }
      lock = compactions.summary(lock, { summary: text, coverage, restore });
      const view = this.artifacts.put(
        canonicalJson({
          version: 1,
          kind: 'paired-native-history-cut',
          sessionId: id,
          baseRevision: session.revision,
          from,
          to: start,
          retired: session.turns.slice(from, start),
          currentWorkPacketHash: digest(user),
          reason: 'capacity',
          sourceBoundary: boundaryHash,
          compactionId: lock.id,
          surfaceOp: 'REPLACE',
          summaryHash: lock.summaryHash,
          coverage,
          restore,
        }),
      );
      lock = compactions.view(lock, view.hash);
      const current = this.store.getRecord<NativeSession>('native-session', id);
      if (current && current.revision !== session.revision) {
        compactions.failed(lock, 'CONTEXT_VIEW_CONFLICT');
        throw new HoraeError(
          'CONTEXT_VIEW_CONFLICT',
          'New input or another completion superseded this compression',
        );
      }
      session.activeStart = start;
      session.revision++;
      // The session record moves first: the lock may claim COMMITTED only after the log agrees.
      this.store.putRecord('native-session', id, session);
      compactions.end(lock);
    }
    // Preserve references to any raw result IDs disclosed by older or fallback requests.
    if (!chat) delete session.readbackProjection;
    else if (!session.turns.length) session.readbackProjection = true;
    const promptHash = this.artifacts.put(currentUser(start, fitted.notes)).hash;
    this.store.putRecord('native-session', id, session);
    this.store.putRecord('native-pending', input.operationId, {
      sessionId: id,
      operationId: input.operationId,
      turnId: input.turnId,
      promptHash,
      advertisedTools: [...advertised],
      ...(chat?.readPeriod && { readPeriod: chat.readPeriod }),
    } satisfies NativePending);
    const kind = input.scopeId
      ? 'cluster-scope'
      : this.store.getRecord<{ architecture: string }>('task-runtime', input.task.id)
            ?.architecture === 'ULTRA'
        ? 'ultra-runtime'
        : 'single-runtime';
    const state = this.store.getRecord<Record<string, unknown>>(
      kind,
      input.scopeId ?? input.task.id,
    );
    if (state && (!input.consumerKey || input.consumerKey === 'root'))
      this.store.putRecord(kind, input.scopeId ?? input.task.id, {
        ...state,
        [kind === 'ultra-runtime' ? 'commanderSessionId' : 'sessionId']: id,
      });
    if (input.contextArtifactHash) {
      new RuntimeContextAuthority(this.store, this.artifacts).issue({
        ...input,
        contextArtifactHash: input.contextArtifactHash,
        request,
        sessionId: id,
        retainedNativeTurns: session.turns.slice(start),
        toolResultPruning: pruning,
        retainedSources: survivingSources,
        projectedReferences: messageReferences,
      });
    }
    return { request: { ...request, prompt: input.prompt }, sessionId: id };
  }

  commit(execution: ModelExecutionRecord, completionHash: string): void {
    const pending = this.store.getRecord<NativePending>('native-pending', execution.operationId);
    if (!pending || pending.sessionId !== execution.nativeSessionId)
      throw new HoraeError('NATIVE_SESSION_MISMATCH', 'Completion has no issued native session');
    const session = this.store.getRecord<NativeSession>('native-session', pending.sessionId)!;
    const completion = JSON.parse(
      this.artifacts.read(completionHash).toString('utf8'),
    ) as NativeCompletion;
    if (
      completion.provider !== execution.config.provider ||
      session.bindingHash !== digest(execution.binding)
    )
      throw new HoraeError(
        'NATIVE_PROVIDER_CHANGED',
        'Native completion differs from the frozen provider',
      );
    const previous = session.turns.find((t) => t.operationId === execution.operationId);
    if (previous) {
      if (previous.completionHash !== completionHash)
        throw new HoraeError('RESULT_CONFLICT', 'Native completion is immutable');
      return;
    }
    session.turns.push({
      operationId: execution.operationId,
      turnId: pending.turnId,
      promptHash: pending.promptHash,
      completionHash,
      ...(pending.readPeriod && { readPeriod: pending.readPeriod }),
      ...(pending.advertisedTools ? { advertisedTools: pending.advertisedTools } : {}),
    });
    session.revision++;
    this.store.putRecord('native-session', session.id, session);
  }

  private exchange(
    session: NativeSession,
    turn: SessionTurn,
    task: Task,
  ): ChatExchange & { sources: ContextSourceRef[] } {
    // Where each call's complete result still lives, so a pruned view keeps a pointer.
    const pointers: Record<string, string> = Object.create(null);
    const view = this.store.getRecord<RuntimeContextView>('runtime-context-view', turn.operationId);
    const sources: ContextSourceRef[] =
      view &&
      view.taskId === task.id &&
      view.scopeId === session.scopeId &&
      view.inputVersion === task.inputVersion &&
      view.contractVersion === task.contractVersion &&
      view.authorizationVersion === task.authorizationVersion
        ? [
            ...(view.ownSources ??
              view.sources.map((source) => ({ ...source, exposure: 'REFERENCE' as const }))),
          ]
        : [];
    const disclose = (id: string, artifactHash: string, content: string) =>
      sources.push({
        id,
        kind: 'tool',
        artifactHash,
        contentHash: createHash('sha256').update(content).digest('hex'),
        offsetBytes: 0,
        lengthBytes: Buffer.byteLength(content),
        exposure: 'CONTENT',
      });
    const { callPlan, ...completion } = JSON.parse(
      this.artifacts.read(turn.completionHash).toString('utf8'),
    ) as RecordedCompletion;
    const entries = replayNativeCalls(callPlan, completion, turn.operationId);
    const advertised = turn.advertisedTools ?? [];
    const user = this.artifacts.read(turn.promptHash).toString('utf8');
    const proposal = entries ? null : nativeToolProposal(completion, user, false, advertised);
    const rejected = proposal?.kind === 'progress' && !proposal.readDialogueReport;
    /**
     * A rejected batch still owes the model one observation per call: the exact
     * reason, never a fabricated result and never a success-shaped payload.
     */
    const legacy =
      !entries && completion.calls.length
        ? this.store
            .recordsForTask<UserToolRequest>('user-tool-request', session.taskId)
            .filter((r) => r.sourceOperationId === turn.operationId && r.taskId === session.taskId)
        : [];
    const admitted = entries ? [] : (isolatedReadCalls(completion, advertised) ?? completion.calls);
    const results = mapNativeResults(completion.calls, entries, pointers, (call, wireIndex) => {
      const entry = entries?.[wireIndex];
      if (entry && 'rejection' in entry)
        return { callId: call.id, content: entry.rejection, failed: true };
      const index = entry?.batchIndex ?? admitted.findIndex((item) => item.id === call.id);
      if (rejected || index < 0)
        return {
          callId: call.id,
          content: nativeToolRejection(call, advertised, proposal?.message),
          failed: true,
        };
      if (call.name === NATIVE_WORKSPACE_QUESTION && proposal?.kind === 'needs_input')
        return {
          callId: call.id,
          content: canonicalJson({
            status: 'REQUESTED',
            granted: false,
            message:
              'The question granted no permission. Check the current project and available tools before continuing.',
          }),
          failed: false,
        };
      if (call.name === NATIVE_HISTORY_FUNCTION)
        return nativeHistoryResult(this.store, session.taskId, turn, call.id, proposal);
      if (call.name === NATIVE_DIALOGUE_FUNCTION)
        return nativeDialogueResult(this.store, session.taskId, turn.turnId, call.id);
      if (call.name === NATIVE_REPORT_DELIVERY_FUNCTION)
        return nativeReportDeliveryResult(
          this.store,
          session.taskId,
          turn.turnId,
          call.id,
          proposal,
        );
      const resultId = session.scopeId
        ? scopedRequestId(turn.turnId, index)
        : rootRequestId(turn.operationId, index);
      const request = entry
        ? this.store.getRecord<UserToolRequest>('user-tool-request', resultId)
        : legacy.find((r) => (r.batchIndex ?? 0) === index);
      if (request) {
        if (entry)
          checkNativeReceipt(request, resultId, session.taskId, turn, index, entry.argsHash);
        if (['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED'].includes(request.state))
          throw new HoraeError('NATIVE_TOOL_RESULTS_PENDING', 'Native tools have not settled');
        const content = request.resultArtifactHash
          ? this.artifacts.read(request.resultArtifactHash).toString('utf8')
          : canonicalJson({ status: request.state, reason: request.reason });
        if (request.resultArtifactHash) {
          disclose(request.id, request.resultArtifactHash, content);
          pointers[call.id] = request.resultArtifactHash;
        }
        if (request.knowledge) sources.push(...knowledgeDisclosures(content, this.artifacts));
        return {
          callId: call.id,
          content,
          failed: request.state !== 'SUCCEEDED',
        };
      }
      const result = session.scopeId
        ? orderedScopeToolResults(this.store, session.scopeId).find(
            (r) => r.resultId === resultId || r.requestId === resultId,
          )
        : undefined;
      if (
        result &&
        entry &&
        (result.scopeId !== session.scopeId ||
          (result.taskId && result.taskId !== task.id) ||
          (result.call && digest(result.call) !== entry.argsHash))
      )
        throw new HoraeError(
          'TOOL_RESULT_SOURCE_MISMATCH',
          'Scoped result does not match this native call',
        );
      if (!result) {
        // An older build rejected this shape before creating a request. Only
        // downgrade a missing result with proof from that exact issued execution.
        const tool = index === 0 ? proposal?.tool : proposal?.toolBatch?.[index - 1];
        if (
          tool?.name === 'workspace.edit' &&
          tool.arguments.edits.some((e) => e.op === 'append' || e.op === 'patch' || e.op === 'copy')
        ) {
          const execution = this.store.getRecord<ModelExecutionRecord>(
            'model-execution',
            turn.operationId,
          );
          if (
            execution?.taskId === session.taskId &&
            execution.operationId === turn.operationId &&
            execution.nativeSessionId === session.id &&
            execution.turnId === turn.turnId
          ) {
            const unsupported = tool.arguments.edits.find(
              ({ op }) =>
                (op === 'append' || op === 'patch' || op === 'copy') &&
                issuedBeforeEdit(execution.request.prompt, op),
            );
            if (unsupported)
              return {
                callId: call.id,
                content: canonicalJson({
                  version: 1,
                  status: 'INVALID_ARGUMENTS',
                  executed: false,
                  tool: call.name,
                  reason:
                    'The issued workspace.edit schema did not support ' +
                    unsupported.op +
                    '. No edit was executed.',
                }),
                failed: true,
              };
          }
        }
        throw new HoraeError('NATIVE_TOOL_RESULTS_PENDING', 'Native scoped tool result is missing');
      }
      const content = this.artifacts.read(result.artifactHash).toString('utf8');
      pointers[call.id] = result.artifactHash;
      disclose(result.resultId ?? result.requestId ?? resultId, result.artifactHash, content);
      if (result.knowledge) sources.push(...knowledgeDisclosures(content, this.artifacts));
      let failed = false;
      try {
        failed = (JSON.parse(content) as { status?: string }).status !== 'OK';
      } catch {
        failed = true;
      }
      return { callId: call.id, content, failed };
    });
    const originalUser = replayNativeUser(user);
    return {
      originalUser,
      user: historicalAgentMdPrompt(originalUser, task.id),
      completion,
      results,
      sources,
      pointers,
      ...(entries && { slots: entries.map((e) => ('batchIndex' in e ? e.batchIndex : null)) }),
    };
  }
}
