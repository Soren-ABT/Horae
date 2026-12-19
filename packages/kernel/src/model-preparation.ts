import { MAX_MODEL_CONTEXT_TOKENS } from '../../contracts/src/limits.js';
import { assertRuntimeAdmission } from './runtime-switch.js';
import { freezeCandidateAttempt } from './candidate-attempt.js';
import { modelTurnOperationId } from './model-turn-identity.js';

import { RuntimeAuthority } from './runtime-state.js';
import { createHash } from 'node:crypto';

import {
  CommandSchema,
  canonicalJson,
  type Task,
  ModelPrepareSchema,
  ModelRequestArtifactSchema,
  RealModelBindingSchema,
  type ModelExecutionRecord,
} from '../../contracts/src/index.js';

import type { ModelTaskPlanRecord } from '../../contracts/src/model-task-plan.js';
import { ConnectionConfigSchema, endpointProfileFor } from '../../providers/src/types.js';
import { createPriceProfile, estimateReservation } from '../../providers/src/billing.js';
import { ArtifactStore, type Store } from '../../storage/src/index.js';

import { type CollaborationSlot } from '../../contracts/src/collaboration.js';
import { type UserTurnRecord } from '../../contracts/src/user-task.js';

import type { ModelPrepared, ModelPreparationPort } from './model-lifecycle-types.js';
/** Owns immutable model request/pricing/turn validation before operation admission. */
export class ModelPreparation {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private host: ModelPreparationPort,
  ) {}
  modelPrepare(raw: unknown): ModelPrepared {
    canonicalJson(raw);
    const input = ModelPrepareSchema.parse(raw);
    return this.host.modelTransaction('prepare', input, () => {
      const task = this.host.task(input.taskId);
      this.host.fence(task, input);
      assertRuntimeAdmission(this.store, task.id);
      this.host.active(task);
      if (
        task.modelBinding.provider === 'mock' ||
        !['microUSD', 'modelCalls'].includes(task.budgetUnit ?? '')
      )
        this.host.fail(
          'MODEL_BINDING_REQUIRED',
          'Real model calls require an explicit task accounting unit',
        );
      const userRoot = this.store.getRecord('user-root', task.id);
      const actorTurn = userRoot
        ? this.host.userTurns(task.id).find((turn) => turn.operationId === input.operationId)
        : undefined;
      const slot = userRoot ? this.host.collaborationSlot(task, actorTurn) : null;
      const binding = RealModelBindingSchema.parse(slot?.modelBinding ?? task.modelBinding);
      const expectedId = modelTurnOperationId(task, input.turnKey);
      if (input.operationId !== expectedId)
        this.host.fail('INVALID_TURN_ID', 'Operation does not match the stable logical turn');
      const profile = createPriceProfile(input.priceProfile);
      const reservation = estimateReservation(profile);
      if (profile.unit !== task.budgetUnit)
        this.host.fail(
          'BUDGET_UNIT_MISMATCH',
          'Prepared model accounting differs from the root task',
        );
      if (
        profile.provider !== binding.provider ||
        profile.model !== binding.model ||
        profile.id !== binding.priceProfileId ||
        profile.revision !== binding.priceProfileRevision ||
        reservation.profileHash !== binding.priceProfileHash ||
        reservation.profileHash !== input.expectedPriceProfileHash ||
        binding.connectionId !== input.connectionId ||
        binding.connectionRevision !== input.connectionRevision
      )
        this.host.fail(
          'PROFILE_MISMATCH',
          'Model, connection or pricing revision differs from binding',
        );
      if (input.maxOutputTokens > profile.outputTokenCeiling)
        this.host.fail(
          'TOKEN_LIMIT_EXCEEDED',
          'Request output limit exceeds the priced allocation',
        );
      const requestBytes = this.artifacts.read(input.requestArtifactHash);
      // The manifest may store both the original packet and its native encoding.
      const requestBound =
        profile.unit === 'modelCalls'
          ? Math.max(
              2 * 1024 * 1024,
              4 * Math.min(profile.inputTokenCeiling, MAX_MODEL_CONTEXT_TOKENS),
            )
          : 2 * 1024 * 1024;
      if (requestBytes.length > requestBound)
        this.host.fail('REQUEST_TOO_LARGE', 'Model request manifest exceeds the configured bound');
      const manifest = ModelRequestArtifactSchema.parse(JSON.parse(requestBytes.toString('utf8')));
      if (
        manifest.taskId !== task.id ||
        manifest.inputVersion !== task.inputVersion ||
        manifest.contractVersion !== task.contractVersion ||
        manifest.logicalTurnId !== input.turnKey ||
        manifest.connectionId !== binding.connectionId ||
        manifest.connectionRevision !== binding.connectionRevision ||
        manifest.priceProfileHash !== binding.priceProfileHash ||
        manifest.request.maxOutputTokens !== input.maxOutputTokens
      )
        this.host.fail('REQUEST_MISMATCH', 'Request artifact does not match the frozen turn');
      if (this.store.getRecord('user-root', task.id))
        this.assertUserTurn(task, input, slot, manifest);
      const plan = this.store.getRecord<ModelTaskPlanRecord>('model-task-plan', task.id);
      if (
        plan &&
        (plan.prompt !== manifest.request.prompt ||
          plan.maxOutputTokens !== input.maxOutputTokens ||
          plan.reservation.profileHash !== reservation.profileHash ||
          canonicalJson(plan.modelBinding) !== canonicalJson(binding))
      )
        this.host.fail(
          'MODEL_PLAN_MISMATCH',
          'Request differs from the frozen desktop execution plan',
        );
      const existing = this.host.modelGet({ taskId: task.id, operationId: input.operationId });
      if (existing) {
        if (
          existing.requestArtifactHash !== input.requestArtifactHash ||
          existing.priceProfileHash !== reservation.profileHash ||
          canonicalJson(existing.binding) !== canonicalJson(binding)
        )
          this.host.fail('ID_CONFLICT', 'Logical turn already has another request');
        return { view: this.host.view(task.id), execution: existing };
      }
      if (!!manifest.request.native !== (binding.adapterProfile === 'native-client-tools-v1'))
        this.host.fail(
          'NATIVE_PROFILE_MISMATCH',
          'Native input does not match the frozen model capability',
        );
      return this.admit(task, input, binding, profile, reservation, manifest);
    });
  }
  private assertUserTurn(
    task: Task,
    input: ReturnType<typeof ModelPrepareSchema.parse>,
    slot: CollaborationSlot | null,
    manifest: ReturnType<typeof ModelRequestArtifactSchema.parse>,
  ) {
    const turn = manifest.turnId
      ? this.store.getRecord<UserTurnRecord>('user-turn', manifest.turnId)
      : undefined;
    const root = this.host.userRoot(task.id);
    if (
      !turn ||
      turn.taskId !== task.id ||
      turn.operationId !== input.operationId ||
      turn.turnKey !== input.turnKey ||
      turn.requestArtifactHash !== input.requestArtifactHash ||
      turn.contextArtifactHash !== manifest.contextArtifactHash ||
      turn.inputVersion !== task.inputVersion ||
      turn.contractVersion !== task.contractVersion ||
      (slot?.maxOutputTokens ?? root.maxOutputTokens) !== input.maxOutputTokens
    )
      this.host.fail(
        'TRUSTED_USER_TURN_REQUIRED',
        'User operations require an actor-issued frozen context turn',
      );
    const run = this.host.userRun(turn.runId, task.id);
    if (
      run.state !== 'ACTIVE' ||
      run.runtimeOwnerEpoch !== this.host.ownerEpoch ||
      this.host.userState(task.id).runId !== run.id
    )
      this.host.fail('RUN_PAUSED', 'The user run is not authorized to prepare work');
    const context = JSON.parse(this.artifacts.read(turn.contextArtifactHash).toString('utf8')) as {
      prompt: string;
      manifest: { promptHash: string };
    };
    if (
      context.prompt !== manifest.request.prompt ||
      createHash('sha256').update(context.prompt).digest('hex') !== context.manifest.promptHash
    )
      this.host.fail('REQUEST_MISMATCH', 'Request differs from actor-issued context');
  }
  private admit(
    task: Task,
    input: ReturnType<typeof ModelPrepareSchema.parse>,
    binding: ReturnType<typeof RealModelBindingSchema.parse>,
    profile: ReturnType<typeof createPriceProfile>,
    reservation: ReturnType<typeof estimateReservation>,
    manifest: ReturnType<typeof ModelRequestArtifactSchema.parse>,
  ): ModelPrepared {
    const connection = this.host.modelConnection(binding);
    const endpoint = new URL(binding.endpoint).href.replace(/\/$/, '');
    const config = ConnectionConfigSchema.parse({
      id: connection.id,
      label: connection.label,
      provider: binding.provider,
      model: binding.model,
      revision: connection.revision,
      baseUrl: endpoint,
      ...(connection.backend ? { backend: connection.backend } : {}),
      ...(binding.parameters ? { parameters: binding.parameters } : {}),
      endpointProfile: endpointProfileFor(binding.provider, endpoint),
      capabilities: {
        streaming: true,
        nativeContinuation: !!manifest.request.native,
        tools: !!manifest.request.native,
        reasoning: !!manifest.request.native,
      },
    }) as ModelExecutionRecord['config'];
    const execution: ModelExecutionRecord = {
      ...(manifest.turnId
        ? {
            consumer: {
              taskId: task.id,
              runId: this.store.getRecord<UserTurnRecord>('user-turn', manifest.turnId)!.runId,
              scopeId:
                this.store.getRecord<UserTurnRecord>('user-turn', manifest.turnId)?.reasoning
                  ?.consumer?.scopeId ?? null,
              workUnitId:
                this.store.getRecord<UserTurnRecord>('user-turn', manifest.turnId)?.reasoning
                  ?.workUnitId ?? null,
            },
          }
        : {}),
      ...(new RuntimeAuthority(this.store, this.artifacts).ref(task.id)
        ? { originRuntime: new RuntimeAuthority(this.store, this.artifacts).ref(task.id)! }
        : {}),
      operationId: input.operationId,
      taskId: task.id,
      requestArtifactHash: input.requestArtifactHash,
      ...(manifest.contextArtifactHash
        ? { contextArtifactHash: manifest.contextArtifactHash }
        : {}),
      ...(manifest.turnId ? { turnId: manifest.turnId } : {}),
      request: manifest.request,
      ...(manifest.nativeSessionId ? { nativeSessionId: manifest.nativeSessionId } : {}),
      maxOutputTokens: input.maxOutputTokens,
      config,
      priceProfile: profile,
      priceProfileHash: reservation.profileHash,
      binding,
      turnKey: input.turnKey,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
    };
    const reasoning = manifest.turnId
      ? this.store.getRecord<UserTurnRecord>('user-turn', manifest.turnId)?.reasoning
      : undefined;
    this.host.apply(
      CommandSchema.parse({
        id: input.id,
        protocolVersion: 1,
        type: 'operation.admit',
        payload: {
          taskId: task.id,
          ownerEpoch: input.ownerEpoch,
          expectedRevision: input.expectedRevision,
          operationId: input.operationId,
          capability: 'model.generate',
          resourceKey: reasoning?.dialogue
            ? `model:${task.id}:dialogue:${reasoning.dialogue.verification ? 'verification' : reasoning.dialogue.seat}`
            : `model:${task.id}`,
          reserve: reservation.reserveMicroUsd,
          arguments: {
            requestArtifactHash: input.requestArtifactHash,
            priceProfileHash: reservation.profileHash,
          },
          replayPolicy: 'NEVER',
        },
      }),
      true,
    );
    if (!this.store.getRecord('operation', input.operationId))
      return { view: this.host.view(task.id), execution: null };
    freezeCandidateAttempt(this.store, this.artifacts, task, execution);
    this.store.putRecord('model-execution', input.operationId, execution);
    return { view: this.host.view(task.id), execution };
  }
}
