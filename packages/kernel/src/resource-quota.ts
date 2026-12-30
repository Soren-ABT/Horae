import { createHash } from 'node:crypto';
import {
  canonicalJson,
  HoraeError,
  type Operation,
  type Task,
  type ModelExecutionRecord,
} from '../../contracts/src/index.js';
import type { UserRunRecord, UserTaskState } from '../../contracts/src/user-task.js';
import type { ApiConnectionRecord, CredentialLease } from '../../contracts/src/model-resources.js';
import type { Store } from '../../storage/src/index.js';
import type { ModelResourceAuthority } from './model-resources.js';
import { currentEmbedding, routeMembers } from './resource-chat-snapshot.js';
import { assertRuntimeAdmission } from './runtime-switch.js';
import { subagentCurrent } from './subagent-scope.js';
import { estimateModelInput } from '../../providers/src/input-meter.js';
interface ReleaseRecord {
  operationId: string;
  taskId: string;
  groupId: string;
  apiConnectionId: string;
  credentialGeneration: number;
  releasedAt: number;
  retriedAt?: number;
  reservedTokens: number;
  identityHash?: string;
  external?: boolean;
  settled?: boolean;
}
/** Read-only routing hint; release performs this same check transactionally. */
export function accountCapacity(
  store: Store,
  api: ApiConnectionRecord,
  reservedTokens = 0,
  retryOperationId?: string,
): 'MODEL_ACCOUNT_BUSY' | 'MODEL_ACCOUNT_REQUEST_TOO_LARGE' | null {
  const now = Date.now(),
    releases = store
      .listRecords<ReleaseRecord>('resource-release')
      .filter((r) => r.groupId === api.quotaGroupId);
  const active = releases.filter((release) => {
    if (release.operationId === retryOperationId) return false;
    if (release.external) return !release.settled;
    const op = store.getRecord<Operation>('operation', release.operationId);
    if (!op || op.status === 'DISPATCHED') return true;
    return (
      op.status === 'UNKNOWN' &&
      !store.getRecord<{ requestRejected?: true }>('model-result', release.operationId)
        ?.requestRejected
    );
  });
  const recent = releases.flatMap((r) =>
      [r.releasedAt, r.retriedAt].filter((time) => time && time > now - 60000).map(() => r),
    ),
    cooldown =
      store.getRecord<{ until: number }>('resource-cooldown', api.quotaGroupId)?.until ?? 0;
  if (api.quota.tokensPerMinute && reservedTokens > api.quota.tokensPerMinute)
    return 'MODEL_ACCOUNT_REQUEST_TOO_LARGE';
  if (
    active.length >= api.quota.concurrency ||
    cooldown > now ||
    (api.quota.requestsPerMinute && recent.length >= api.quota.requestsPerMinute) ||
    (api.quota.tokensPerMinute &&
      recent.reduce((n, r) => n + r.reservedTokens, 0) + reservedTokens > api.quota.tokensPerMinute)
  )
    return 'MODEL_ACCOUNT_BUSY';
  return null;
}
/** Shared across tasks, roles and model IDs; invoked in the state actor's release transaction. */
export class ResourceQuotaAuthority {
  constructor(
    private store: Store,
    private resources: ModelResourceAuthority,
  ) {}
  /** Recheck the frozen recipient against the live role immediately before
   * dispatch and after a throttle wait. A connectivity probe has no task pool. */
  private embeddingAllowed({
    taskId,
    config,
    request,
  }: Pick<ModelExecutionRecord, 'taskId' | 'config' | 'request'>) {
    const pool = this.resources.snapshot(taskId)?.pools.find((p) => p.role === 'EMBEDDING');
    if (!pool) return false;
    return routeMembers(pool).some((candidate) => {
      const binding = candidate.slot.modelBinding;
      const spec = candidate.capabilities?.embedding;
      return (
        binding.adapterProfile === 'embedding-v1' &&
        binding.connectionId === config.id &&
        binding.connectionRevision === config.revision &&
        binding.provider === config.provider &&
        binding.model === config.model &&
        binding.endpoint === new URL(config.baseUrl).href.replace(/\/$/u, '') &&
        !!spec &&
        spec.dimensions === request.embedding?.dimensions &&
        !!spec.sendInputType === !!request.embedding.inputType &&
        currentEmbedding(this.resources, candidate)
      );
    });
  }
  acquire(
    execution: Pick<ModelExecutionRecord, 'operationId' | 'taskId' | 'config' | 'request'>,
    supplied: Omit<CredentialLease, 'credentialRef'> | undefined,
    external = false,
  ) {
    const lease = this.resources.credential(execution.config.id, execution.config.revision);
    if (!external && execution.request.embedding && (!lease || !this.embeddingAllowed(execution)))
      throw new HoraeError(
        'RESOURCE_REVOKED',
        'The selected embedding recipient is no longer authorized',
        'EMBEDDING_RECIPIENT_CHANGED',
      );
    if (!lease) return;
    if (
      !supplied ||
      supplied.apiConnectionId !== lease.apiConnectionId ||
      supplied.credentialGeneration !== lease.credentialGeneration ||
      supplied.quotaGroupId !== lease.quotaGroupId
    )
      throw new HoraeError(
        'CREDENTIAL_GENERATION_CHANGED',
        'Credential generation changed before release',
      );
    const identityHash = createHash('sha256')
      .update(
        canonicalJson({
          taskId: execution.taskId,
          configId: execution.config.id,
          configRevision: execution.config.revision,
          request: execution.request,
          external,
        }),
      )
      .digest('hex');
    const old = this.store.getRecord<ReleaseRecord>('resource-release', execution.operationId);
    if (old) {
      if (
        old.taskId !== execution.taskId ||
        old.apiConnectionId !== lease.apiConnectionId ||
        (old.identityHash && old.identityHash !== identityHash)
      )
        throw new HoraeError(
          'RESOURCE_RELEASE_ID_CONFLICT',
          'A release identity cannot be reused for different work',
        );
      return;
    }
    const api = this.resources.api(lease.apiConnectionId)!;
    const now = Date.now();
    const metering = estimateModelInput(execution.request);
    const reservedTokens = metering.inputTokens + metering.outputReserve;
    const capacity = accountCapacity(this.store, api, reservedTokens);
    if (capacity === 'MODEL_ACCOUNT_REQUEST_TOO_LARGE')
      throw new HoraeError(
        'MODEL_ACCOUNT_REQUEST_TOO_LARGE',
        'Request exceeds configured account token capacity',
      );
    if (capacity)
      throw new HoraeError('MODEL_ACCOUNT_BUSY', 'Shared account is waiting for capacity');
    this.store.putRecord('resource-release', execution.operationId, {
      operationId: execution.operationId,
      taskId: execution.taskId,
      groupId: lease.quotaGroupId,
      apiConnectionId: lease.apiConnectionId,
      credentialGeneration: lease.credentialGeneration,
      releasedAt: now,
      reservedTokens,
      identityHash,
      ...(external ? { external: true, settled: false } : {}),
    });
  }
  cooldown(operationId: string) {
    const r = this.store.getRecord<ReleaseRecord>('resource-release', operationId);
    if (r) this.store.putRecord('resource-cooldown', r.groupId, { until: Date.now() + 30000 });
  }
  /** The first HTTP exchange was explicitly refused. Revalidate the existing
   * reservation after the wait and charge the new physical request to RPM/TPM.
   * Never issue a second logical release or rebind an in-flight credential. */
  retry(
    input: { operationId: string; requestArtifactHash: string; revision: number },
    epoch: number,
  ) {
    const { operationId, requestArtifactHash, revision } = input;
    const op = this.store.getRecord<Operation>('operation', operationId);
    const model = this.store.getRecord<ModelExecutionRecord>('model-execution', operationId);
    if (
      !op ||
      op.status !== 'DISPATCHED' ||
      !model ||
      model.taskId !== op.taskId ||
      model.operationId !== operationId ||
      model.legacyRetryAuthorizedAt !== undefined ||
      model.requestArtifactHash !== requestArtifactHash
    )
      return false;
    const task = this.store.getRecord<Task>('task', op.taskId);
    if (
      !task ||
      task.revision !== revision ||
      task.status !== 'RUNNING' ||
      task.budgetUnit !== 'modelCalls' ||
      task.budgetLimit - task.spent < op.reserve ||
      task.inputVersion !== op.inputVersion ||
      task.contractVersion !== op.contractVersion ||
      task.authorizationVersion !== op.authorizationVersion ||
      task.ownerEpoch !== op.ownerEpoch
    )
      return false;
    if (!subagentCurrent(this.store, task.id)) return false;
    assertRuntimeAdmission(this.store, task.id);
    const state = this.store.getRecord<UserTaskState>('user-state', op.taskId);
    if (state) {
      const run = state.runId && this.store.getRecord<UserRunRecord>('user-run', state.runId);
      if (
        !run ||
        run.taskId !== task.id ||
        run.state !== 'ACTIVE' ||
        run.runtimeOwnerEpoch !== epoch ||
        run.inputVersion !== task.inputVersion ||
        run.contractVersion !== task.contractVersion ||
        (run.scheduledDeadline && Date.parse(run.scheduledDeadline.at) <= Date.now())
      )
        return false;
    }
    const old = this.store.getRecord<ReleaseRecord>('resource-release', operationId);
    const lease = this.resources.credential(model.config.id, model.config.revision);
    if (model.request.embedding && (!lease || !this.embeddingAllowed(model))) return false;
    if (!lease && !old) {
      const current = this.resources.connection(model.config.id);
      if (!current || current.deleted || current.revision !== model.config.revision) return false;
      // The actor checks and consumes this once in the same transaction.
      // Preserve the exact issued request. Never create a synthetic account lease.
      this.store.putRecord('model-execution', operationId, {
        ...model,
        legacyRetryAuthorizedAt: Date.now(),
      });
      return true;
    }
    if (
      !lease ||
      !old ||
      old.external ||
      old.taskId !== task.id ||
      old.retriedAt !== undefined ||
      lease.apiConnectionId !== old.apiConnectionId ||
      lease.credentialGeneration !== old.credentialGeneration ||
      lease.quotaGroupId !== old.groupId
    )
      return false;
    const api = this.resources.api(lease.apiConnectionId);
    if (!api || accountCapacity(this.store, api, old.reservedTokens, operationId)) return false;
    this.store.putRecord('resource-release', operationId, { ...old, retriedAt: Date.now() });
    return true;
  }
  settleExternal(operationId: string, rateLimited: boolean) {
    const r = this.store.getRecord<ReleaseRecord>('resource-release', operationId);
    if (r?.external) this.store.putRecord('resource-release', operationId, { ...r, settled: true });
    if (rateLimited) this.cooldown(operationId);
  }
}
