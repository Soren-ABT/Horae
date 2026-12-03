import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactStore, openStore, type Store } from '../packages/storage/src/index.js';
import { ModelResourceAuthority } from '../packages/kernel/src/model-resources.js';
import {
  readActiveConnections,
  readModelResourceCatalog,
} from '../packages/kernel/src/resource-catalog-read.js';
import type { ApiConnectionRecord, ModelEntry } from '../packages/contracts/src/model-resources.js';

const fixtures: Array<{ directory: string; store: Store }> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const { directory, store } of fixtures.splice(0)) {
    store.close();
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-resource-read-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-resource-read-'));
  const store = openStore(directory);
  fixtures.push({ directory, store });
  const resources = new ModelResourceAuthority(store, new ArtifactStore(directory));
  const api: ApiConnectionRecord = {
    version: 2,
    id: 'api',
    revision: 1,
    label: 'Offline',
    provider: 'openai',
    endpoint: 'https://offline.invalid',
    credentialRef: `SECRET-${randomUUID()}`,
    credentialGeneration: 1,
    quotaGroupId: 'api',
    quota: { concurrency: 2 },
    enabled: true,
    deleted: false,
  };
  resources.saveApi(api, null);
  resources.saveModel({ id: 'model', apiConnectionId: api.id, model: 'offline-model' });
  return { store, resources, api };
}
function authorityRows(store: Store) {
  return {
    records: store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    events: store.db.prepare('SELECT * FROM events ORDER BY seq').all(),
    receipts: store.db.prepare('SELECT * FROM receipts ORDER BY id').all(),
  };
}

describe('active resource directory reads', () => {
  it('uses active indexes without parsing historical tombstones or credential references', () => {
    const env = fixture();
    const model = env.resources.model('model')!;
    env.store.transaction(() => {
      for (let index = 0; index < 10000; index++) {
        const id = `deleted-${String(index).padStart(5, '0')}`;
        env.store.putRecord('resource-api', id, {
          ...env.api,
          id,
          deleted: true,
          label: 'TOMBSTONE_MARKER',
        });
        env.store.putRecord('resource-model', id, {
          ...model,
          id,
          deleted: true,
          label: 'TOMBSTONE_MARKER',
        });
      }
    });
    const parse = JSON.parse;
    const parsed: string[] = [];
    vi.spyOn(JSON, 'parse').mockImplementation((text, reviver) => {
      parsed.push(text);
      return parse(text, reviver);
    });
    const list = vi.spyOn(env.store, 'listRecords').mockImplementation(() => {
      throw new Error('FULL_HISTORY_ARRAY');
    });
    const prepare = env.store.db.prepare.bind(env.store.db);
    const statements: string[] = [];
    vi.spyOn(env.store.db, 'prepare').mockImplementation((sql) => {
      statements.push(sql);
      return prepare(sql);
    });
    const before = authorityRows(env.store);
    parsed.length = 0;
    const result = readModelResourceCatalog(env.store);
    expect(result.connections).toHaveLength(1);
    expect(result.models).toHaveLength(1);
    expect(
      parsed.some((text) => text.includes('TOMBSTONE_MARKER') || text.includes('SECRET-')),
    ).toBe(false);
    expect(JSON.stringify(result)).not.toContain(env.api.credentialRef!);
    const queries = statements.filter((sql) =>
      sql.includes('FROM records INDEXED BY records_resource_'),
    );
    expect(queries).toHaveLength(2);
    for (const sql of queries) {
      const plan = JSON.stringify(prepare(`EXPLAIN QUERY PLAN ${sql}`).all());
      expect(plan).toContain(
        sql.includes('api_active')
          ? 'records_resource_api_active'
          : 'records_resource_model_active',
      );
      expect(plan).not.toContain('TEMP B-TREE');
    }
    list.mockRestore();
    expect(authorityRows(env.store)).toEqual(before);
  });
  it('retains full active rows, ordering, imported fields and legacy deleted/credential truthiness', () => {
    const env = fixture();
    for (const [index, deleted] of [undefined, null, false, 0, '', true, 1, 'false'].entries()) {
      const id = `import-${index}`;
      env.store.putRecord('resource-api', id, {
        ...env.api,
        id,
        deleted,
        credentialRef: index === 0 ? '' : env.api.credentialRef,
        importedExtension: { keep: true },
      });
      env.store.putRecord('resource-model', id, { ...env.resources.model('model')!, id, deleted });
    }
    const result = env.resources.catalog();
    expect(result.connections.map((row) => row.id)).toEqual([
      'api',
      'import-0',
      'import-1',
      'import-2',
      'import-3',
      'import-4',
    ]);
    expect(result.models.map((row) => row.id)).toEqual([
      'import-0',
      'import-1',
      'import-2',
      'import-3',
      'import-4',
      'model',
    ]);
    expect(result.connections[1]).toMatchObject({
      hasCredential: false,
      importedExtension: { keep: true },
    });
    expect(result.connections.slice(2).every((row) => row.hasCredential)).toBe(true);
    expect(
      result.connections.every((row) => !('deleted' in row) && !('credentialRef' in row)),
    ).toBe(true);
  });
  it('returns more than ten thousand active entries without an arbitrary directory cap', () => {
    const env = fixture();
    const model = env.resources.model('model')!;
    env.store.transaction(() => {
      for (let index = 0; index < 10000; index++) {
        const id = `active-${index}`;
        env.store.putRecord('resource-model', id, { ...model, id });
      }
    });
    expect(env.resources.catalog().models).toHaveLength(10001);
  });
  it('reflects direct imports, test status, migration and rollback without trusting changed()', () => {
    const env = fixture();
    const before = env.resources.catalog();
    const model = env.resources.model('model')!;
    env.store.putRecord('resource-model', 'model', { ...model, label: 'Imported directly' });
    expect(env.resources.catalog()).toMatchObject({
      revision: before.revision,
      models: [{ label: 'Imported directly' }],
    });
    expect(() =>
      env.store.transaction(() => {
        env.store.putRecord('resource-model', 'model', { ...model, label: 'Must roll back' });
        expect(env.resources.catalog().models[0]?.label).toBe('Must roll back');
        throw new Error('abort import');
      }),
    ).toThrow('abort import');
    expect(env.resources.catalog().models[0]?.label).toBe('Imported directly');
    env.resources.markTest('model', model.revision, true);
    expect(env.resources.catalog()).toMatchObject({
      revision: before.revision,
      models: [{ verification: 'VERIFIED' }],
    });
    const current = env.resources.model('model')!;
    const { nativeTools: _nativeTools, ...capabilities } = current.capabilities;
    env.store.putRecord('resource-model', current.id, { ...current, capabilities });
    env.resources.ensureConversationDefaults();
    expect(env.resources.catalog()).toMatchObject({
      revision: before.revision,
      models: [{ capabilities: { nativeTools: true }, revision: model.revision + 1 }],
    });
  });
  it('legacy list excludes deleted rows via its index and preserves the internal record contract', () => {
    const env = fixture();
    for (const [id, deleted] of [
      ['a', false],
      ['b', true],
      ['resource-internal', false],
    ] as const)
      env.store.putRecord('connection', id, {
        id,
        deleted,
        credentialRef: env.api.credentialRef,
        revision: 1,
      });
    expect(readActiveConnections(env.store)).toMatchObject([
      { id: 'a', credentialRef: env.api.credentialRef },
      { id: 'resource-internal' },
    ]);
    expect(
      readActiveConnections(env.store).filter((row) => !row.id.startsWith('resource-')),
    ).toHaveLength(1);
  });
  it('reopens the same authoritative data with additive indexes installed idempotently', () => {
    const env = fixture();
    const before = authorityRows(env.store);
    for (const name of [
      'records_resource_api_active',
      'records_resource_model_active',
      'records_connection_active',
      'records_resource_model_identity',
    ])
      env.store.db.exec(`DROP INDEX ${name}`);
    const directory = env.store.dataDir;
    env.store.close();
    const reopened = openStore(directory);
    fixtures.push({ directory, store: reopened });
    // Keep only one cleanup owner for the shared test directory.
    fixtures.splice(
      fixtures.findIndex((item) => item.store === env.store),
      1,
    );
    expect(authorityRows(reopened)).toEqual(before);
    expect(readModelResourceCatalog(reopened).models).toHaveLength(1);
    expect(reopened.db.pragma('user_version', { simple: true })).toBe(7);
  });
});
