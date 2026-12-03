import { createHash } from 'node:crypto';
import {
  canonicalJson,
  HoraeError,
  type Operation,
  type ModelExecutionRecord,
} from '../../contracts/src/index.js';
import type { ApiConnectionRecord, CredentialLease } from '../../contracts/src/model-resources.js';
import type { Store } from '../../storage/src/index.js';
import type { ModelResourceAuthority } from './model-resources.js';
import { estimateModelInput } from '../../providers/src/input-meter.js';
interface ReleaseRecord {
  operationId: string;
  taskId: string;
  groupId: string;
  apiConnectionId: string;
  credentialGeneration: number;
  releasedAt: number;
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
): 'MODEL_ACCOUNT_BUSY' | 'MODEL_ACCOUNT_REQUEST_TOO_LARGE' | null {
  const now = Date.now(),
    releases = store
      .listRecords<ReleaseRecord>('resource-release')
      .filter((r) => r.groupId === api.quotaGroupId);
  const active = releases.filter((r) =>
    r.external
      ? !r.settled
      : ['DISPATCHED', 'UNKNOWN'].includes(
          store.getRecord<Operation>('operation', r.operationId)?.status ?? 'UNKNOWN',
        ),
  );
  const recent = releases.filter((r) => r.releasedAt > now - 60000),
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
  acquire(
    execution: Pick<ModelExecutionRecord, 'operationId' | 'taskId' | 'config' | 'request'>,
    supplied: Omit<CredentialLease, 'credentialRef'> | undefined,
    external = false,
  ) {
    const lease = this.resources.credential(execution.config.id, execution.config.revision);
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
  settleExternal(operationId: string, rateLimited: boolean) {
    const r = this.store.getRecord<ReleaseRecord>('resource-release', operationId);
    if (r?.external) this.store.putRecord('resource-release', operationId, { ...r, settled: true });
    if (rateLimited) this.cooldown(operationId);
  }
}
