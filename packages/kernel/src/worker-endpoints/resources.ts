import { ModelResourceAuthority } from '../model-resources.js';
import { readActiveConnections } from '../resource-catalog-read.js';
import { ResourceQuotaAuthority } from '../resource-quota.js';
import type { ApiConnectionRecord } from '../../../contracts/src/model-resources.js';
import {
  ConnectionRecordSchema,
  connectionSummary,
  type ConnectionRecord,
} from '../../../contracts/src/connections.js';
import type { Store } from '../../../storage/src/index.js';
import { controlIdentity } from '../worker-control-receipts.js';

export interface ResourcesRequestsPorts {
  store: Store;
  owner: { id: string; epoch: number };
  resources: Pick<
    ModelResourceAuthority,
    | 'migrateLegacy'
    | 'catalog'
    | 'api'
    | 'model'
    | 'saveApi'
    | 'deleteApi'
    | 'saveModel'
    | 'deleteModel'
    | 'importModels'
    | 'savePool'
    | 'savePreferences'
    | 'materialize'
    | 'snapshot'
    | 'credential'
    | 'referencedCredential'
    | 'retiredCredentials'
    | 'connection'
    | 'markTest'
    | 'legacySaved'
  >;
  resourceQuota: Pick<ResourceQuotaAuthority, 'acquire' | 'settleExternal' | 'cooldown' | 'retry'>;
  controlReceipt: (raw: unknown) => { found: false } | { found: true; result: unknown };
}

async function handleResourcesCommand(
  ports: ResourcesRequestsPorts,
  payload?: unknown,
): Promise<unknown> {
  let result: unknown;
  const input = payload as {
    operation: string;
    input?: any;
    control?: { id: string; hash: string };
  };
  result = ports.store.transaction(() => {
    ports.store.assertOwner(ports.owner.id, ports.owner.epoch, Date.now());
    if (input.control) {
      const previous = ports.controlReceipt(input.control);
      if (previous.found) return { result: previous.result, applied: false };
    }
    let value: unknown;
    switch (input.operation) {
      case 'initialize':
        value = ports.resources.migrateLegacy();
        break;
      case 'catalog':
        value = ports.resources.catalog();
        break;
      case 'api':
        value = ports.resources.api(String(input.input));
        break;
      case 'model':
        value = ports.resources.model(String(input.input));
        break;
      case 'api.save':
        value = ports.resources.saveApi(
          input.input.record as ApiConnectionRecord,
          input.input.expectedRevision,
        );
        break;
      case 'api.delete':
        value = ports.resources.deleteApi(input.input);
        break;
      case 'model.save':
        value = ports.resources.saveModel(input.input);
        break;
      case 'model.delete':
        value = ports.resources.deleteModel(input.input);
        break;
      case 'model.import':
        value = ports.resources.importModels(input.input);
        break;
      case 'pool.save':
        value = ports.resources.savePool(input.input);
        break;
      case 'preferences.save':
        value = ports.resources.savePreferences(input.input);
        break;
      case 'materialize': {
        const model = ports.resources.model(input.input.modelEntryId);
        if (!model || model.deleted || model.revision !== input.input.expectedRevision)
          throw new Error('RESOURCE_VERSION_CONFLICT');
        value = ports.resources.materialize(
          model.id,
          undefined,
          model.capabilities.embedding ? 'EMBEDDING' : false,
        );
        break;
      }
      case 'snapshot':
        value = ports.resources.snapshot(String(input.input));
        break;
      case 'credential':
        value = ports.resources.credential(input.input.connectionId, input.input.revision);
        break;
      case 'credential.referenced':
        value = ports.resources.referencedCredential(String(input.input));
        break;
      case 'credential.retired':
        value = ports.resources.retiredCredentials();
        break;
      case 'connection':
        value = ports.resources.connection(input.input.connectionId, input.input.revision);
        break;
      case 'test.result': {
        const api = ports.resources.api(input.input.apiConnectionId);
        if (api && !api.deleted && api.enabled && api.revision === input.input.apiRevision)
          ports.resources.markTest(input.input.modelEntryId, input.input.revision, input.input.ok);
        value = null;
        break;
      }
      case 'quota.acquire':
        ports.resourceQuota.acquire(input.input.execution, input.input.credential, true);
        value = null;
        break;
      case 'quota.settle':
        ports.resourceQuota.settleExternal(input.input.operationId, input.input.rateLimited);
        value = null;
        break;
      case 'quota.cooldown':
        ports.resourceQuota.cooldown(input.input.operationId);
        value = null;
        break;
      case 'quota.retry':
        value = ports.resourceQuota.retry(input.input, ports.owner.epoch);
        break;
      default:
        throw new Error('UNKNOWN_RESOURCE_OPERATION');
    }
    if (input.control) {
      const identity = controlIdentity(input.control);
      ports.store.putReceipt(identity.id, identity.hash, value);
      return { result: value, applied: true };
    }
    return value;
  });
  return result;
}

async function handleConnectionSave(
  ports: ResourcesRequestsPorts,
  raw?: unknown,
): Promise<unknown> {
  let result: unknown;
  const input = raw as {
    record: unknown;
    expectedRevision: number | null;
    control?: { id: string; hash: string };
  };
  const record = ConnectionRecordSchema.parse(input.record);
  result = ports.store.transaction(() => {
    ports.store.assertOwner(ports.owner.id, ports.owner.epoch, Date.now());
    if (input.control) {
      const previous = ports.controlReceipt(input.control);
      if (previous.found) return { result: previous.result, applied: false };
    }
    const existing = ports.store.getRecord<ConnectionRecord>('connection', record.id);
    if (
      (existing?.revision ?? null) !== input.expectedRevision ||
      record.revision !== (existing?.revision ?? 0) + 1
    )
      throw new Error('CONNECTION_VERSION_CONFLICT');
    ports.store.putRecord('connection-history', `${record.id}:${record.revision}`, record);
    ports.store.putRecord('connection', record.id, record);
    ports.resources.legacySaved(record);
    ports.store.appendEvent({
      taskId: null,
      type: record.deleted ? 'ConnectionDeleted' : 'ConnectionSaved',
      payload: {
        id: record.id,
        revision: record.revision,
        provider: record.provider,
        verification: record.verification,
      },
    });
    if (input.control) {
      const identity = controlIdentity(input.control);
      const value = record.deleted ? null : connectionSummary(record);
      ports.store.putReceipt(identity.id, identity.hash, value);
      return { result: value, applied: true };
    }
    return record;
  });
  return result;
}
export const ResourcesRequests = {
  'connection.count': async (ports: ResourcesRequestsPorts) =>
    (
      ports.store.db
        .prepare("SELECT COUNT(*) AS total FROM records WHERE kind = 'connection'")
        .get() as { total: number }
    ).total,
  'resources.command': handleResourcesCommand,
  'connection.list': async (ports: ResourcesRequestsPorts) =>
    readActiveConnections(ports.store).filter((row) => !row.id.startsWith('resource-')),
  'connection.get': async (ports: ResourcesRequestsPorts, payload?: unknown) =>
    ports.resources.connection(String(payload)) ?? undefined,
  'connection.save': handleConnectionSave,
};
