import { completedNativeItems } from '../../../providers/src/native-conversation.js';
import { advertisedToolsInPrompt, nativeToolProposal } from '../native-session.js';
import { advertisedNativeControls } from '../native-tool-proposal.js';
import { nativeTextCandidate } from '../native-text-candidate.js';
import { randomUUID } from 'node:crypto';
import { ArtifactStore, StreamSpool } from '../../../storage/src/index.js';
import { Engine } from '../engine.js';
import { MODEL_REASONING_CRITERION, reasoningCertificatePrompt } from '../model-contract.js';
import { ConnectionRecordSchema } from '../../../contracts/src/connections.js';
import {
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
import { collectModelEvidence, MODEL_STREAM_LIMITS } from '../../../providers/src/evidence.js';
import {
  ModelStreamTimingRecordSchema,
  type ModelStreamTiming,
} from '../../../contracts/src/session-timing.js';
import { responseScopeMatches } from '../../../providers/src/response-scope.js';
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

async function handleModelResult(ports: ModelRequestsPorts, payload?: unknown): Promise<unknown> {
  let result: unknown;
  canonicalJson(payload);
  const input = ModelResultSchema.parse(payload);
  const execution = ports.engine.modelGet({
    taskId: input.taskId,
    operationId: input.operationId,
  });
  if (!execution) throw new Error('MODEL_OPERATION_NOT_FOUND');
  const events: unknown[] = [];
  let timing: ModelStreamTiming | undefined;
  let paymentRequired = false;
  const { value: evidence, manifest } = await StreamSpool.consume(
    ports.dataDir,
    input.operationId,
    (entries) => {
      const first = entries.next();
      if (
        first.done ||
        canonicalJson(first.value.event) !==
          canonicalJson({
            type: 'model-request',
            version: 1,
            operationId: input.operationId,
            taskId: input.taskId,
            requestArtifactHash: execution.requestArtifactHash,
            priceProfileHash: execution.priceProfileHash,
          })
      )
        throw new Error('MODEL_STREAM_BINDING_MISMATCH');
      function* providerFrames() {
        for (const { event } of entries) {
          if (event && typeof event === 'object' && !Array.isArray(event)) {
            if (event.type === 'native') events.push(event);
            else if (event.type === 'error') {
              const detail = event.error;
              if (detail && typeof detail === 'object' && !Array.isArray(detail))
                paymentRequired ||= detail.status === 402 && detail.code === 'INVALID_REQUEST';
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
      );
    },
    { artifactHash: input.streamArtifactHash, ceiling: MODEL_STREAM_LIMITS },
  );
  const terminal =
    evidence.terminal && (!manifest.recovery || manifest.recovery.sourceIntegrity === 'valid');
  const hasErrors = manifest.state !== 'completed' || evidence.hasErrors;
  const billing: BillingResult =
    terminal && !evidence.responseShapeSupported
      ? {
          status: 'UNKNOWN',
          costMicroUsd: null,
          reason: 'UNSUPPORTED_DIMENSION',
          profileHash: execution.priceProfileHash,
        }
      : terminal &&
          !responseScopeMatches(
            execution.binding.provider,
            execution.binding.model,
            events,
            createPriceProfile(execution.priceProfile).unit,
            execution.binding.adapterProfile,
          )
        ? {
            status: 'UNKNOWN',
            costMicroUsd: null,
            reason: 'PROFILE_MISMATCH',
            profileHash: execution.priceProfileHash,
          }
        : settleUsage(execution.priceProfile, {
            provider: execution.binding.provider,
            model: execution.binding.model,
            requestShape: execution.binding.adapterProfile,
            terminal,
            nativeUsage: evidence.nativeUsage,
          });
  const nativeCompletion =
    execution.request.native &&
    terminal &&
    !hasErrors &&
    ['complete', 'tool_calls', 'continuation'].includes(evidence.reason)
      ? completedNativeItems(execution.binding.provider, events)
      : null;
  const nativeProposal = nativeCompletion
    ? nativeToolProposal(
        nativeCompletion,
        execution.request.prompt,
        evidence.reason === 'continuation',
        [
          ...advertisedToolsInPrompt(execution.request.prompt),
          ...advertisedNativeControls(execution.request.native),
        ],
      )
    : null;
  const nativeArtifact = nativeCompletion
    ? ports.artifacts.put(canonicalJson(nativeCompletion))
    : null;
  const candidateJson = nativeProposal
    ? null
    : nativeTextCandidate(execution.request, evidence.candidateJson);
  const candidate = nativeProposal
    ? ports.artifacts.put(canonicalJson(nativeProposal))
    : terminal && !hasErrors && candidateJson !== null
      ? ports.artifacts.put(candidateJson)
      : undefined;
  const response =
    terminal && !hasErrors && evidence.candidateText
      ? ports.artifacts.put(evidence.candidateText)
      : undefined;
  result = ports.engine.modelResult(input, {
    ...(nativeArtifact ? { nativeCompletionHash: nativeArtifact.hash } : {}),
    nativeUsage: evidence.nativeUsage,
    reason: evidence.reason,
    ...(paymentRequired && !terminal && hasErrors ? { paymentRequired: true as const } : {}),
    terminal,
    hasErrors,
    billing,
    streamArtifactHash: input.streamArtifactHash,
    ...(timing ? { timing } : {}),
    ...(candidate ? { candidateArtifactHash: candidate.hash } : {}),
    ...(response ? { responseArtifactHash: response.hash } : {}),
  });
  return result;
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
