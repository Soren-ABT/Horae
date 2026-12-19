import { createHash, randomUUID } from 'node:crypto';
import { modelTurnOperationId } from './model-turn-identity.js';
import {
  HoraeError,
  canonicalJson,
  type Task,
  type ModelExecutionRecord,
} from '../../contracts/src/index.js';
import {
  USER_TASK_LIMITS,
  type UserTaskState,
  type UserRunRecord,
  type UserTurnRecord,
  type UserNextTurnResult,
  type ToolCapabilityManifest,
} from '../../contracts/src/user-task.js';
import type {
  ReasoningWorkUnit,
  ReasoningAutoAdvisory,
  ReasoningConsumer,
} from '../../contracts/src/reasoning-assist.js';
import type { ClusterScope } from '../../contracts/src/cluster.js';
import type { CollaborationSlot } from '../../contracts/src/collaboration.js';
import type { TaskView } from '../../contracts/src/task-view.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import type { AgentMdManifest } from '../../contracts/src/agent-md.js';
import { taskAgentMd, agentMdPacket, projectedAgentMdManifest } from './agent-md-context.js';
import type { ReasoningAuthority } from './reasoning-state.js';
import { fitReasoningHistory, reasoningInputBudget } from './reasoning-history-window.js';
import { encodedPromptBytes } from './context-user-window.js';
import type { NativeSessionAuthority } from './native-session.js';
import { toolSchemaHash } from './tool-registry.js';
import { buildNativeConversation } from '../../providers/src/native-conversation.js';
interface ScopedReasoningRecords extends Pick<Store, 'getRecord'> {
  putRecord(kind: 'user-turn' | 'user-state' | 'user-run', id: string, value: unknown): void;
}
export interface PreparedTurnModel {
  view: TaskView;
  execution: ModelExecutionRecord | null;
}
export interface ScopedReasoningHost {
  reasonings(): Pick<
    ReasoningAuthority,
    | 'selectedScopes'
    | 'admit'
    | 'auto'
    | 'slot'
    | 'context'
    | 'marker'
    | 'issued'
    | 'dialogueContext'
    | 'stopDialogue'
  >;
  scopeSlot(taskId: string, scopeId: string): CollaborationSlot;
  rootReady(taskId: string, provider: CollaborationSlot['modelBinding']['provider']): boolean;
  capability(task: Task, turnId: string): ToolCapabilityManifest;
  nativePrepare: NativeSessionAuthority['prepare'];
  prepare(raw: unknown): PreparedTurnModel;
}
interface ScopedReasoningSelection {
  task: Task;
  run: UserRunRecord;
  state: UserTaskState;
  authority: ReturnType<ScopedReasoningHost['reasonings']>;
  unit: ReasoningWorkUnit | null;
  advisory: ReasoningAutoAdvisory | null;
  consumer: ReasoningConsumer;
  scope: ClusterScope | null;
  slot: CollaborationSlot;
  turnId: string;
  ordinal: number;
  turnKey: string;
  operationId: string;
  prompt: string;
  reasoning?: ReturnType<ReasoningAuthority['context']>;
  agentMd?: AgentMdManifest;
  dialogue?: ReturnType<ReasoningAuthority['dialogueContext']>;
}
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}
function scopedPrompt(packet: object, allowRecall: boolean) {
  const instruction =
    'reasoning' in packet
      ? 'You are a bounded local reasoning worker. Return JSON version:1, kind:candidate, message, frontier:{summary,nextSteps,unresolved}, reasoningReport:{result:RESOLVED_IN_SCOPE|PARTIAL|NEEDS_DATA|NO_GAIN,claims:[{id,text}],assumptions:[],unresolved:[]}. Claims remain unverified.' +
        ' Use only this scoped packet and its local stage sources. No tools, child agents, recursive reasoning, root completion or permission changes. If a manual stage lacks necessary input, return kind:needs_input with message and frontier.' +
        (allowRecall
          ? ' You may first return kind:recall with message, frontier and recallReasoningStages for the required local originals.'
          : '')
      : 'You are the original scope executor interpreting one unverified reasoning advisory. Return JSON version:1, kind:progress|needs_input, message, frontier:{summary,nextSteps,unresolved}, reasoningDisposition:{workUnitId,workUnitEpoch,reportArtifactHash,decision:USE_AS_HYPOTHESIS|RETAIN|REJECT|NEEDS_INPUT,reason}. Use the exact advisory IDs. NEEDS_INPUT requires kind:needs_input. No tools or recursive reasoning. This response cannot establish proof, root completion or permissions.';
  return (
    instruction +
    '\nBEGIN_SCOPED_REASONING_PACKET\n' +
    canonicalJson(packet) +
    '\nEND_SCOPED_REASONING_PACKET\n'
  );
}

/** Scope-local reasoning request construction; every obligation and consumer fence stays frozen. */
export class ScopedReasoningTurns {
  constructor(
    private records: ScopedReasoningRecords,
    private artifacts: Pick<ArtifactStore, 'read' | 'put'>,
    private host: ScopedReasoningHost,
  ) {}
  next(
    task: Task,
    run: UserRunRecord,
    state: UserTaskState,
    parallel = false,
  ): UserNextTurnResult | null {
    const authority = this.host.reasonings();
    const selected = authority
      .selectedScopes(task.id)
      .find(
        (u) =>
          u.consumer?.scopeId !== undefined &&
          (u.consumer.scopeId !== 'root' || !!u.dialogue) &&
          ['QUEUED', 'ACTIVE'].includes(u.state),
      );
    const unit = selected ? authority.admit(task, run, selected.consumer!.scopeId) : null;
    const pending = !unit
      ? authority
          .auto()
          .advisories(task.id)
          .find(
            (a) =>
              a.status === 'PENDING' &&
              a.consumer?.scopeId !== undefined &&
              a.consumer.scopeId !== 'root',
          )
      : null;
    const advisory = pending
      ? authority.auto().response(task, run, pending.consumer!.scopeId)
      : null;
    if (!unit && !advisory) return null;
    const consumer = (unit?.consumer ?? advisory?.consumer)!;
    const scope =
      consumer.scopeId === 'root'
        ? null
        : (this.records.getRecord<ClusterScope>('cluster-scope', consumer.scopeId) ?? null);
    if (consumer.scopeId !== 'root' && (!scope || scope.taskId !== task.id))
      fail('REASONING_CONSUMER_STALE', 'Scoped reasoning requires its original scope');
    const slot = unit ? authority.slot(unit) : this.host.scopeSlot(task.id, scope!.id);
    if (!this.host.rootReady(task.id, slot.modelBinding.provider)) return null;
    if (state.nextTurnOrdinal > USER_TASK_LIMITS.turns)
      fail('TASK_LIMIT', 'Task turn limit reached');
    const identity = () => {
      const turnId = randomUUID(),
        ordinal = state.nextTurnOrdinal,
        turnKey = `user-${ordinal}`;
      const operationId = modelTurnOperationId(task, turnKey);
      return { turnId, ordinal, turnKey, operationId };
    };
    if (unit?.dialogue) {
      let dialogue: ReturnType<ReasoningAuthority['dialogueContext']>;
      try {
        dialogue = authority.dialogueContext(task, unit);
      } catch (error) {
        if (!(error instanceof HoraeError)) throw error;
        authority.stopDialogue(task, unit, error.code);
        return null;
      }
      const issue = (packet: typeof dialogue) =>
        this.issue({
          task,
          run,
          state,
          authority,
          unit,
          advisory,
          consumer,
          scope,
          slot: authority.slot(unit, packet.marker.seat),
          ...identity(),
          prompt: packet.instructions + '\n\n' + packet.packet,
          ...(packet.agentMd ? { agentMd: packet.agentMd } : {}),
          dialogue: packet,
        });
      const first = issue(dialogue);
      if (
        !parallel ||
        run.stepsAllocated >= run.maxSteps ||
        (unit.dialogue.directed &&
          (dialogue.marker.routing || !unit.dialogue.rounds.at(-1)?.independent)) ||
        dialogue.marker.verification ||
        dialogue.marker.seat !== 'A' ||
        !!unit.dialogue.rounds.at(-1)?.replies.B ||
        state.nextTurnOrdinal > USER_TASK_LIMITS.turns ||
        !this.host.rootReady(task.id, unit.dialogue.slots.B.modelBinding.provider)
      )
        return first;
      Object.assign(task, first.view.task);
      const second = issue(authority.dialogueContext(task, unit, 'B'));
      return {
        ...first,
        view: second.view,
        parallel: [{ turn: second.turn!, execution: second.execution! }],
      };
    }
    const { turnId, ordinal, turnKey, operationId } = identity();
    const instructions = taskAgentMd(
      this.records,
      this.artifacts,
      task.id,
      {
        role: 'reasoning',
        mode: task.mode,
        tools: [],
        paths: scope!.writePaths,
        question: unit?.question ?? '',
      },
      run.id,
    );
    const reasoning = unit ? authority.context(unit) : undefined;
    const packet = {
      version: 1,
      taskId: task.id,
      agentMd: agentMdPacket(instructions, false),
      consumer,
      readOnly: true,
      task: JSON.parse(this.artifacts.read(scope!.packetArtifactHash).toString('utf8')),
      frontier: scope!.frontier,
      ...(reasoning ? { reasoning } : { advisory: authority.auto().context(task, scope!.id) }),
    };
    const render = () => scopedPrompt(packet, !!reasoning?.localHistoryWindow);
    const limit = reasoningInputBudget(slot);
    const measure = (prompt: string) =>
      encodedPromptBytes(prompt, slot.modelBinding.adapterProfile === 'native-client-tools-v1');
    const prompt = reasoning ? fitReasoningHistory(reasoning, limit, render, measure) : render();
    if (measure(prompt) > limit)
      fail('REASONING_CONTEXT_TOO_LARGE', 'Scoped reasoning context exceeds its bounded packet');
    return this.issue({
      task,
      run,
      state,
      authority,
      unit,
      advisory,
      consumer,
      scope,
      slot,
      turnId,
      ordinal,
      turnKey,
      operationId,
      prompt,
      ...(reasoning ? { reasoning } : {}),
      agentMd: projectedAgentMdManifest(instructions, packet.agentMd),
    });
  }

  private issue(selection: ScopedReasoningSelection): UserNextTurnResult {
    const {
      task,
      run,
      state,
      authority,
      unit,
      advisory,
      consumer,
      scope,
      slot,
      turnId,
      ordinal,
      turnKey,
      operationId,
      prompt,
      dialogue,
    } = selection;
    const contextArtifact = this.artifacts.put(
      canonicalJson({
        prompt,
        manifest: {
          promptHash: createHash('sha256').update(prompt).digest('hex'),
          ...(selection.agentMd ? { agentMd: selection.agentMd } : {}),
          consumer,
          ...(dialogue
            ? { dialogue: dialogue.marker, dialogueSources: dialogue.visibleSourceIds }
            : unit
              ? { reasoning: selection.reasoning }
              : { reasoningAutoAdvisory: authority.auto().context(task, scope!.id) }),
        },
      }),
    );
    const capabilities = this.host.capability(task, turnId);
    const web =
      dialogue && 'webSearchRevision' in dialogue ? dialogue.webSearchRevision : undefined;
    capabilities.allowedTools = typeof web === 'number' ? ['net.search'] : [];
    if (dialogue) {
      capabilities.advertisedTools = [...capabilities.allowedTools];
      if (typeof web === 'number') capabilities.webSearchRevision = web;
      else delete capabilities.webSearchRevision;
    }
    delete capabilities.research;
    capabilities.schemaHash = toolSchemaHash(capabilities.allowedTools);
    const capabilityArtifact = this.artifacts.put(canonicalJson(capabilities));
    const native = dialogue
      ? {
          request:
            slot.modelBinding.adapterProfile === 'native-client-tools-v1'
              ? {
                  ...buildNativeConversation({
                    provider: slot.modelBinding.provider,
                    instructions: dialogue.instructions,
                    prompt: dialogue.packet,
                    exchanges: [],
                    maxOutputTokens: slot.maxOutputTokens,
                  }),
                  prompt,
                }
              : {
                  prompt,
                  maxOutputTokens: slot.maxOutputTokens,
                },
          sessionId: undefined,
        }
      : this.host.nativePrepare({
          task,
          scopeId: scope?.id ?? null,
          scopeEpoch: scope?.epoch ?? consumer.epoch,
          turnId,
          operationId,
          binding: slot.modelBinding,
          prompt,
          contextArtifactHash: contextArtifact.hash,
          maxOutputTokens: slot.maxOutputTokens,
          inputCeiling: slot.priceProfile.inputTokenCeiling,
          priceProfile: slot.priceProfile,
          consumerKey: unit?.workUnitId ?? advisory!.workUnitId,
        });
    const request = this.artifacts.put(
      canonicalJson({
        version: 1,
        kind: 'model-text-request',
        taskId: task.id,
        turnId,
        contextArtifactHash: contextArtifact.hash,
        inputVersion: task.inputVersion,
        contractVersion: task.contractVersion,
        logicalTurnId: turnKey,
        connectionId: slot.modelBinding.connectionId,
        connectionRevision: slot.modelBinding.connectionRevision,
        priceProfileHash: slot.modelBinding.priceProfileHash,
        request:
          dialogue && 'images' in dialogue && dialogue.images?.length
            ? { ...native.request, images: dialogue.images }
            : native.request,
        ...(native.sessionId ? { nativeSessionId: native.sessionId } : {}),
      }),
    );
    const turn: UserTurnRecord = {
      ...(unit
        ? { reasoning: authority.marker(unit, dialogue?.marker) }
        : { reasoningAdvisory: authority.auto().marker(advisory!) }),
      id: turnId,
      taskId: task.id,
      runId: run.id,
      ordinal,
      turnKey,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      operationId,
      status: 'ADMITTED',
      startedAt: new Date().toISOString(),
      contextArtifactHash: contextArtifact.hash,
      requestArtifactHash: request.hash,
      responseArtifactHash: null,
      proposalKind: null,
      capabilityManifestHash: capabilityArtifact.hash,
      evidenceFingerprint: consumer.premiseVersion,
    };
    this.records.putRecord('user-turn', turn.id, turn);
    const prepared = this.host.prepare({
      id: randomUUID(),
      taskId: task.id,
      ownerEpoch: task.ownerEpoch,
      expectedRevision: task.revision,
      operationId,
      turnKey,
      connectionId: slot.modelBinding.connectionId,
      connectionRevision: slot.modelBinding.connectionRevision,
      requestArtifactHash: request.hash,
      priceProfile: slot.priceProfile,
      expectedPriceProfileHash: slot.modelBinding.priceProfileHash,
      maxOutputTokens: slot.maxOutputTokens,
    });
    if (!prepared.execution) fail('BUDGET_EXCEEDED', 'Scoped reasoning could not reserve a call');
    if (unit) authority.issued(unit);
    if (advisory) authority.auto().issued(advisory, turn);
    run.stepsAllocated++;
    state.nextTurnOrdinal++;
    this.records.putRecord('user-run', run.id, run);
    this.records.putRecord('user-state', task.id, state);
    return { view: prepared.view, run, turn, execution: prepared.execution };
  }
}
