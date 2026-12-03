import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../packages/storage/src/index.js';
import { DesktopReadModel, readDesktopPage } from '../packages/kernel/src/desktop-read.js';
import type { TaskView } from '../packages/contracts/src/task-view.js';

// The 10k fixture writes 30k rows; one page read is CPU-heavy under the 3-worker gate.
vi.setConfig({ testTimeout: 60_000 });

const handles: Array<{ store: Store; directory: string }> = [];
afterEach(() => {
  for (const { store, directory } of handles.splice(0)) {
    store.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function setup(count: number) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-desktop-read-'));
  const store = new Store(directory);
  handles.push({ store, directory });
  const task = (index: number) => ({
    id: `task-${String(index).padStart(6, '0')}`,
    title: `Chat ${index}`,
    status: 'READY',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
  });
  store.transaction(() => {
    for (let index = 0; index < count; index++) {
      const row = task(index);
      store.putRecord('task', row.id, row);
      store.putRecord('user-root', row.id, { taskId: row.id, goal: 'PRIVATE GOAL' });
      store.putRecord('operation', `operation-${index}`, {
        id: `operation-${index}`,
        taskId: row.id,
      });
    }
  });
  const view = vi.fn(
    (id: string) =>
      ({
        task: store.getRecord('task', id),
        operations: [],
        evidence: [],
        budget: { limit: 0, spent: 0, reserved: 0, unknown: 0, available: 0 },
      }) as TaskView,
  );
  const ports = { view, preset: vi.fn() };
  const model = new DesktopReadModel(store, ports);
  const read = (input: unknown = {}) => model.read(input);
  return { store, read, view, task, model, ports, directory };
}

describe('bounded desktop read domain', () => {
  it.each([100, 1000, 10000])(
    'materializes a page and one selected view with %i historical tasks',
    (count) => {
      const { store, read, view } = setup(count);
      const list = store.listRecords.bind(store);
      vi.spyOn(store, 'listRecords').mockImplementation((kind) => {
        if (['task', 'user-root', 'operation', 'evidence'].includes(kind))
          throw new Error('unbounded hot read');
        return list(kind);
      });
      const page = read({ taskId: 'task-000099', limit: 20 });
      expect(page.total).toBe(count);
      expect(page.navigation.conversations).toHaveLength(20);
      expect(page.selectedConversation?.taskId).toBe('task-000099');
      expect(view.mock.calls).toEqual([['task-000099']]);
      expect(JSON.stringify(page)).not.toContain('PRIVATE GOAL');
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(20000);
      expect(store.recordsForTask('operation', 'task-000099')).toHaveLength(1);
      const plan = store.db
        .prepare(
          "EXPLAIN QUERY PLAN SELECT json FROM records WHERE kind = ? AND json_extract(json, '$.taskId') = ? ORDER BY id",
        )
        .all('operation', 'task-000099') as Array<{ detail: string }>;
      expect(plan.some((row) => row.detail.includes('records_kind_task'))).toBe(true);
    },
  );

  it('keeps paging stable across task progress and invalidates membership changes', () => {
    const { store, task, read } = setup(40);
    const first = read({ limit: 20 });
    store.putRecord('task', task(0).id, {
      ...task(0),
      status: 'RUNNING',
      updatedAt: '2026-11-10T00:00:00Z',
    });
    const second = read({ limit: 20, cursor: first.nextCursor! });
    expect(
      new Set(
        [...first.navigation.conversations, ...second.navigation.conversations].map(
          (row) => row.taskId,
        ),
      ).size,
    ).toBe(40);
    store.putRecord('task', 'new-task', { ...task(42), id: 'new-task' });
    store.putRecord('user-root', 'new-task', { taskId: 'new-task' });
    expect(() => read({ cursor: first.nextCursor! })).toThrow(
      expect.objectContaining({ code: 'DESKTOP_NAVIGATION_CHANGED' }),
    );
    expect(() => read({ archived: true, cursor: first.nextCursor! })).toThrow(
      expect.objectContaining({ code: 'DESKTOP_NAVIGATION_CHANGED' }),
    );
  });

  it('pages archive-only results and keeps subagents out of user navigation', () => {
    const { store, task, read } = setup(4);
    store.putRecord('subagent-child', task(0).id, { childTaskId: task(0).id });
    const base = read().navigation.conversations[0]!;
    store.putRecord('navigation-conversation', base.taskId, { ...base, archived: true });
    expect(read().total).toBe(2);
    expect(read({ archived: true }).navigation.conversations).toMatchObject([
      { taskId: base.taskId, archived: true },
    ]);
  });

  it('reads completion events incrementally without building complete task views', () => {
    const { store, task, read, view } = setup(2);
    const first = read();
    store.putRecord('task', task(1).id, { ...task(1), status: 'ACCEPTED' });
    store.appendEvent({ taskId: task(1).id, type: 'HumanReviewRecorded', payload: {} });
    const next = read({ afterEvent: first.eventCursor });
    expect(next.completions).toEqual([{ taskId: task(1).id, title: task(1).title }]);
    expect(read({ afterEvent: next.eventCursor }).completions).toEqual([]);
    expect(view).not.toHaveBeenCalled();
  });

  it('propagates selected-view evidence failures instead of silently omitting a task', () => {
    const { store } = setup(1);
    expect(() =>
      readDesktopPage(
        store,
        {
          view: () => {
            throw new Error('ARTIFACT_CORRUPT');
          },
          preset: vi.fn(),
        },
        { taskId: 'task-000000' },
      ),
    ).toThrow('ARTIFACT_CORRUPT');
  });

  it('omits unchanged directories, invalidates configuration changes and does not invalidate on task progress', () => {
    const { store, read, task, ports } = setup(25);
    const project = {
      id: 'project',
      name: 'Project',
      revision: 1,
      roots: [],
      primaryRootId: null,
      createdAt: '2026-11-11T00:00:00Z',
      updatedAt: '2026-11-11T00:00:00Z',
      deletedAt: '',
    };
    store.putRecord('navigation-project', project.id, project);
    store.putRecord('run-preset', 'preset', { id: 'preset', revision: 1, deletedAt: '' });
    store.putRecord('run-preset-version', 'preset:1', {
      id: 'preset',
      revision: 1,
      name: 'Preset',
    });
    ports.preset.mockImplementation(({ presetId, revision }) =>
      store.getRecord('run-preset-version', `${presetId}:${revision}`),
    );
    const first = read();
    expect(first.navigation.projects).toEqual([project]);
    expect(ports.preset).toHaveBeenCalledTimes(1);
    expect(read().configurationHash).toBe(first.configurationHash);
    expect(ports.preset).toHaveBeenCalledTimes(1);
    store.putRecord('task', task(0).id, {
      ...task(0),
      status: 'RUNNING',
      updatedAt: '2026-11-11T00:00:00Z',
    });
    expect(read({ knownConfigurationHash: first.configurationHash }).navigation).toMatchObject({
      projects: null,
      presets: null,
      preferences: null,
    });
    store.putRecord('navigation-project', project.id, { ...project, revision: 2, name: 'Renamed' });
    const changed = read({
      knownConfigurationHash: first.configurationHash,
      cursor: first.nextCursor!,
    });
    expect(changed.configurationHash).not.toBe(first.configurationHash);
    expect(changed.navigation.projects).toMatchObject([{ name: 'Renamed' }]);
    expect(changed.total).toBe(25);
    store.putRecord('navigation-preferences', 'default', {
      revision: 2,
      defaultPresetId: 'preset',
    });
    const preferences = read({ knownConfigurationHash: changed.configurationHash });
    expect(preferences.navigation.preferences).toEqual({ revision: 2, defaultPresetId: 'preset' });
    store.putRecord('run-preset', 'preset', {
      id: 'preset',
      revision: 2,
      deletedAt: '2026-11-11T00:00:00Z',
    });
    expect(
      read({ knownConfigurationHash: preferences.configurationHash }).navigation.presets,
    ).toEqual([]);
  });

  it('bounds cold catalog reads before parsing and never caches a failed directory', () => {
    const { store, read, ports } = setup(1);
    store.putRecord('run-preset', 'broken', { id: 'broken', revision: 1, deletedAt: null });
    expect(() => read()).toThrow(expect.objectContaining({ code: 'PRESET_NOT_FOUND' }));
    store.putRecord('run-preset-version', 'broken:1', { id: 'broken', revision: 1, name: 'Fixed' });
    ports.preset.mockImplementation(() => {
      throw new Error('preset read failed');
    });
    expect(() => read()).toThrow('preset read failed');
    ports.preset.mockImplementation(({ presetId, revision }) =>
      store.getRecord('run-preset-version', `${presetId}:${revision}`),
    );
    expect(read().navigation.presets).toMatchObject([{ name: 'Fixed' }]);
    store.putRecord('navigation-project', 'oversized', {
      id: 'oversized',
      name: 'x'.repeat(2 * 1024 * 1024),
      deletedAt: null,
    });
    expect(() => read()).toThrow(
      expect.objectContaining({ code: 'DESKTOP_CONFIGURATION_TOO_LARGE' }),
    );
    store.deleteRecord('navigation-project', 'oversized');
    expect(read().navigation.projects).toEqual([]);
  });

  it('preserves directories over ten thousand items when they fit the existing byte limit', () => {
    const { store, read } = setup(0);
    const at = '2026-11-11T00:00:00.000Z';
    store.transaction(() => {
      for (let index = 0; index < 10001; index++)
        store.putRecord('navigation-project', `p${index}`, {
          id: `p${index}`,
          name: `P${index}`,
          revision: 1,
          roots: [],
          primaryRootId: null,
          createdAt: at,
          updatedAt: at,
          deletedAt: null,
        });
    });
    const result = read();
    expect(result.navigation.projects).toHaveLength(10001);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(2 * 1024 * 1024);
  });

  it('forces a directory refresh after reader replacement and rolls back directory invalidation', () => {
    const { store, read, ports } = setup(2);
    const first = read();
    expect(() =>
      store.transaction(() => {
        store.putRecord('navigation-preferences', 'default', {
          revision: 2,
          defaultPresetId: 'uncommitted',
        });
        throw new Error('rollback');
      }),
    ).toThrow('rollback');
    expect(read({ knownConfigurationHash: first.configurationHash }).configurationHash).toBe(
      first.configurationHash,
    );
    const replacement = new DesktopReadModel(store, ports).read({
      knownConfigurationHash: first.configurationHash,
    });
    expect(replacement.configurationHash).not.toBe(first.configurationHash);
    expect(replacement.navigation.projects).toEqual([]);
  });

  it('seeks across pinned/time/id ties without repeating or skipping rows, and accepts legacy offset cursors', () => {
    const { store, task, read } = setup(24);
    for (let index = 0; index < 24; index++) {
      const base = read({ taskId: task(index).id }).selectedConversation!;
      store.putRecord('navigation-conversation', base.taskId, {
        ...base,
        pinned: index % 3 === 0,
        updatedAt: `2026-11-${index % 2 === 0 ? '10' : '09'}T00:00:00Z`,
      });
    }
    const expected = store.db
      .prepare(
        `SELECT t.id FROM records t
      JOIN records r ON r.kind='user-root' AND r.id=t.id AND json_extract(r.json,'$.taskId')=t.id
      LEFT JOIN records n ON n.kind='navigation-conversation' AND n.id=t.id
      WHERE t.kind='task' AND COALESCE(json_extract(n.json,'$.archived'),0)=0
      ORDER BY COALESCE(json_extract(n.json,'$.pinned'),0) DESC,
      COALESCE(json_extract(n.json,'$.updatedAt'),json_extract(t.json,'$.createdAt')) DESC,t.id ASC`,
      )
      .all() as { id: string }[];
    const actual: string[] = [];
    let page = read({ limit: 3 });
    const first = page;
    for (;;) {
      actual.push(...page.navigation.conversations.map((row) => row.taskId));
      if (!page.seekCursor) break;
      expect(page.seekCursor.anchor).toBeDefined();
      page = read({ limit: 3, cursor: page.seekCursor });
    }
    expect(actual).toEqual(expected.map((row) => row.id));
    expect(
      read({ limit: 3, cursor: { catalogHash: first.nextCursor!.catalogHash, offset: 3 } })
        .navigation.conversations,
    ).toEqual(read({ limit: 3, cursor: first.seekCursor! }).navigation.conversations);
    expect(() =>
      read({
        cursor: {
          ...first.seekCursor!,
          anchor: { ...first.seekCursor!.anchor!, taskId: 'missing' },
        },
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_NAVIGATION_CURSOR' }));
  });

  it('uses bounded index ranges and cached totals instead of a historical count or sort', () => {
    const { store, read } = setup(100);
    const first = read({ limit: 20 });
    const prepared = vi.spyOn(store.db, 'prepare');
    read({ cursor: first.seekCursor!, knownConfigurationHash: first.configurationHash });
    const queries = prepared.mock.calls.map(([sql]) => sql);
    expect(queries.some((sql) => /COUNT\(\*\)/i.test(sql))).toBe(false);
    expect(
      queries.some((sql) => /records_desktop_projects|records_desktop_presets/.test(sql)),
    ).toBe(false);
    const pageQueries = queries.filter((sql) =>
      sql.includes('INDEXED BY desktop_conversation_page'),
    );
    expect(pageQueries).toHaveLength(1);
    const plan = store.db
      .prepare('EXPLAIN QUERY PLAN ' + pageQueries[0])
      .all(0, 0, first.seekCursor!.anchor!.sortAt, first.seekCursor!.anchor!.taskId, 21) as {
      detail: string;
    }[];
    expect(
      plan.some(
        (row) =>
          row.detail.includes('desktop_conversation_page') && row.detail.includes('task_id>?'),
      ),
    ).toBe(true);
    expect(plan.some((row) => /TEMP B-TREE|SCAN c\b/.test(row.detail))).toBe(false);
  });
});
