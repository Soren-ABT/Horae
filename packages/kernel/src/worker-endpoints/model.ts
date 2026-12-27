import {
  completedNativeItems,
  NativeCompletionError,
  type NativeCompletion,
} from '../../../providers/src/native-conversation.js';
import { advertisedToolsInPrompt, nativeToolProposal } from '../native-session.js';
import { recordNativeCalls } from '../native-call-plan.js';
import {
  advertisedNativeControls,
  bindNativeCallGrants,
  missingNativeCall,
} from '../native-tool-proposal.js';
import { hasNativeDialogueFunction } from '../native-dialogue-control.js';
import { publicReplyFrame } from '../../../contracts/src/public-reply-frame.js';
import { OverloadReceipt } from '../model-rate-limit.js';
import { nativeTextCandidate } from '../native-text-candidate.js';
import {
  absentChatCall,
  contradictoryChatFinish,
  containsCallOrRefusal,
  interruptedNativeWrite,
} from '../native-write-interruption.js';
import { closedTextEdit } from '../tool-recovery.js';
import { settledReasoningSummaryDetails } from '../../../providers/src/public-reasoning-summary.js';
import { randomUUID } from 'node:crypto';
import { ArtifactStore, StreamSpool } from '../../../storage/src/index.js';
import { Engine } from '../engine.js';
import { MODEL_REASONING_CRITERION, reasoningCertificatePrompt } from '../model-contract.js';
import { ConnectionRecordSchema } from '../../../contracts/src/connections.js';
import {
  type ModelExecutionRecord,
  IdentifierSchema,
  HoraeError,
  ModelResultSchema,
  RealModelBindingSchema,
  canonicalJson,
} from '../../../contracts/src/index.js';
import {
  ControlModelCreateInputSchema,
  type ModelTaskPlan,
  type ModelTaskPlanRecord,
} from '../../../contracts/src/model-task-plan.js';
import {
  collectModelEvidence,
  MODEL_STREAM_LIMITS,
  type ModelEvidence,
} from '../../../providers/src/evidence.js';
import {
  ModelStreamTimingRecordSchema,
  type ModelStreamTiming,
} from '../../../contracts/src/session-timing.js';
import { AnswerTextStream } from '../../../contracts/src/answer-text-stream.js';
import { allowsAssistantPreview } from '../../../contracts/src/assistant-preview.js';
import type { UserTurnRecord } from '../../../contracts/src/user-task-records.js';
import { responseScopeMatches } from '../../../providers/src/response-scope.js';
import { ModelFailureSchema, type ModelFailure } from '../../../contracts/src/model-execution.js';
import {
  createPriceProfile,
  estimateReservation,
  settleUsage,
  type BillingResult,
} from '../../../providers/src/billing.js';
import { OFFICIAL_ENDPOINTS } from '../../../providers/src/types.js';
import type { Store } from '../../../storage/src/index.js';
import { controlIdentity } from '../worker-control-receipts.js';

export interface ModelRequestsPorts {
  store: Store;
  artifacts: ArtifactStore;
  owner: { id: string; epoch: number };
  controlReceipt: (raw: unknown) => { found: false } | { found: true; result: unknown };
  modelTaskPlan: (taskId: string) => ModelTaskPlan | null;
  dataDir: string;
  engine: Pick<
    Engine,
    | 'modelPrepare'
    | 'modelRelease'
    | 'modelGet'
    | 'modelUnknown'
    | 'modelResult'
    | 'command'
    | 'view'
  >;
}

/** Replay only existing sealed receipts. A missing journal leaves its operation unresolved. */
export async function recoverChatRequestFailures(
  store: Store,
  settle: (payload: unknown) => unknown,
) {
  const rows = store.db
    .prepare<
      [],
      { taskId: string; operationId: string; streamArtifactHash: string; ownerEpoch: number }
    >(
      `
    SELECT json_extract(r.json,'$.taskId') taskId,r.id operationId,json_extract(t.json,'$.ownerEpoch') ownerEpoch,
      json_extract(r.json,'$.streamArtifactHash') streamArtifactHash
    FROM records r JOIN records op ON op.kind='operation' AND op.id=r.id
    JOIN records root ON root.kind='user-root' AND root.id=json_extract(r.json,'$.taskId')
    JOIN records t ON t.kind='task' AND t.id=root.id
    WHERE r.kind='model-result' AND json_extract(op.json,'$.status')='UNKNOWN'
      AND json_extract(r.json,'$.terminal')=0 AND json_extract(r.json,'$.hasErrors')=1
      AND json_extract(r.json,'$.failure') IS NULL
      AND json_extract(r.json,'$.timing.providerFirstEventAt') IS NULL
  `,
    )
    .all();
  for (const row of rows) {
    try {
      await settle({ ...row, id: randomUUID() });
    } catch {
      // An absent or unverifiable legacy recording cannot release an unknown reservation.
    }
    await new Promise<void>((done) => setImmediate(done));
  }
}

function streamBilling(
  execution: ModelExecutionRecord,
  evidence: ModelEvidence,
  events: unknown[],
  terminal: boolean,
  requestRejected: boolean,
): BillingResult {
  const { provider, model, adapterProfile } = execution.binding;
  const profile = createPriceProfile(execution.priceProfile);
  if (terminal) {
    const reason = !evidence.responseShapeSupported
      ? 'UNSUPPORTED_DIMENSION'
      : !responseScopeMatches(provider, model, events, profile.unit, adapterProfile)
        ? 'PROFILE_MISMATCH'
        : null;
    if (reason)
      return {
        status: 'UNKNOWN',
        costMicroUsd: null,
        reason,
        profileHash: execution.priceProfileHash,
      };
  }
  return settleUsage(profile, {
    provider,
    model,
    requestShape: adapterProfile,
    // A pre-stream refusal uses one request allowance. External monetary charges require usage evidence.
    terminal: terminal || (requestRejected && profile.unit === 'modelCalls'),
    nativeUsage: evidence.nativeUsage,
  });
}

function turnPresentation(
  execution: ModelExecutionRecord,
  turn: UserTurnRecord | undefined | null,
  evidence: ModelEvidence,
  events: unknown[],
  interrupted: boolean,
  toolProtocolError: boolean,
): ReturnType<typeof settledReasoningSummaryDetails> & { partial?: string } {
  if (!turn || !allowsAssistantPreview(turn)) return {};
  if (interrupted) {
    const partial = new AnswerTextStream(
      hasNativeDialogueFunction(execution.request.native),
      !!execution.request.native,
    ).push(evidence.candidateText);
    return { partial };
  }
  if (
    toolProtocolError ||
    execution.binding.provider !== 'openai' ||
    (evidence.reason !== 'complete' && evidence.reason !== 'tool_calls')
  )
    return {};
  return settledReasoningSummaryDetails(events);
}

function streamBinding(operationId: string, taskId: string, execution: ModelExecutionRecord) {
  return canonicalJson({
    type: 'model-request',
    version: 1,
    operationId,
    taskId,
    requestArtifactHash: execution.requestArtifactHash,
    priceProfileHash: execution.priceProfileHash,
  });
}

function interruptedOutput(
  execution: ModelExecutionRecord,
  evidence: ModelEvidence,
  events: unknown[],
  intact: boolean,
  partial?: string,
) {
  if (!intact) return {};
  if (evidence.contextWindowExceeded) return { contextWindowExceeded: true as const };
  if (evidence.reason !== 'truncated') return {};
  if (interruptedNativeWrite(execution.request.native, events, execution.request))
    return { nativeWriteTruncated: true as const };
  if (evidence.hasToolCalls || containsCallOrRefusal(events)) return {};
  if (!execution.request.native && closedTextEdit(evidence.candidateText))
    return { textWriteTruncated: true as const };
  if (partial === evidence.candidateText && partial.trim().length >= 32)
    return { answerInterrupted: true as const };
  return {};
}

function currentNativeProposal(
  completion: NativeCompletion,
  request: ModelExecutionRecord['request'],
  reason: string,
) {
  return nativeToolProposal(completion, request.prompt, reason === 'continuation', [
    ...advertisedToolsInPrompt(request.prompt),
    ...advertisedNativeControls(request.native),
  ]);
}

function readNativeCompletion(
  execution: ModelExecutionRecord,
  evidence: ModelEvidence,
  events: unknown[],
  terminal: boolean,
  hasErrors: boolean,
  recovered: boolean,
) {
  let nativeCompletion: NativeCompletion | null = null;
  let toolProtocolError =
    terminal &&
    (evidence.toolProtocolError === true ||
      (!hasErrors && evidence.reason === 'tool_calls' && !execution.request.native));
  if (
    execution.request.native &&
    terminal &&
    !hasErrors &&
    ['complete', 'tool_calls', 'continuation'].includes(evidence.reason)
  ) {
    try {
      nativeCompletion = bindNativeCallGrants(
        completedNativeItems(execution.binding.provider, events),
        execution.request,
        !recovered && !toolProtocolError && evidence.reason === 'tool_calls',
      );
      toolProtocolError ||= missingNativeCall(
        nativeCompletion,
        evidence.reason,
        evidence.candidateText,
      );
    } catch (error) {
      if (!(error instanceof NativeCompletionError)) throw error;
      toolProtocolError = true;
    }
  }
  return { nativeCompletion, toolProtocolError };
}

// A caller may abort in its observer before the SDK emits a finish frame.
// Preserve the first failure except when a cancellation supersedes a window diagnosis.
function recordedFailure(previous: ModelFailure | undefined, raw: unknown) {
  if (previous && previous.code !== 'CONTEXT_WINDOW_EXCEEDED') return previous;
  const next = ModelFailureSchema.safeParse(raw).data;
  return !previous || next?.code === 'CANCELLED' ? next : previous;
}

// A thought-only response may be retried. A refusal, hidden tool call or
// exhausted context is a different outcome even when its visible text is empty.
function emptyPublicReply(
  evidence: ModelEvidence,
  events: unknown[],
  completion: NativeCompletion | null,
  request: ModelExecutionRecord['request'],
) {
  return (
    !evidence.hasToolCalls &&
    !evidence.contextWindowExceeded &&
    !completion?.calls.length &&
    ['complete', 'truncated'].includes(evidence.reason) &&
    (!evidence.candidateText.trim() ||
      (!request.native &&
        request.prompt.includes('BEGIN_TASK_PACKET\n') &&
        publicReplyFrame(evidence.candidateText)?.kind === 'echo')) &&
    !containsCallOrRefusal(events)
  );
}

async function readStreamFacts(
  ports: ModelRequestsPorts,
  input: ReturnType<typeof ModelResultSchema.parse>,
  execution: ModelExecutionRecord,
) {
  const events: unknown[] = [];
  let timing: ModelStreamTiming | undefined;
  let failure: ModelFailure | undefined;
  const overload = new OverloadReceipt(execution);
  let sawProviderOutput = false;
  const { value: evidence, manifest } = await StreamSpool.consume(
    ports.dataDir,
    input.operationId,
    (entries) => {
      const first = entries.next();
      if (
        first.done ||
        canonicalJson(first.value.event) !==
          streamBinding(input.operationId, input.taskId, execution)
      )
        throw new Error('MODEL_STREAM_BINDING_MISMATCH');
      function* providerFrames() {
        for (const { event } of entries) {
          if (event && typeof event === 'object' && !Array.isArray(event)) {
            overload.observe(event);
            if (['native', 'text', 'usage', 'tool'].includes(String(event.type)))
              sawProviderOutput = true;
            if (event.type === 'native') events.push(event);
            else if (event.type === 'error') {
              failure = recordedFailure(failure, event.error);
            } else if (event.type === 'model-timing') {
              const parsed = ModelStreamTimingRecordSchema.safeParse(event);
              if (parsed.success) timing = parsed.data.timing;
            }
          }
          yield event;
        }
      }
      return collectModelEvidence(
        execution.binding.provider,
        providerFrames(),
        execution.binding.adapterProfile,
        !!execution.turnId,
      );
    },
    { artifactHash: input.streamArtifactHash, ceiling: MODEL_STREAM_LIMITS },
  );
  const terminal =
    evidence.terminal && (!manifest.recovery || manifest.recovery.sourceIntegrity === 'valid');
  const hasErrors = manifest.state !== 'completed' || evidence.hasErrors;
  if (failure?.code === 'CONTEXT_WINDOW_EXCEEDED' && evidence.reason === 'cancelled')
    failure = { code: 'CANCELLED', status: null };
  const requestRejected =
    !terminal &&
    hasErrors &&
    !sawProviderOutput &&
    manifest.state === 'completed' &&
    !manifest.recovery &&
    ([400, 401, 402, 403, 404, 413, 415, 422, 429].includes(failure?.status ?? 0) ||
      overload.confirms(failure));
  return { events, timing, failure, evidence, manifest, terminal, hasErrors, requestRejected };
}

async function handleModelResult(ports: ModelRequestsPorts, payload?: unknown): Promise<unknown> {
  canonicalJson(payload);
  const input = ModelResultSchema.parse(payload);
  const execution = ports.engine.modelGet({
    taskId: input.taskId,
    operationId: input.operationId,
  });
  if (!execution) throw new Error('MODEL_OPERATION_NOT_FOUND');
  const { events, timing, failure, evidence, manifest, terminal, hasErrors, requestRejected } =
    await readStreamFacts(ports, input, execution);
  const billing = streamBilling(execution, evidence, events, terminal, requestRejected);
  const { nativeCompletion, toolProtocolError } = readNativeCompletion(
    execution,
    evidence,
    events,
    terminal,
    hasErrors,
    !!manifest.recovery,
  );
  const intact = terminal && !hasErrors && !toolProtocolError && !manifest.recovery;
  const emptyReply =
    !!execution.turnId &&
    intact &&
    !failure &&
    emptyPublicReply(evidence, events, nativeCompletion, execution.request);
  const nativeProposal =
    nativeCompletion && !toolProtocolError
      ? currentNativeProposal(nativeCompletion, execution.request, evidence.reason)
      : null;
  const nativeArtifact =
    nativeCompletion && !emptyReply
      ? ports.artifacts.put(
          canonicalJson(
            recordNativeCalls(
              nativeCompletion,
              nativeProposal,
              execution.operationId,
              advertisedToolsInPrompt(execution.request.prompt),
            ),
          ),
        )
      : null;
  const candidateJson =
    nativeProposal || !terminal || hasErrors || toolProtocolError || evidence.reason !== 'complete'
      ? null
      : nativeTextCandidate(execution.request, evidence.candidateJson, evidence.candidateText);
  const candidate = nativeProposal
    ? ports.artifacts.put(canonicalJson(nativeProposal))
    : terminal && !hasErrors && candidateJson !== null
      ? ports.artifacts.put(candidateJson)
      : undefined;
  const response =
    terminal && !hasErrors && !emptyReply && evidence.candidateText
      ? ports.artifacts.put(evidence.candidateText)
      : undefined;
  const turn = execution.turnId
    ? ports.store.getRecord<UserTurnRecord>('user-turn', execution.turnId)
    : null;
  const interrupted = !terminal || hasErrors || evidence.reason === 'truncated';
  const { partial, ...summary } = turnPresentation(
    execution,
    turn,
    evidence,
    events,
    interrupted,
    toolProtocolError,
  );
  return ports.engine.modelResult(input, {
    ...(emptyReply ? { emptyReply: true as const } : summary),
    ...protocolRecoveryHint(
      execution,
      events,
      toolProtocolError && !hasErrors && !manifest.recovery,
      nativeCompletion,
      evidence,
    ),
    ...interruptedOutput(execution, evidence, events, intact, partial),
    ...(partial?.trim() ? { partialResponseArtifactHash: ports.artifacts.put(partial).hash } : {}),
    ...(nativeArtifact ? { nativeCompletionHash: nativeArtifact.hash } : {}),
    nativeUsage: evidence.nativeUsage,
    reason: evidence.reason,
    ...(failure && hasErrors ? { failure } : {}),
    ...(hasErrors &&
      failure?.code === 'CONTEXT_WINDOW_EXCEEDED' && { contextWindowExceeded: true as const }),
    ...(requestRejected ? { requestRejected: true as const } : {}),
    ...(failure?.status === 402 && !terminal && hasErrors
      ? { paymentRequired: true as const }
      : {}),
    terminal,
    hasErrors: hasErrors || toolProtocolError || emptyReply,
    ...(toolProtocolError && { toolProtocolError: true as const }),
    billing,
    streamArtifactHash: input.streamArtifactHash,
    ...(timing ? { timing } : {}),
    ...(candidate ? { candidateArtifactHash: candidate.hash } : {}),
    ...(response ? { responseArtifactHash: response.hash } : {}),
  });
}

async function handleModelCreate(
  ports: ModelRequestsPorts,
  requestPayload?: unknown,
): Promise<unknown> {
  let result: unknown;
  canonicalJson(requestPayload);
  const input = ControlModelCreateInputSchema.parse(requestPayload);
  result = ports.store.transaction(() => {
    ports.store.assertOwner(ports.owner.id, ports.owner.epoch, Date.now());
    const previous = ports.controlReceipt(input);
    if (previous.found) return { result: previous.result, applied: false };
    const raw = ports.store.getRecord('connection', input.connectionId);
    const connection = raw === undefined ? null : ConnectionRecordSchema.parse(raw);
    if (!connection || connection.deleted || connection.revision !== input.connectionRevision)
      throw new HoraeError('CONFIG_CHANGED', 'Selected connection revision is unavailable');
    const profile = createPriceProfile(input.priceProfile);
    if (profile.provider !== connection.provider || profile.model !== connection.model)
      throw new HoraeError('PROFILE_MISMATCH', 'Prices do not match the selected model');
    if (input.prompt !== reasoningCertificatePrompt())
      throw new HoraeError('MODEL_PLAN_MISMATCH', 'Request differs from the public proof contract');
    const estimate = estimateReservation(profile);
    const binding = RealModelBindingSchema.parse({
      provider: connection.provider,
      model: connection.model,
      revision: 1,
      connectionId: connection.id,
      connectionRevision: connection.revision,
      endpoint: new URL(connection.baseUrl ?? OFFICIAL_ENDPOINTS[connection.provider]).href.replace(
        /\/$/,
        '',
      ),
      adapterProfile: 'text-single-standard-no-tools-v1',
      ...(connection.parameters ? { parameters: connection.parameters } : {}),
      priceProfileId: profile.id,
      priceProfileRevision: profile.revision,
      priceProfileHash: estimate.profileHash,
    });
    const plan: ModelTaskPlanRecord = {
      taskId: input.taskId,
      kind: 'reasoning-certificate',
      prompt: input.prompt,
      modelBinding: binding,
      priceProfile: profile,
      maxOutputTokens: input.maxOutputTokens,
      reservation: {
        reserveMicroUsd: estimate.reserveMicroUsd,
        profileHash: estimate.profileHash,
        unit: estimate.unit,
        guarantee: estimate.guarantee,
        externalValidationRequired: estimate.externalValidationRequired,
      },
    };
    const value = ports.engine.command({
      id: randomUUID(),
      protocolVersion: 1,
      type: 'task.create',
      payload: {
        taskId: input.taskId,
        title: input.title,
        mode: 'reasoning',
        budgetLimit: input.budgetMicroUsd,
        budgetUnit: profile.unit,
        criteria: [MODEL_REASONING_CRITERION],
        allowedCapabilities: ['model.generate'],
        modelBinding: binding,
      },
    });
    ports.store.putRecord('model-task-plan', input.taskId, plan);
    const identity = controlIdentity(input);
    ports.store.putReceipt(identity.id, identity.hash, value);
    return { result: value, applied: true };
  });
  return result;
}

async function handleModelRun(ports: ModelRequestsPorts, payload?: unknown): Promise<unknown> {
  let result: unknown;
  const input = payload as { id: string; hash: string; taskId: string };
  const taskId = IdentifierSchema.parse(input.taskId);
  result = ports.store.transaction(() => {
    ports.store.assertOwner(ports.owner.id, ports.owner.epoch, Date.now());
    const previous = ports.controlReceipt(input);
    if (previous.found) return { result: previous.result, applied: false };
    if (!ports.modelTaskPlan(taskId))
      throw new HoraeError('MODEL_PLAN_REQUIRED', 'No durable model execution plan exists');
    const value = ports.engine.view(taskId);
    const identity = controlIdentity(input);
    ports.store.putReceipt(identity.id, identity.hash, value);
    return { result: value, applied: true };
  });
  return result;
}
export const ModelRequests = {
  'model.prepare': async (ports: ModelRequestsPorts, payload?: unknown) =>
    ports.engine.modelPrepare(payload),
  'model.release': async (ports: ModelRequestsPorts, payload?: unknown) =>
    ports.engine.modelRelease(payload),
  'model.get': async (ports: ModelRequestsPorts, payload?: unknown) =>
    ports.engine.modelGet(payload),
  'model.unknown': async (ports: ModelRequestsPorts, payload?: unknown) =>
    ports.engine.modelUnknown(payload),
  'model.result': handleModelResult,
  'control.modelCreate': handleModelCreate,
  'control.modelTaskPlan': async (ports: ModelRequestsPorts, payload?: unknown) =>
    ports.store.transaction(() => {
      ports.store.assertOwner(ports.owner.id, ports.owner.epoch, Date.now());
      return ports.modelTaskPlan(IdentifierSchema.parse(payload));
    }),
  'control.modelRun': handleModelRun,
};

function protocolRecoveryHint(
  execution: ModelExecutionRecord,
  events: unknown[],
  intactError: boolean,
  nativeCompletion: NativeCompletion | null,
  evidence: ModelEvidence,
) {
  if (!intactError || !execution.request.native) return {};
  if (!nativeCompletion && contradictoryChatFinish(events))
    return { nativeToolDiscarded: true as const };
  return nativeCompletion?.calls.length === 0 || (!evidence.hasToolCalls && absentChatCall(events))
    ? { nativeToolAbsent: true as const }
    : {};
}
