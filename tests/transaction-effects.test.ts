import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { Store } from '../packages/storage/src/store.js';

const fixtures: Array<{ store: Store; directory: string }> = [];
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-transaction-effects-'));
  const store = new Store(directory);
  fixtures.push({ store, directory });
  return store;
}
afterEach(() => {
  for (const { store, directory } of fixtures.splice(0)) {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it('joins a successful nested savepoint to the actual outer transaction outcome', () => {
  const store = fixture(),
    events: string[] = [];
  expect(() =>
    store.transaction(() => {
      store.afterTransaction(
        () => events.push('commit-a'),
        () => events.push('rollback-a'),
      );
      store.transaction(() => {
        store.putRecord('fixture', 'nested', { value: 1 });
        store.afterTransaction(
          () => events.push('commit-b'),
          () => events.push('rollback-b'),
        );
      });
      expect(events).toEqual([]);
      throw Error('outer failure');
    }),
  ).toThrow('outer failure');
  expect(events).toEqual(['rollback-b', 'rollback-a']);
  expect(store.getRecord('fixture', 'nested')).toBeUndefined();
});

it('compensates a failed inner savepoint without discarding successful outer effects', () => {
  const store = fixture(),
    events: string[] = [];
  store.transaction(() => {
    store.afterTransaction(
      () => events.push('commit-a'),
      () => events.push('rollback-a'),
    );
    expect(() =>
      store.transaction(() => {
        store.afterTransaction(
          () => events.push('commit-b'),
          () => events.push('rollback-b'),
        );
        throw Error('inner failure');
      }),
    ).toThrow('inner failure');
    store.putRecord('fixture', 'outer', { value: 2 });
    expect(events).toEqual(['rollback-b']);
  });
  expect(events).toEqual(['rollback-b', 'commit-a']);
  expect(store.getRecord('fixture', 'outer')).toEqual({ value: 2 });
});

it('compensates when SQLite itself rejects COMMIT after the action returned', () => {
  const store = fixture(),
    events: string[] = [];
  store.db.pragma('foreign_keys = ON');
  store.db.exec(
    'CREATE TABLE parent(id INTEGER PRIMARY KEY); CREATE TABLE child(parent_id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)',
  );
  expect(() =>
    store.transaction(() => {
      store.db.prepare('INSERT INTO child VALUES (1)').run();
      store.afterTransaction(
        () => events.push('commit'),
        () => events.push('rollback'),
      );
    }),
  ).toThrow();
  expect(events).toEqual(['rollback']);
  expect(store.db.prepare('SELECT * FROM child').all()).toEqual([]);
});

it('never compensates already committed facts when post-commit cleanup fails', () => {
  const store = fixture(),
    events: string[] = [];
  expect(() =>
    store.transaction(() => {
      store.putRecord('fixture', 'committed', { value: 3 });
      store.afterTransaction(
        () => {
          throw Error('cleanup failure');
        },
        () => events.push('rollback'),
      );
      store.afterTransaction(
        () => events.push('second cleanup'),
        () => events.push('second rollback'),
      );
    }),
  ).toThrow('COMMITTED_TRANSACTION_EFFECT_RECOVERY_REQUIRED');
  expect(store.getRecord('fixture', 'committed')).toEqual({ value: 3 });
  expect(events).toEqual(['second cleanup']);
  expect(() =>
    store.afterTransaction(
      () => {},
      () => {},
    ),
  ).toThrow('TRANSACTION_EFFECT_OUTSIDE_TRANSACTION');
});

it('refuses an effect inside a raw SQLite outer transaction whose final outcome Store cannot own', () => {
  const store = fixture();
  store.db.transaction(() => {
    expect(() =>
      store.transaction(() =>
        store.afterTransaction(
          () => {},
          () => {},
        ),
      ),
    ).toThrow('TRANSACTION_EFFECT_OUTSIDE_TRANSACTION');
  })();
});
