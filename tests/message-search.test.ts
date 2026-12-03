import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  QueryUserMessagesInputSchema,
  OpenUserMessageSearchSourceInputSchema,
  MESSAGE_SEARCH_LIMITS as L,
  type UserMessageSearchPage,
  type UserMessageSearchSource,
  type UserMessageSearchSourceView,
} from '../packages/contracts/src/message-search.js';
import { canonicalJson, type Task, type Operation } from '../packages/contracts/src/index.js';
import type { UserMessageRecord, UserTaskState } from '../packages/contracts/src/user-task.js';
import { Engine } from '../packages/kernel/src/engine.js';
import { UserMessageSearchAuthority } from '../packages/kernel/src/message-search.js';
import { ArtifactStore, Store } from '../packages/storage/src/index.js';
import { KernelClient } from '../dist/packages/kernel/src/index.js';

const environments: Array<{ dir: string; store: Store; client?: KernelClient }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const { dir, store, client } of environments.splice(0)) {
    await client?.close();
    if (store.db.open) store.close();
    if (
      dirname(resolve(dir)) !== resolve(tmpdir()) ||
      !basename(dir).startsWith('horae-message-search-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function fixture(goal = 'Root goal with GOAL_ONLY') {
  const dir = mkdtempSync(join(tmpdir(), 'horae-message-search-'));
  const store = new Store(dir),
    artifacts = new ArtifactStore(dir);
  const record: (typeof environments)[number] = { dir, store };
  environments.push(record);
  const ownerId = randomUUID(),
    owner = { id: ownerId, epoch: store.claimOwner(ownerId, Date.now(), 60000) };
  const engine = new Engine(store, artifacts, owner);
  store.putRecord('connection', 'offline', {
    id: 'offline',
    label: 'Offline',
    provider: 'openai',
    model: 'offline',
    revision: 1,
    credentialRef: randomUUID(),
    verification: 'UNTESTED',
    deleted: false,
  });
  const zero = { numerator: 0, denominator: 1 };
  engine.userCreate('task', {
    mode: 'general',
    goal,
    connectionId: 'offline',
    connectionRevision: 1,
    budgetMicroUsd: 10000,
    maxOutputTokens: 100,
    priceProfile: {
      id: 'price',
      revision: 1,
      provider: 'openai',
      model: 'offline',
      usageProfile: 'openai-responses-text-v1',
      currency: 'USD',
      unit: 'microUSD',
      requestShape: 'text-single-standard-no-tools-v1',
      rates: {
        input: zero,
        cachedInput: zero,
        output: zero,
        cacheWriteShort: zero,
        cacheWriteLong: zero,
      },
      fixedRequestMicroUsd: 10,
      inputTokenCeiling: 10000,
      outputTokenCeiling: 100,
      provenance: {
        kind: 'user-configured',
        reference: 'Offline metadata and artifact fixture; no API calls',
      },
    },
  });
  let now = 1000;
  const authority = new UserMessageSearchAuthority(store, artifacts, () => now);
  const add = (text: string, overrides: Partial<UserMessageRecord> = {}) => {
    const state = store.getRecord<UserTaskState>('user-state', 'task')!;
    const message: UserMessageRecord = {
      id: `message-${state.nextMessageSequence}`,
      taskId: 'task',
      sequence: state.nextMessageSequence++,
      role: 'user',
      inputVersion: 1,
      contractVersion: 1,
      artifactHash: artifacts.put(text).hash,
      operationId: null,
      turnId: null,
      kind: 'supplement',
      ...overrides,
    };
    store.putRecord('user-state', 'task', state);
    store.putRecord('user-message', message.id, message);
    return message;
  };
  const task = () => store.getRecord<Task>('task', 'task')!;
  const updateTask = (changes: Partial<Task>) =>
    store.putRecord('task', 'task', { ...task(), ...changes });
  const search = (query: string, extra: Record<string, unknown> = {}) =>
    authority.query({ taskId: 'task', query, ...extra });
  const all = (query: string, extra: Record<string, unknown> = {}) => {
    const pages: UserMessageSearchPage[] = [];
    let page = search(query, extra);
    pages.push(page);
    while (page.nextCursor) {
      page = search(query, { ...extra, cursor: page.nextCursor });
      pages.push(page);
    }
    return pages;
  };
  return {
    dir,
    store,
    artifacts,
    engine,
    owner,
    record,
    authority,
    add,
    task,
    updateTask,
    search,
    all,
    advance: (ms: number) => {
      now += ms;
    },
  };
}
function persistence(store: Store) {
  return canonicalJson({
    records: store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    receipts: store.db.prepare('SELECT * FROM receipts ORDER BY id').all(),
    events: store.db.prepare('SELECT * FROM events ORDER BY seq').all(),
    metadata: store.db.prepare('SELECT * FROM metadata ORDER BY key').all(),
  });
}
function source(message: UserMessageRecord): UserMessageSearchSource {
  return {
    kind: 'MESSAGE',
    taskId: message.taskId,
    messageId: message.id,
    sequence: message.sequence,
    artifactHash: message.artifactHash,
  };
}

describe('bounded current-task public message full-text search', () => {
  it.each([
    { taskId: 'task', query: '' },
    { taskId: 'task', query: '   ' },
    { taskId: 'task', query: 'a'.repeat(257) },
    { taskId: 'task', query: 'x', role: 'tool' },
    { taskId: 'task', query: 'x', history: 'current' },
    { taskId: 'task', query: 'x', limit: 51 },
    { taskId: 'task', query: 'x', cursor: 'fake' },
    { taskId: 'task', query: 'x', offset: 30 },
    { taskId: 'task', query: 'x', allowedTools: ['project.read'] },
  ])('contract rejects unsafe or ambiguous input %j', (raw) =>
    expect(QueryUserMessagesInputSchema.safeParse(raw).success).toBe(false),
  );
  it('contract normalizes literal queries and rejects extra source authority', () => {
    expect(QueryUserMessagesInputSchema.parse({ taskId: 'task', query: '  X  ' })).toEqual({
      taskId: 'task',
      query: 'X',
      role: 'all',
      history: 'all',
      limit: 20,
    });
    expect(
      OpenUserMessageSearchSourceInputSchema.safeParse({
        source: { kind: 'ROOT_GOAL', taskId: 'task', contentHash: 'a'.repeat(64), grant: true },
      }).success,
    ).toBe(false);
  });
  it('finds the root goal and complete bodies after 8KiB, beyond twenty messages and sequence gaps', () => {
    const env = fixture();
    for (let n = 0; n < 24; n++) env.add(`public ${n}`);
    env.add('excluded local', { reasoningWorkUnitId: 'unit' });
    const target = env.add('中'.repeat(9000) + '\nPREFIX Needle 中文 suffix', {
      role: 'assistant',
      kind: 'candidate',
    });
    const page = env.all('needle').at(-1)!;
    expect(page.total).toBe(1);
    const hit = page.items[0]!;
    expect(hit.source).toEqual(source(target));
    expect(hit.matchStart).toBe(9008);
    expect(hit.matchEnd).toBe(9014);
    expect(hit.size).toBeGreaterThan(8192);
    expect(hit.excerpt).toContain('Needle 中文');
    expect(env.search('goal_only').items[0]?.source.kind).toBe('ROOT_GOAL');
  });
  it('searches delivered answer originals without making a candidate or exposing private reasoning', () => {
    const env = fixture('plain');
    const body = '已交付 ANSWER_ONLY_SOURCE · original text',
      message = env.add(body, { role: 'assistant', kind: 'answer' });
    env.add('ANSWER_ONLY_SOURCE private advice', {
      role: 'assistant',
      kind: 'answer',
      reasoningWorkUnitId: 'private',
    });
    const before = persistence(env.store);
    expect(env.store.getRecord<UserTaskState>('user-state', 'task')!.candidate).toBeNull();
    const result = env.search('ANSWER_ONLY_SOURCE', {
      role: 'assistant',
      history: 'current-at-start',
    });
    expect(result.total).toBe(1);
    expect(result.items[0]).toMatchObject({
      source: source(message),
      messageKind: 'answer',
      historicalAtStart: false,
    });
    expect(env.authority.openSource({ source: source(message) })).toMatchObject({
      text: body,
      source: source(message),
      historical: false,
    });
    expect(persistence(env.store)).toBe(before);
    env.updateTask({ status: 'CANCELLED' });
    expect(env.search('ANSWER_ONLY_SOURCE', { history: 'current-at-start' }).total).toBe(0);
    expect(env.search('ANSWER_ONLY_SOURCE').items).toMatchObject([
      { messageKind: 'answer', historicalAtStart: true },
    ]);
  });
  it('searches literal Unicode without lowercase-offset drift or regex semantics', () => {
    const env = fixture('plain');
    const text = 'İ😀 Kelvin 中文 [a.*] EVIDENCE';
    env.add(text);
    for (const query of ['kelvin', '[a.*]', '中文', 'evidence']) {
      const hit = env.search(query).items[0]!;
      expect(text.slice(hit.matchStart, hit.matchEnd)).toBe(
        query === 'kelvin' ? 'Kelvin' : query === 'evidence' ? 'EVIDENCE' : query,
      );
      expect(hit.excerptStart).toBe(0);
    }
  });
  it('excludes tool, recall, cluster, invalid and local reasoning while retaining duplicate public text identities', () => {
    const env = fixture('plain');
    for (const kind of ['tool', 'recall', 'cluster', 'invalid'] as const)
      env.add('secret-only', { kind, role: 'assistant' });
    env.add('secret-only', { kind: 'candidate', role: 'assistant', reasoningWorkUnitId: 'unit' });
    env.add('secret-only', { kind: 'supplement', role: 'user', internal: true });
    expect(env.all('secret-only').at(-1)?.total).toBe(0);
    const a = env.add('public duplicate'),
      b = env.add('public duplicate');
    expect(env.search('duplicate').items.map((hit) => hit.source)).toEqual([source(a), source(b)]);
  });
  it('applies role and start-time history filters before scanning', () => {
    const env = fixture('needle goal');
    env.add('needle old', { inputVersion: 2 });
    env.add('needle assistant', { role: 'assistant', kind: 'review' });
    expect(env.search('needle', { role: 'assistant' }).items).toHaveLength(1);
    expect(env.search('needle', { history: 'current-at-start' }).items).toHaveLength(2);
    env.updateTask({ status: 'CANCELLED' });
    expect(env.search('needle', { history: 'current-at-start' }).total).toBe(0);
    expect(env.search('needle').items.every((hit) => hit.historicalAtStart)).toBe(true);
  });
  it('uses operation owner/auth for historical classification without treating billing progress as source changes', () => {
    const env = fixture('plain');
    const operation: Operation = {
      id: 'op',
      taskId: 'task',
      attemptId: 'attempt',
      ownerEpoch: 2,
      authorizationVersion: 2,
      inputVersion: 1,
      contractVersion: 1,
      capability: 'model.request',
      resourceKey: 'model',
      reserve: 10,
      actualCost: 10,
      status: 'SUCCEEDED',
      effectOutcome: 'SUCCEEDED',
      arguments: {},
      replayPolicy: 'NEVER',
    };
    env.store.putRecord('operation', operation.id, operation);
    env.add('needle', { role: 'assistant', kind: 'progress', operationId: operation.id });
    expect(env.search('needle').items[0]?.historicalAtStart).toBe(true);
  });
  it('reserves at most 1MiB before reading and returns partial progress until an exact final total', () => {
    const env = fixture('plain');
    for (let n = 0; n < 40; n++) env.add('x'.repeat(40000) + ` needle ${n}`);
    const reads = vi.spyOn(env.artifacts, 'read');
    let page = env.search('needle', { limit: 50 }),
      previous = 0;
    const ids: string[] = [];
    for (;;) {
      expect(page.scannedBytes - previous).toBeLessThanOrEqual(L.readBytesPerCall);
      expect(reads.mock.calls.every((call) => call[1] === L.messageBytes)).toBe(true);
      ids.push(...page.items.map((hit) => canonicalJson(hit.source)));
      expect(Buffer.byteLength(canonicalJson(page))).toBeLessThanOrEqual(L.responseBytes);
      if (!page.nextCursor) break;
      expect(page.complete).toBe(false);
      expect(page.total).toBeNull();
      previous = page.scannedBytes;
      reads.mockClear();
      page = env.search('needle', { limit: 50, cursor: page.nextCursor });
    }
    expect(page).toMatchObject({ complete: true, total: 40, matchedSoFar: 40, scannedSources: 41 });
    expect(new Set(ids).size).toBe(40);
  });
  it('freezes versions and range, surfaces newer messages and replays the exact same cursor page', () => {
    const env = fixture('plain');
    for (let n = 0; n < 34; n++) env.add('needle');
    const first = env.search('needle', { limit: 3 });
    env.add('needle new');
    env.updateTask({
      inputVersion: 2,
      contractVersion: 2,
      authorizationVersion: 2,
      ownerEpoch: 2,
      status: 'CANCELLED',
    });
    const second = env.search('needle', { limit: 3, cursor: first.nextCursor });
    expect(second).toMatchObject({
      snapshot: { inputVersion: 1, cancelled: false },
      newerMessagesAvailable: true,
      maxSequence: 34,
      matchedSoFar: 6,
    });
    expect(second.items.every((hit) => !hit.historicalAtStart)).toBe(true);
    expect(env.search('needle', { limit: 3, cursor: first.nextCursor })).toEqual(second);
    const opened = env.authority.openSource({ source: second.items[0]!.source });
    expect(opened.historical).toBe(true);
  });
  it.each(['hash', 'delete', 'goal', 'operation'] as const)(
    'rejects changed frozen %s before continuing or replaying',
    (change) => {
      const env = fixture('plain');
      const message = env.add('needle');
      env.add('needle');
      const page = env.search('needle', { limit: 1 });
      if (change === 'delete')
        env.store.db
          .prepare("DELETE FROM records WHERE kind='user-message' AND id=?")
          .run(message.id);
      if (change === 'hash')
        env.store.putRecord('user-message', message.id, {
          ...message,
          artifactHash: env.artifacts.put('replacement').hash,
        });
      if (change === 'goal')
        env.store.putRecord('user-root', 'task', {
          ...env.store.getRecord<object>('user-root', 'task'),
          goal: 'changed',
        });
      if (change === 'operation')
        env.store.putRecord('user-message', message.id, { ...message, kind: 'tool' });
      expect(() => env.search('needle', { limit: 1, cursor: page.nextCursor })).toThrow(
        /Frozen message sources changed/,
      );
    },
  );
  it('rejects cursor substitutions, unknown/restarted cursors and expiry without durable scan records', () => {
    const env = fixture('plain');
    env.add('needle');
    env.add('needle');
    const page = env.search('needle', { limit: 1 });
    expect(() => env.search('other', { limit: 1, cursor: page.nextCursor })).toThrow(/bound to/);
    expect(() => env.search('needle', { limit: 2, cursor: page.nextCursor })).toThrow(/bound to/);
    const restarted = new UserMessageSearchAuthority(env.store, env.artifacts);
    expect(() =>
      restarted.query({ taskId: 'task', query: 'needle', limit: 1, cursor: page.nextCursor }),
    ).toThrow(/expired/);
    env.advance(L.ttlMs);
    expect(() => env.search('needle', { limit: 1, cursor: page.nextCursor })).toThrow(/expired/);
  });
  it('keeps four bounded sessions and explicitly expires the oldest when a fifth starts', () => {
    const env = fixture('plain');
    env.add('needle');
    env.add('needle');
    const first = env.search('needle', { limit: 1 });
    for (let n = 0; n < 4; n++) env.search(`needle${n}`);
    expect(() => env.search('needle', { limit: 1, cursor: first.nextCursor })).toThrow(/expired/);
  });
  it.each(['missing', 'corrupt', 'oversize', 'utf8'] as const)(
    'fails explicitly for %s source instead of declaring an empty complete result',
    (failure) => {
      const env = fixture('plain');
      const message = env.add(failure === 'oversize' ? 'x'.repeat(L.messageBytes + 1) : 'needle');
      if (failure === 'missing') unlinkSync(env.artifacts.pathFor(message.artifactHash));
      if (failure === 'corrupt')
        writeFileSync(env.artifacts.pathFor(message.artifactHash), 'broken');
      if (failure === 'utf8')
        env.store.putRecord('user-message', message.id, {
          ...message,
          artifactHash: env.artifacts.put(Buffer.from([0xff])).hash,
        });
      expect(() => env.search('needle')).toThrow(/Cannot read complete registered message/);
    },
  );
  it('opens only exact public sources and returns complete UTF8 text without creating artifacts or acceptance', () => {
    const env = fixture('goal only');
    const body = 'head\n' + '文'.repeat(15000) + '\nneedle';
    const message = env.add(body);
    const hit = env.search('needle').items[0]!;
    const before = persistence(env.store);
    expect(env.authority.openSource({ source: hit.source })).toMatchObject({
      source: source(message),
      text: body,
      size: Buffer.byteLength(body),
      contentHash: message.artifactHash,
      historical: false,
    });
    const goalHit = env.search('goal').items[0]!;
    expect(env.authority.openSource({ source: goalHit.source }).text).toBe('goal only');
    expect(() =>
      env.authority.openSource({ source: { ...source(message), taskId: 'other-task' } }),
    ).toThrow();
    expect(() =>
      env.authority.openSource({ source: { ...source(message), sequence: message.sequence + 1 } }),
    ).toThrow(/Exact public/);
    expect(persistence(env.store)).toBe(before);
  });
  it('rejects opening excluded sources even when their hash is known', () => {
    const env = fixture();
    const local = env.add('private reasoning', { reasoningWorkUnitId: 'unit' });
    expect(() => env.authority.openSource({ source: source(local) })).toThrow(/Exact public/);
    const tool = env.add('tool body', { kind: 'tool' });
    expect(() => env.authority.openSource({ source: source(tool) })).toThrow(/Exact public/);
  });
  it('requires valid task/root identity and rejects duplicate catalog sequences', () => {
    const env = fixture();
    expect(() => env.authority.query({ taskId: 'absent', query: 'x' })).toThrow(
      /valid registered user task/,
    );
    env.add('one');
    env.add('two', { sequence: 1 });
    expect(() => env.search('x')).toThrow(/sequence is inconsistent/);
  });
  it('keeps SQL metadata scoped to the selected task and leaves all durable authority and billing unchanged', () => {
    const env = fixture();
    env.add('needle');
    for (let n = 0; n < 100; n++)
      env.store.putRecord('user-message', `foreign-${n}`, { taskId: 'other-task', corrupt: true });
    const fullScan = vi.spyOn(env.store, 'listRecords'),
      scoped = vi.spyOn(env.store, 'listTaskRecords');
    const before = persistence(env.store);
    const page = env.search('needle');
    env.authority.openSource({ source: page.items[0]!.source });
    expect(fullScan).not.toHaveBeenCalled();
    expect(
      scoped.mock.calls.every(
        (call) => call[0] === 'user-message' && call[1] === 'task' && call[2] === 2001,
      ),
    ).toBe(true);
    expect(persistence(env.store)).toBe(before);
  });
  it('artifact maxBytes rejects before allocation while default complete reads remain unchanged', () => {
    const env = fixture();
    const body = env.artifacts.put('a'.repeat(1024));
    expect(() => env.artifacts.read(body.hash, 1023)).toThrow('ARTIFACT_TOO_LARGE_OR_INVALID');
    expect(env.artifacts.read(body.hash, 1024).length).toBe(1024);
    expect(env.artifacts.read(body.hash).toString()).toBe('a'.repeat(1024));
    expect(() => env.artifacts.read(body.hash, -1)).toThrow('INVALID_ARTIFACT_READ_LIMIT');
  });
  it('keeps escaped-control excerpts under the response cap without losing any source on continuation', () => {
    const env = fixture('plain');
    for (let n = 0; n < 55; n++) env.add('\u0001'.repeat(400) + `needle ${n}`);
    const pages = env.all('needle', { limit: 50 });
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.at(-1)?.total).toBe(55);
    const hits = pages.flatMap((page) => page.items);
    expect(new Set(hits.map((hit) => canonicalJson(hit.source))).size).toBe(55);
    for (const page of pages)
      expect(Buffer.byteLength(canonicalJson(page))).toBeLessThanOrEqual(L.responseBytes);
  });
  it('reports large root goals independently from the message byte cap and creates no goal artifact', () => {
    const goal = '中'.repeat(30000) + ' root-marker';
    const env = fixture(goal),
      before = persistence(env.store);
    const hit = env.search('root-marker').items[0]!;
    expect(hit.source.kind).toBe('ROOT_GOAL');
    expect(hit.size).toBeGreaterThan(L.messageBytes);
    expect(env.authority.openSource({ source: hit.source }).text).toBe(goal);
    expect(persistence(env.store)).toBe(before);
  });
  it('does not let runtime progress invalidate cursors and verifies frozen sources again before cached replay', () => {
    const env = fixture('plain');
    const firstMessage = env.add('needle');
    env.add('needle');
    env.add('needle');
    const first = env.search('needle', { limit: 1 });
    env.updateTask({
      revision: env.task().revision + 1,
      spent: 10,
      frontier: { summary: 'new progress', nextSteps: [], unresolved: [] },
    });
    const second = env.search('needle', { limit: 1, cursor: first.nextCursor });
    expect(second.matchedSoFar).toBe(2);
    env.store.putRecord('user-message', firstMessage.id, { ...firstMessage, kind: 'tool' });
    expect(() => env.search('needle', { limit: 1, cursor: first.nextCursor })).toThrow(
      /Frozen message sources changed/,
    );
  });
  it('rejects unregistered sequence boundaries and missing source operations', () => {
    const env = fixture();
    const message = env.add('needle', { operationId: 'missing-operation' });
    expect(() => env.search('needle')).toThrow(/operation is not registered/);
    env.store.putRecord('user-message', message.id, {
      ...message,
      operationId: null,
      sequence: 100,
    });
    expect(() => env.search('needle')).toThrow(/outside the registered task boundary/);
  });
  it('enforces the per-session cache cap on metadata before any source artifact read', () => {
    const env = fixture('plain');
    const message = env.add('needle');
    env.store.putRecord('user-message', message.id, {
      ...message,
      corruptOversizedMetadata: 'x'.repeat(L.sessionBytes),
    });
    const reads = vi.spyOn(env.artifacts, 'read');
    expect(() => env.search('needle')).toThrow(/metadata exceeds the bounded cache/);
    expect(reads).not.toHaveBeenCalled();
  });
  it('uses the additive task index for both metadata preflight and reads without query-time DDL', () => {
    const env = fixture('plain');
    env.add('needle');
    for (let n = 0; n < 2500; n++)
      env.store.putRecord('user-message', `noise-${n}`, { taskId: 'other-task', malformed: true });
    for (const sql of [
      "SELECT json FROM records WHERE kind = 'user-message' AND json_extract(json, '$.taskId') = ? ORDER BY id LIMIT ?",
      "SELECT COALESCE(SUM(byte_size),0) AS size FROM (SELECT length(CAST(json AS BLOB)) AS byte_size FROM records WHERE kind = 'user-message' AND json_extract(json, '$.taskId') = ? ORDER BY id LIMIT ?)",
    ]) {
      const plan = env.store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('task', 2001) as Array<{
        detail: string;
      }>;
      // Either the dedicated partial index or the new kind/task ledger index
      // must seek the task expression; the planner may choose either covering path.
      expect(
        plan.some(
          (row) =>
            (row.detail.includes('USING INDEX records_user_message_task') ||
              row.detail.includes('USING INDEX records_kind_task')) &&
            row.detail.includes('<expr>=?'),
        ),
      ).toBe(true);
      expect(plan.some((row) => row.detail.includes('SCAN records'))).toBe(false);
    }
    const execute = vi.spyOn(env.store.db, 'exec');
    expect(env.search('needle').total).toBe(1);
    expect(execute).not.toHaveBeenCalled();
    const before = persistence(env.store);
    const second = new Store(env.dir);
    try {
      expect(second.db.pragma('user_version', { simple: true })).toBe(7);
      expect(
        second.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='index' AND name='records_user_message_task'",
          )
          .get(),
      ).toEqual({ name: 'records_user_message_task' });
      expect(persistence(second)).toBe(before);
    } finally {
      second.close();
    }
  });
  it('actor: continues and replays frozen scans, opens exact sources and expires cursors after restart without durable writes', async () => {
    const env = fixture('Actor ROOT_ONLY goal');
    for (let n = 0; n < 36; n++) env.add('x'.repeat(40000) + ` needle ${n}`);
    const local = env.add('needle local reasoning', { reasoningWorkUnitId: 'unit' });
    const tool = env.add('needle tool activity', { kind: 'tool' });
    // Real second task registration, with its own public message and snapshot.
    // A known B hash is not authority to label that message as belonging to A.
    const taskB = { ...env.task(), id: 'task-b', title: 'Other registered user task' };
    env.store.putRecord('task', taskB.id, taskB);
    env.store.putRecord('user-root', taskB.id, {
      ...env.store.getRecord<object>('user-root', 'task'),
      taskId: taskB.id,
      goal: 'Other root',
    });
    env.store.putRecord('user-state', taskB.id, {
      ...env.store.getRecord<UserTaskState>('user-state', 'task'),
      taskId: taskB.id,
      nextMessageSequence: 2,
    });
    const foreign: UserMessageRecord = {
      id: 'foreign-message',
      taskId: taskB.id,
      sequence: 1,
      role: 'user',
      inputVersion: 1,
      contractVersion: 1,
      artifactHash: env.artifacts.put('Other task needle').hash,
      operationId: null,
      turnId: null,
      kind: 'supplement',
    };
    env.store.putRecord('user-message', foreign.id, foreign);
    env.store.releaseOwner(env.owner.id, env.owner.epoch);
    env.store.close();
    env.record.client = await KernelClient.open(env.dir);
    const client = env.record.client;
    // Owner lease metadata is allowed to change on actor start/heartbeat; no
    // query may change task, record, operation, ledger, receipt or event data.
    const persisted = () => {
      const reader = new Store(env.dir);
      try {
        const value = JSON.parse(persistence(reader)) as { metadata?: unknown };
        delete value.metadata;
        return canonicalJson(value);
      } finally {
        reader.close();
      }
    };
    const before = persisted();
    const input = { taskId: 'task', query: 'needle', limit: 50 };
    const first = await client.request<UserMessageSearchPage>('control.queryUserMessages', input);
    expect(first).toMatchObject({
      complete: false,
      total: null,
      maxSequence: 38,
      totalSources: 37,
    });
    expect(first.nextCursor).toMatch(/^[a-f0-9]{64}$/);
    const secondInput = { ...input, cursor: first.nextCursor };
    const second = await client.request<UserMessageSearchPage>(
      'control.queryUserMessages',
      secondInput,
    );
    expect(second.matchedSoFar).toBeGreaterThan(first.matchedSoFar);
    expect(second.scannedSources - first.scannedSources).toBeLessThanOrEqual(L.sourcesPerCall);
    expect(second.scannedBytes - first.scannedBytes).toBeLessThanOrEqual(L.readBytesPerCall);
    expect(await client.request('control.queryUserMessages', secondInput)).toEqual(second);
    const root = await client.request<UserMessageSearchPage>('control.queryUserMessages', {
      taskId: 'task',
      query: 'ROOT_ONLY',
    });
    const openedGoal = await client.request<UserMessageSearchSourceView>(
      'control.openUserMessageSearchSource',
      { source: root.items[0]!.source },
    );
    expect(openedGoal).toMatchObject({
      text: 'Actor ROOT_ONLY goal',
      source: { kind: 'ROOT_GOAL' },
      historical: false,
    });
    const opened = await client.request<UserMessageSearchSourceView>(
      'control.openUserMessageSearchSource',
      { source: first.items[0]!.source },
    );
    expect(opened.text).toContain('needle 0');
    expect(opened.size).toBeGreaterThan(8192);
    expect(opened.source.kind === 'MESSAGE' && opened.contentHash).toBe(
      opened.source.kind === 'MESSAGE' && opened.source.artifactHash,
    );
    for (const excluded of [source(local), source(tool), { ...source(foreign), taskId: 'task' }])
      await expect(
        client.request('control.openUserMessageSearchSource', { source: excluded }),
      ).rejects.toMatchObject({ code: 'MESSAGE_SEARCH_SOURCE_CHANGED' });
    // The same foreign reference is legitimate in its actual registered task.
    expect(
      await client.request('control.openUserMessageSearchSource', { source: source(foreign) }),
    ).toMatchObject({ text: 'Other task needle' });
    let page = second;
    const all = [...first.items, ...second.items];
    while (page.nextCursor) {
      page = await client.request<UserMessageSearchPage>('control.queryUserMessages', {
        ...input,
        cursor: page.nextCursor,
      });
      all.push(...page.items);
    }
    expect(page).toMatchObject({ complete: true, total: 36, matchedSoFar: 36 });
    expect(new Set(all.map((hit) => canonicalJson(hit.source))).size).toBe(36);
    expect(persisted()).toBe(before);
    await client.close();
    env.record.client = await KernelClient.open(env.dir);
    await expect(
      env.record.client.request('control.queryUserMessages', secondInput),
    ).rejects.toMatchObject({ code: 'MESSAGE_SEARCH_EXPIRED' });
    expect(persisted()).toBe(before);
  });
});
