import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactStore, openStore, type Store } from '../packages/storage/src/index.js';
import { ModelResourceAuthority } from '../packages/kernel/src/model-resources.js';
import { ResourceQuotaAuthority } from '../packages/kernel/src/resource-quota.js';
import type {
  ApiConnectionRecord,
  ResourceRole,
} from '../packages/contracts/src/model-resources.js';

const dirs: Array<{ dir: string; store: Store }> = [];
afterEach(() => {
  for (const { dir, store } of dirs.splice(0)) {
    store.close();
    if (
      dirname(resolve(dir)) !== resolve(tmpdir()) ||
      !basename(dir).startsWith('horae-resources-')
    )
      throw Error('UNSAFE_CLEANUP');
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
function env() {
  const dir = mkdtempSync(join(tmpdir(), 'horae-resources-')),
    store = openStore(dir),
    artifacts = new ArtifactStore(dir);
  dirs.push({ dir, store });
  const resources = new ModelResourceAuthority(store, artifacts),
    quota = new ResourceQuotaAuthority(store, resources);
  const api: ApiConnectionRecord = {
    version: 2,
    id: 'api',
    revision: 1,
    label: 'Offline API',
    provider: 'anthropic',
    endpoint: 'https://offline.invalid/anthropic',
    credentialRef: randomUUID(),
    credentialGeneration: 1,
    quotaGroupId: 'account',
    quota: { concurrency: 2 },
    enabled: true,
    deleted: false,
  };
  resources.saveApi(api, null);
  for (const id of ['a', 'b', 'c'])
    resources.saveModel({
      id,
      apiConnectionId: api.id,
      model: 'offline-' + id,
      parameters: { topK: 20, temperature: 0.2 },
    });
  const pool = (role: ResourceRole, ids = ['a', 'b'], strategy: 'FIXED' | 'RANDOM' = 'FIXED') =>
    resources.savePool({
      role,
      expectedRevision: resources.pool(role).revision,
      members: ids.map((modelEntryId) => ({ modelEntryId })),
      defaultModelEntryId: ids[0] ?? null,
      strategy,
    });
  pool('LARGE_EXECUTOR');
  pool('COMMANDER', ['a']);
  const execution = (id: string, modelId = 'a', taskId = 'task') => {
    const c = resources.materialize(modelId),
      b = c.slot.modelBinding;
    return {
      operationId: id,
      taskId,
      config: { id: b.connectionId, revision: b.connectionRevision } as any,
      request: { prompt: 'hello', maxOutputTokens: 32 },
    };
  };
  return { store, artifacts, resources, quota, api, pool, execution };
}
describe('versioned model resources and durable selection', () => {
  it('shares one API across models and pools without copying secrets', () => {
    const e = env();
    e.pool('REASONING', ['a']);
    const catalog = e.resources.catalog();
    expect(catalog.connections).toHaveLength(1);
    expect(catalog.models).toHaveLength(3);
    expect(JSON.stringify(catalog)).not.toContain(e.api.credentialRef!);
    e.resources.deleteModel({ id: 'b', expectedRevision: 1 });
    e.pool('REASONING', []);
    expect(e.resources.api('api')?.credentialRef).toBe(e.api.credentialRef);
    expect(e.resources.materialize('a').slot.modelBinding.model).toBe('offline-a');
  });
  it('bulk import is idempotent and preserves model tuning and membership', () => {
    const e = env(),
      input = {
        apiConnectionId: 'api',
        expectedApiRevision: 1,
        models: ['offline-a', 'offline-b', 'new', 'new'],
        roles: ['SMALL_EXECUTOR'],
      };
    e.resources.importModels(input);
    const first = e.resources.catalog();
    e.resources.importModels(input);
    expect(e.resources.catalog()).toEqual(first);
    expect(e.resources.model('a')?.parameters?.topK).toBe(20);
    expect(first.models).toHaveLength(4);
  });
  it('bulk import builds one final directory while preserving revision and event order', () => {
    const e = env();
    const revision = e.resources.catalog().revision;
    const eventCount = e.store.events().length;
    const catalog = vi.spyOn(e.resources, 'catalog');
    const result = e.store.transaction(() =>
      e.resources.importModels({
        apiConnectionId: 'api',
        expectedApiRevision: 1,
        models: ['offline-a', 'new-one', 'new-two', 'new-one'],
        roles: ['SMALL_EXECUTOR', 'REASONING'],
      }),
    );
    expect(catalog).toHaveBeenCalledTimes(1);
    expect(result.revision).toBe(revision + 4);
    expect(
      e.store
        .events()
        .slice(eventCount)
        .map((event) => event.type),
    ).toEqual(['ModelEntrySaved', 'ModelEntrySaved', 'RolePoolSaved', 'RolePoolSaved']);
    expect(result.models).toHaveLength(5);
    expect(e.resources.pool('SMALL_EXECUTOR').members).toHaveLength(3);
    const repeated = e.store.transaction(() =>
      e.resources.importModels({
        apiConnectionId: 'api',
        expectedApiRevision: 1,
        models: ['offline-a', 'new-one', 'new-two'],
        roles: ['SMALL_EXECUTOR', 'REASONING'],
      }),
    );
    expect(repeated).toEqual(result);
    expect(catalog).toHaveBeenCalledTimes(2);
    catalog.mockRestore();
  });
  it('rolls back model and catalog/event writes when a later imported pool is invalid', () => {
    const e = env();
    const before = e.resources.catalog();
    const events = e.store.events();
    const records = e.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
    expect(() =>
      e.store.transaction(() =>
        e.resources.importModels({
          apiConnectionId: 'api',
          expectedApiRevision: 1,
          models: Array.from({ length: 33 }, (_, index) => `imported-${index}`),
          roles: ['SMALL_EXECUTOR'],
        }),
      ),
    ).toThrow();
    expect(e.resources.catalog()).toEqual(before);
    expect(e.store.events()).toEqual(events);
    expect(e.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all()).toEqual(records);
  });
  it('does not guess role from model name or auto-enable context optimization', () => {
    const e = env();
    expect(e.resources.pool('CONTEXT')).toMatchObject({ enabled: true, members: [] });
    expect(e.resources.preferences().contextManagement).toBe(false);
    e.pool('CONTEXT', ['a']);
    e.resources.freezeTask('task');
    expect(
      e.resources.route({ taskId: 'task', scopeId: 'ctx', epoch: 1, role: 'CONTEXT' }).candidate
        .slot.modelBinding.adapterProfile,
    ).toBe('text-single-standard-no-tools-v1');
    expect(e.resources.pool('REASONING').members).toHaveLength(0);
  });
  it('persists random admission and restores it without drawing again', () => {
    const e = env();
    e.pool('LARGE_EXECUTOR', ['a', 'b', 'c'], 'RANDOM');
    e.resources.freezeTask('task');
    const input = { taskId: 'task', scopeId: 'worker', epoch: 1, role: 'LARGE_EXECUTOR' as const };
    const route = e.store.transaction(() => e.resources.route(input));
    const restored = new ModelResourceAuthority(e.store, e.artifacts);
    for (let i = 0; i < 12; i++) expect(restored.route(input)).toEqual(route);
    expect(
      e.store.events('task').filter((event) => event.type === 'ModelRouteCommitted'),
    ).toHaveLength(1);
  });
  it('does not expand an old task when a global pool changes', () => {
    const e = env();
    e.pool('LARGE_EXECUTOR', ['a']);
    const old = e.resources.freezeTask('task');
    e.pool('LARGE_EXECUTOR', ['a', 'b']);
    expect(() =>
      e.resources.route({
        taskId: 'task',
        scopeId: 'w',
        epoch: 1,
        role: 'LARGE_EXECUTOR',
        requestedModelEntryId: 'b',
      }),
    ).toThrow('LOCKED_MODEL_UNAVAILABLE');
    expect(e.resources.snapshot('task')).toEqual(old);
    const fresh = e.resources.refreshTask('task', e.resources.catalog().revision);
    expect(fresh.revision).toBe(2);
    expect(
      e.resources.route({
        taskId: 'task',
        scopeId: 'w',
        epoch: 1,
        role: 'LARGE_EXECUTOR',
        requestedModelEntryId: 'b',
      }).modelEntryId,
    ).toBe('b');
  });
  it('rejects altered snapshot recipients and altered committed route bindings', () => {
    const e = env();
    const snapshot = e.resources.freezeTask('task');
    const input = { taskId: 'task', scopeId: 'worker', epoch: 1, role: 'LARGE_EXECUTOR' as const };
    const route = e.resources.route(input);
    e.store.putRecord('task-resources', 'task', { ...snapshot, taskId: 'other-task' });
    expect(() => e.resources.route(input)).toThrow('RESOURCE_SNAPSHOT_CHANGED');
    e.store.putRecord('task-resources', 'task', snapshot);
    e.store.putRecord('resource-route', route.id, {
      ...route,
      candidate: {
        ...route.candidate,
        slot: {
          ...route.candidate.slot,
          modelBinding: {
            ...route.candidate.slot.modelBinding,
            endpoint: 'https://different.invalid',
          },
        },
      },
    });
    expect(() => e.resources.route(input)).toThrow('RESOURCE_ROUTE_CHANGED');
    e.store.putRecord('resource-route', route.id, route);
    e.resources.refreshTask('task', e.resources.catalog().revision);
    expect(e.resources.route(input)).toEqual(route);
  });
  it('pinned unavailable members cannot fall back to another model', () => {
    const e = env();
    e.resources.freezeTask('task');
    e.resources.saveModel({
      id: 'a',
      expectedRevision: 1,
      apiConnectionId: 'api',
      model: 'offline-a',
      enabled: false,
    });
    expect(() =>
      e.resources.route({
        taskId: 'task',
        scopeId: 'w',
        epoch: 1,
        role: 'LARGE_EXECUTOR',
        pinnedModelEntryId: 'a',
        requestedModelEntryId: 'b',
      }),
    ).toThrow('LOCKED_MODEL_UNAVAILABLE');
    expect(
      e.resources.route({ taskId: 'task', scopeId: 'other', epoch: 1, role: 'LARGE_EXECUTOR' })
        .modelEntryId,
    ).toBe('b');
  });
  it('preserves frozen parameters after edits and uses only current authorized credentials', () => {
    const e = env();
    e.resources.freezeTask('task');
    const route = e.resources.route({
      taskId: 'task',
      scopeId: 'root',
      epoch: 1,
      role: 'LARGE_EXECUTOR',
    });
    e.resources.saveModel({
      id: 'a',
      expectedRevision: 1,
      apiConnectionId: 'api',
      model: 'offline-a',
      parameters: { topK: 42 },
    });
    e.resources.saveApi(
      { ...e.api, revision: 2, credentialGeneration: 2, credentialRef: randomUUID() },
      1,
    );
    const b = route.candidate.slot.modelBinding,
      c = e.resources.connection(b.connectionId, b.connectionRevision)!;
    expect(c.parameters?.topK).toBe(20);
    expect(e.resources.credential(c.id, c.revision)?.credentialGeneration).toBe(2);
    expect(() =>
      e.resources.saveApi(
        { ...e.resources.api('api')!, revision: 3, endpoint: 'https://different.invalid' },
        2,
      ),
    ).toThrow('API_IDENTITY_CHANGE_REQUIRES_NEW_CONNECTION');
  });
  it('keeps per-use parameters bounded and model identity immutable', () => {
    const e = env();
    expect(() =>
      e.resources.savePool({
        role: 'REASONING',
        expectedRevision: 0,
        members: [{ modelEntryId: 'a', parameters: { baseUrl: 'https://evil.invalid' } }],
      }),
    ).toThrow();
    expect(() =>
      e.resources.saveModel({
        id: 'a',
        expectedRevision: 1,
        apiConnectionId: 'api',
        model: 'different',
      }),
    ).toThrow('MODEL_IDENTITY_CHANGE_REQUIRES_NEW_ENTRY');
  });
  it('records model test health independently', () => {
    const e = env();
    e.resources.markTest('a', 1, false);
    expect(e.resources.model('a')?.verification).toBe('FAILED');
    expect(e.resources.model('b')?.verification).toBe('UNTESTED');
    expect(e.resources.api('api')?.enabled).toBe(true);
    e.resources.markTest('a', 1, true);
    e.resources.saveApi(
      { ...e.api, revision: 2, credentialRef: randomUUID(), credentialGeneration: 2 },
      1,
    );
    expect(e.resources.model('a')).toMatchObject({ revision: 1, verification: 'UNTESTED' });
  });
  it('never resurrects a pre-migration endpoint revision using the current key', () => {
    const e = env(),
      first = {
        id: 'legacy',
        revision: 1,
        label: 'Old route',
        provider: 'anthropic',
        model: 'old-model',
        baseUrl: 'https://old.invalid/anthropic',
        credentialRef: randomUUID(),
        verification: 'UNTESTED',
        deleted: false,
      };
    const current = {
      ...first,
      revision: 2,
      model: 'new-model',
      baseUrl: 'https://new.invalid/anthropic',
      credentialRef: randomUUID(),
    };
    e.store.putRecord('connection-history', 'legacy:1', first);
    e.store.putRecord('connection-history', 'legacy:2', current);
    e.store.putRecord('connection', 'legacy', current);
    expect(e.resources.connection('legacy', 1)).toEqual(current);
    e.resources.migrateLegacy();
    expect(e.resources.binding('legacy', 1)).toBeNull();
    expect(e.resources.credential('legacy', 1)).toBeNull();
    expect(e.resources.connection('legacy', 1)!.revision).toBe(2);
    expect(e.resources.credential('legacy', 2)!.credentialRef).toBe(current.credentialRef);
  });
  it('fences historical identity even if a corrupt migration alias names the wrong API', () => {
    const e = env(),
      old = {
        id: 'legacy',
        revision: 1,
        label: 'Legacy',
        provider: 'anthropic',
        model: 'offline-a',
        baseUrl: 'https://different.invalid',
        credentialRef: randomUUID(),
        verification: 'UNTESTED',
        deleted: false,
      };
    e.store.putRecord('connection', 'legacy', old);
    e.store.putRecord('resource-binding', 'legacy:1', {
      apiConnectionId: 'api',
      apiRevision: 1,
      modelEntryId: 'a',
      modelRevision: 1,
      quotaGroupId: 'account',
    });
    expect(() => e.resources.credential('legacy', 1)).toThrow('RESOURCE_IDENTITY_MISMATCH');
  });
  it('does not authorize a previously disabled pool member when it is later enabled', () => {
    const e = env();
    e.resources.saveModel({
      id: 'b',
      expectedRevision: 1,
      apiConnectionId: 'api',
      model: 'offline-b',
      enabled: false,
    });
    e.resources.freezeTask('task');
    e.resources.saveModel({
      id: 'b',
      expectedRevision: 2,
      apiConnectionId: 'api',
      model: 'offline-b',
      enabled: true,
    });
    expect(() =>
      e.resources.route({
        taskId: 'task',
        scopeId: 'new',
        epoch: 1,
        role: 'LARGE_EXECUTOR',
        requestedModelEntryId: 'b',
      }),
    ).toThrow('LOCKED_MODEL_UNAVAILABLE');
  });
  it('prevents model edits from breaking an existing per-role thinking allowance', () => {
    const e = env();
    e.resources.savePool({
      role: 'REASONING',
      expectedRevision: 0,
      members: [
        { modelEntryId: 'a', parameters: { thinking: 'enabled', thinkingBudgetTokens: 4096 } },
      ],
    });
    expect(() =>
      e.resources.saveModel({
        id: 'a',
        expectedRevision: 1,
        apiConnectionId: 'api',
        model: 'offline-a',
        maxOutputTokens: 2048,
      }),
    ).toThrow('INVALID_MODEL_PARAMETERS');
    expect(e.resources.model('a')!.revision).toBe(1);
  });
  it('selects a capable route with account capacity before random allocation', () => {
    const e = env();
    e.resources.saveApi({ ...e.api, id: 'free-api', quotaGroupId: 'free-account' }, null);
    e.resources.saveModel({ id: 'free', apiConnectionId: 'free-api', model: 'free-model' });
    e.pool('LARGE_EXECUTOR', ['a', 'free'], 'RANDOM');
    e.resources.freezeTask('task');
    for (const operationId of ['busy-1', 'busy-2']) {
      const call = e.execution(operationId);
      e.quota.acquire(call, e.resources.credential(call.config.id, 1)!);
      e.store.putRecord('operation', operationId, { status: 'UNKNOWN' });
    }
    expect(
      e.resources.route({ taskId: 'task', scopeId: 'w', epoch: 1, role: 'LARGE_EXECUTOR' })
        .modelEntryId,
    ).toBe('free');
    expect(() =>
      e.resources.route({
        taskId: 'task',
        scopeId: 'locked',
        epoch: 1,
        role: 'LARGE_EXECUTOR',
        pinnedModelEntryId: 'a',
      }),
    ).toThrow('MODEL_ACCOUNT_BUSY');
  });
});
describe('shared account release and credential fencing', () => {
  it('edits shared account limits atomically, fences stale sibling editors and preserves issued occupancy', () => {
    const e = env();
    e.resources.saveApi({ ...e.api, id: 'second', quota: { concurrency: 8 } }, null);
    expect(e.resources.api('second')!.quota).toEqual(e.api.quota);
    e.resources.saveModel({ id: 'other', apiConnectionId: 'second', model: 'offline-other' });
    const staleSibling = e.resources.api('second')!;
    const first = e.execution('issued-a'),
      second = e.execution('issued-b', 'other');
    for (const x of [first, second]) {
      e.quota.acquire(x, e.resources.credential(x.config.id, 1)!);
      e.store.putRecord('operation', x.operationId, {
        status: x === first ? 'DISPATCHED' : 'UNKNOWN',
      });
    }
    const issued = e.store.listRecords('resource-release');
    const update = (id: string, quota: ApiConnectionRecord['quota']) => {
      const api = e.resources.api(id)!;
      e.store.transaction(() =>
        e.resources.saveApi({ ...api, revision: api.revision + 1, quota }, api.revision),
      );
      expect(
        e.resources
          .catalog()
          .connections.every((a) => JSON.stringify(a.quota) === JSON.stringify(quota)),
      ).toBe(true);
    };
    update('api', { concurrency: 1, requestsPerMinute: 20, tokensPerMinute: 10000 });
    expect(e.resources.api('second')!.revision).toBe(2);
    expect(
      e.store.getRecord<ApiConnectionRecord>('resource-api-history', 'second:2')!.quota.concurrency,
    ).toBe(1);
    expect(() =>
      e.resources.saveApi({ ...staleSibling, revision: 2, quota: { concurrency: 8 } }, 1),
    ).toThrow('RESOURCE_VERSION_CONFLICT');
    const pending = [e.execution('next-a'), e.execution('next-b', 'other')];
    const blocked = () => {
      for (const x of pending)
        expect(() => e.quota.acquire(x, e.resources.credential(x.config.id, 1)!)).toThrowError(
          expect.objectContaining({ code: 'MODEL_ACCOUNT_BUSY' }),
        );
    };
    blocked();
    expect(e.store.listRecords('resource-release')).toEqual(issued);
    for (const x of [first, second])
      e.store.putRecord('operation', x.operationId, { status: 'SUCCEEDED' });
    update('second', { concurrency: 4, requestsPerMinute: 2, tokensPerMinute: 10000 });
    blocked(); // The two prior releases still count toward the shared RPM window.
    update('api', { concurrency: 4, requestsPerMinute: 10, tokensPerMinute: 80 });
    blocked(); // Existing token reservations remain in the shared minute window.
    update('second', { concurrency: 4, requestsPerMinute: 10, tokensPerMinute: 200 });
    for (const x of pending) e.quota.acquire(x, e.resources.credential(x.config.id, 1)!);
    expect(e.store.listRecords('resource-release')).toHaveLength(4);
    for (const x of issued) expect(e.store.listRecords('resource-release')).toContainEqual(x);
    expect(e.resources.model('a')!.revision).toBe(1);
    expect(e.resources.model('other')!.revision).toBe(1);
  });
  it('shares capacity across tasks and models and holds UNKNOWN reservations', () => {
    const e = env(),
      a = e.execution('one', 'a', 't1'),
      b = e.execution('two', 'b', 't2'),
      c = e.execution('three', 'c', 't3');
    for (const x of [a, b]) {
      e.quota.acquire(x, e.resources.credential(x.config.id, 1)!);
      e.store.putRecord('operation', x.operationId, { status: 'DISPATCHED' });
    }
    expect(() => e.quota.acquire(c, e.resources.credential(c.config.id, 1)!)).toThrowError(
      expect.objectContaining({ code: 'MODEL_ACCOUNT_BUSY' }),
    );
    e.store.putRecord('operation', 'one', { status: 'UNKNOWN' });
    expect(() => e.quota.acquire(c, e.resources.credential(c.config.id, 1)!)).toThrowError(
      expect.objectContaining({ code: 'MODEL_ACCOUNT_BUSY' }),
    );
    e.store.putRecord('operation', 'two', { status: 'SUCCEEDED' });
    e.quota.acquire(c, e.resources.credential(c.config.id, 1)!);
    expect(e.store.listRecords('resource-release')).toHaveLength(3);
  });
  it('rejects stale credential generation before any release', () => {
    const e = env(),
      x = e.execution('one'),
      before = e.resources.credential(x.config.id, 1)!;
    e.resources.saveApi(
      { ...e.api, revision: 2, credentialRef: randomUUID(), credentialGeneration: 2 },
      1,
    );
    expect(() => e.quota.acquire(x, before)).toThrowError(
      expect.objectContaining({ code: 'CREDENTIAL_GENERATION_CHANGED' }),
    );
    expect(e.store.listRecords('resource-release')).toHaveLength(0);
    e.quota.acquire(x, e.resources.credential(x.config.id, 1)!);
    expect(e.store.listRecords<any>('resource-release')[0].credentialGeneration).toBe(2);
  });
  it('does not confuse protocols with account identity', () => {
    const e = env();
    e.resources.saveApi({ ...e.api, id: 'second', quotaGroupId: 'separate' }, null);
    e.resources.saveModel({ id: 'other', apiConnectionId: 'second', model: 'offline-other' });
    for (const id of ['one', 'two']) {
      const x = e.execution(id);
      e.quota.acquire(x, e.resources.credential(x.config.id, 1)!);
      e.store.putRecord('operation', id, { status: 'DISPATCHED' });
    }
    const x = e.execution('three', 'other');
    expect(() => e.quota.acquire(x, e.resources.credential(x.config.id, 1)!)).not.toThrow();
  });
  it('applies configured rate limits and 429 cooldown separately from concurrency', () => {
    const e = env();
    e.resources.saveApi(
      { ...e.api, revision: 2, quota: { concurrency: 4, requestsPerMinute: 1 } },
      1,
    );
    const x = e.execution('one');
    e.quota.acquire(x, e.resources.credential(x.config.id, 1)!);
    e.store.putRecord('operation', 'one', { status: 'SUCCEEDED' });
    const next = e.execution('two');
    expect(() => e.quota.acquire(next, e.resources.credential(next.config.id, 1)!)).toThrowError(
      expect.objectContaining({ code: 'MODEL_ACCOUNT_BUSY' }),
    );
    e.quota.cooldown('one');
    expect(e.store.getRecord('resource-cooldown', 'account')).toBeTruthy();
  });
  it('keeps generation records immutable and retains un-migrated V1 credentials', () => {
    const e = env(),
      old = e.api.credentialRef!;
    expect(() =>
      e.resources.saveApi({ ...e.api, revision: 2, credentialRef: randomUUID() }, 1),
    ).toThrow('CREDENTIAL_GENERATION_INVALID');
    expect(() =>
      e.resources.saveApi({ ...e.api, revision: 2, quotaGroupId: 'new-account' }, 1),
    ).toThrow('API_IDENTITY_CHANGE_REQUIRES_NEW_CONNECTION');
    e.store.putRecord('connection', 'shared-legacy', {
      id: 'shared-legacy',
      revision: 1,
      label: 'Legacy',
      provider: 'anthropic',
      model: 'legacy',
      credentialRef: old,
      verification: 'UNTESTED',
      deleted: false,
    });
    e.resources.saveApi(
      { ...e.api, revision: 2, credentialRef: randomUUID(), credentialGeneration: 2 },
      1,
    );
    expect(e.resources.referencedCredential(old)).toBe(true);
    expect(e.resources.retiredCredentials()).not.toContain(old);
  });
  it('rejects a duplicate release id with a different task or prompt', () => {
    const e = env(),
      original = e.execution('release-id');
    e.quota.acquire(original, e.resources.credential(original.config.id, 1)!);
    expect(() =>
      e.quota.acquire(
        { ...original, taskId: 'another-task' },
        e.resources.credential(original.config.id, 1)!,
      ),
    ).toThrow('release identity');
    expect(() =>
      e.quota.acquire(
        { ...original, request: { ...original.request, prompt: 'Different work' } },
        e.resources.credential(original.config.id, 1)!,
      ),
    ).toThrow('release identity');
    expect(e.store.listRecords('resource-release')).toHaveLength(1);
  });
});
