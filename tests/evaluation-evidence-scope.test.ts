import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import {
  captureEvaluationEvidence,
  withEvaluationEvidence,
  withEvaluationTaskEvidence,
} from '../packages/kernel/src/evaluation-evidence.js';
import { ArtifactStore, openStore } from '../packages/storage/src/index.js';
import { selectEvidenceRecords } from '../packages/kernel/src/evaluation-evidence-selection.js';
import { portableSnapshot } from '../packages/kernel/src/evaluation-portable-evidence.js';
import { evaluationTrace } from '../packages/kernel/src/evaluation-diagnostics.js';
import { importEvaluationReport } from '../packages/kernel/src/evaluation-import.js';
import { readEvaluationTrace } from '../packages/control/src/evaluation-trace.js';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'horae-evidence-scope-'));
  const store = openStore(dir),
    artifacts = new ArtifactStore(dir);
  after.push(() => {
    artifacts.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, artifacts };
}
const after: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const close of after.splice(0)) close();
});

it('leaves missing import sources and unopened targets untouched', async () => {
  const { store } = fixture();
  const root = store.dataDir;
  const target = join(root, 'destination');
  for (const exists of [false, true]) {
    const source = join(root, exists ? 'empty' : 'missing');
    if (exists) mkdirSync(source);
    await expect(importEvaluationReport(source, target, 'a'.repeat(64))).rejects.toMatchObject({
      code: 'EVAL_SOURCE_MISSING',
    });
    expect(existsSync(source)).toBe(exists);
    if (exists) expect(readdirSync(source)).toEqual([]);
    expect(existsSync(target)).toBe(false);
  }
});

it.each(['directory alias', 'shared database'] as const)(
  'rejects a %s before changing the source writer epoch',
  async (kind) => {
    const { store } = fixture();
    const destination = join(store.dataDir, 'destination');
    if (kind === 'directory alias') {
      symlinkSync(store.dataDir, destination, process.platform === 'win32' ? 'junction' : 'dir');
    } else {
      mkdirSync(destination);
      linkSync(store.databasePath, join(destination, 'horae.db'));
    }
    const owner = store.db.prepare("SELECT json FROM metadata WHERE key='writer-owner'");
    const before = owner.get();
    await expect(
      importEvaluationReport(store.dataDir, destination, 'a'.repeat(64)),
    ).rejects.toMatchObject({
      code: 'IMPORT_IDENTITY_INVALID',
    });
    expect(owner.get()).toEqual(before);
  },
);

it('checks all separate-source originals before publishing an evaluation snapshot', () => {
  const { store, artifacts } = fixture();
  const target = fixture().artifacts;
  store.putRecord('task', 'one', { id: 'one', artifactHash: 'f'.repeat(64) });
  const existing = readdirSync(target.directory);
  expect(() => captureEvaluationEvidence(store, artifacts, ['one'], [], target)).toThrow('missing');
  expect(readdirSync(target.directory)).toEqual(existing);
});

it('rejects invalid trace input and stops pagination at a broken cursor or changed original', async () => {
  const { store, artifacts } = fixture();
  expect(() => evaluationTrace(store, artifacts, { taskId: 'one', limit: 0 })).toThrow(
    expect.objectContaining({ code: 'EVAL_TRACE_RANGE' }),
  );
  expect(() => evaluationTrace(store, artifacts, { taskId: 'one', sourceHash: 'bad' })).toThrow(
    expect.objectContaining({ code: 'EVAL_TRACE_INPUT' }),
  );
  const page = { hash: 'a'.repeat(64), offset: 0, total: 2, nextOffset: 1, records: [{}] };
  const request = vi
    .fn()
    .mockResolvedValueOnce({ ...page, nextOffset: 0 })
    .mockRejectedValue(new Error('UNEXPECTED_EXTRA_REQUEST'));
  await expect(readEvaluationTrace({ request }, { taskId: 'one' })).rejects.toMatchObject({
    code: 'EVAL_TRACE_PAGE',
  });
  expect(request).toHaveBeenCalledTimes(1);
  const changed = vi
    .fn()
    .mockResolvedValueOnce(page)
    .mockResolvedValueOnce({ ...page, hash: 'b'.repeat(64), offset: 1, nextOffset: null });
  await expect(readEvaluationTrace({ request: changed }, { taskId: 'one' })).rejects.toMatchObject({
    code: 'EVAL_TRACE_CHANGED',
  });
});

it('limits a source trace to operations that saw the source and verifies record ownership', () => {
  const { store, artifacts } = fixture();
  store.putRecord('task', 'one', { id: 'one' });
  const source = artifacts.put('selected source').hash;
  const other = 'e'.repeat(64);
  for (const [operationId, artifactHash] of [
    ['first', source],
    ['second', other],
  ] as const) {
    store.putRecord('runtime-context-view', operationId, {
      taskId: 'one',
      operationId,
      sources: [
        {
          id: artifactHash,
          kind: 'file',
          artifactHash,
          contentHash: artifactHash,
          offsetBytes: 0,
          lengthBytes: 1,
          exposure: 'CONTENT',
        },
      ],
    });
    store.putRecord('model-execution', operationId, { taskId: 'one', operationId });
  }
  store.putRecord('user-message', 'wrong-owner', { taskId: 'two', operationId: 'first' });
  store.putRecord('context-reading', 'second-document', {
    taskId: 'one',
    artifactHash: other,
    coverageComplete: false,
    allPagesHaveText: false,
  });
  const full = evaluationTrace(store, artifacts, { taskId: 'one' });
  expect.soft(full.records.map((row) => row.id)).not.toContain('wrong-owner');
  expect(full.evidenceCoverage.missingHashes).toEqual([other]);
  const filtered = evaluationTrace(store, artifacts, { taskId: 'one', sourceHash: source });
  expect.soft(filtered.records.map((row) => row.id)).toEqual(['first', 'first']);
  expect.soft(filtered.evidenceCoverage.missingHashes).toEqual([]);
  expect(filtered.complete).toBe(true);
  expect(
    evaluationTrace(store, artifacts, { taskId: 'one', sourceHash: 'd'.repeat(64) }).total,
  ).toBe(0);
});

it('follows memory versions across authorized provenance without parsing unrelated tasks', () => {
  const { store, artifacts } = fixture();
  const published = artifacts.put('shared memory').hash,
    old = artifacts.put('older memory').hash;
  store.putRecord('task', 'reader', { id: 'reader' });
  store.putRecord('runtime-context-view', 'read-op', {
    taskId: 'reader',
    operationId: 'read-op',
    sources: [
      {
        id: 'published',
        kind: 'memory',
        artifactHash: published,
        contentHash: published,
        offsetBytes: 0,
        lengthBytes: 13,
        exposure: 'CONTENT',
      },
    ],
  });
  store.putRecord('project-memory', 'shared', {
    version: published,
    sourceMemoryVersion: old,
    sourceTaskId: 'origin',
  });
  store.putRecord('task-memory', 'original', {
    taskId: 'origin',
    version: old,
    sourceMemoryVersion: published,
  });
  store.putRecord('task-memory', 'wrong-copy', { taskId: 'other', version: old });
  store.putRecord('user-message', 'unrelated', {
    taskId: 'other',
    text: 'unrelated-heavy-history',
  });
  const original = JSON.parse;
  const parse = vi.spyOn(JSON, 'parse').mockImplementation((value, reviver) => {
    if (value.includes('unrelated-heavy-history')) throw new Error('UNRELATED_TRACE_SCAN');
    return original(value, reviver);
  });
  try {
    expect(
      evaluationTrace(store, artifacts, { taskId: 'reader' }).records.map((r) => r.id),
    ).toEqual(['shared', 'read-op', 'original']);
  } finally {
    parse.mockRestore();
  }
});

it('uses the effective native owner to select roots when portable records share a key', () => {
  const { store } = fixture();
  store.putRecord('work-plan', 'shared', { reference: 'unrelated-ledger' });
  store.putRecord('work-plan-current', 'unrelated-ledger', { id: 'unrelated-ledger' });
  const portable = [{ kind: 'work-plan', id: 'shared', value: { taskId: 'one' } }];
  expect(selectEvidenceRecords(store, ['one'], [], portable)).toEqual([]);
  store.putRecord('task', 'one', { id: 'one', source: 'shared' });
  expect(
    selectEvidenceRecords(store, ['one'], [], portable)
      .map(({ id }) => id)
      .sort(),
  ).toEqual(['one', 'shared', 'unrelated-ledger']);
});

it.each(['report', 'legacy'] as const)(
  're-exports and grades a portable policy task from its %s evidence',
  (format) => {
    const { store, artifacts } = fixture();
    const task = { id: 'policy-task', source: 'policy-message' };
    const snapshot = {
      kind: 'evaluation-evidence-v1',
      taskIds: ['trial-task', task.id],
      records: [
        { kind: 'task', id: task.id, value: task },
        { kind: 'user-message', id: 'policy-message', value: { taskId: task.id } },
      ],
      events: [{ taskId: task.id, seq: 8, type: 'PolicyEvidence', payload: {}, createdAt: 1 }],
    };
    const hash = artifacts.put(canonicalJson(snapshot)).hash;
    store.putRecord('evaluation-trial', 'bound-trial', { id: 'bound-trial', taskId: 'trial-task' });
    store.putRecord('evaluation-trial-evidence', 'aaa-other', { hash: 'f'.repeat(64) });
    store.putRecord('evaluation-trial-evidence', 'bound-trial', { hash });
    if (format === 'report')
      store.putRecord('evaluation-report-evidence', 'report', {
        hash,
        trialId: 'bound-trial',
        taskIds: snapshot.taskIds,
      });
    const reads = vi.spyOn(artifacts, 'read');
    expect(
      withEvaluationTaskEvidence(store, artifacts, task.id, (s) => s.getRecord('task', task.id)),
    ).toEqual(task);
    expect(reads.mock.calls.filter(([id]) => id === hash)).toHaveLength(1);
    if (format === 'report') expect(reads).not.toHaveBeenCalledWith('f'.repeat(64));
    const exported = captureEvaluationEvidence(store, artifacts, [task.id]);
    const observed = JSON.parse(artifacts.read(exported.hash).toString('utf8'));
    expect(observed.records).toEqual(snapshot.records);
    expect(observed.events).toEqual(snapshot.events);
  },
);

it('collects nested task-owned evidence and transitive originals without loading unrelated records', () => {
  const { store, artifacts } = fixture();
  store.putRecord('task', 'one', { id: 'one', references: ['shared', 'wrong-context'] });
  store.putRecord('user-message', 'shared', { taskId: 'one', related: 'cycle' });
  store.putRecord('work-plan', 'shared', { taskId: 'two' });
  store.putRecord('work-plan-current', 'cycle', { ref: 'shared' });
  store.putRecord('context-job', 'own-context', { consumer: { taskId: 'one' } });
  store.putRecord('context-job', 'wrong-context', { consumer: { taskId: 'two' } });
  store.putRecord('credential', 'shared', { id: 'shared' });
  store.putRecord('other-library', 'unrelated', { description: 'unrelated-library-marker' });
  const parse = vi.spyOn(JSON, 'parse');
  const evidence = captureEvaluationEvidence(store, artifacts, ['one']);
  expect
    .soft(parse.mock.calls.some(([source]) => source.includes('unrelated-library-marker')))
    .toBe(false);
  const document = JSON.parse(artifacts.read(evidence.hash).toString());
  const keys = document.records.map((row: { kind: string; id: string }) => [row.kind, row.id]);
  expect(keys).toEqual([
    ['context-job', 'own-context'],
    ['task', 'one'],
    ['user-message', 'shared'],
    ['work-plan-current', 'cycle'],
  ]);
});

it('validates portable row and event identities before invoking a grader', () => {
  const { store, artifacts } = fixture();
  const record = { kind: 'task', id: 'one', value: { id: 'one' } };
  const event = { taskId: 'one', seq: 1, type: 'Observed', payload: { n: 1 }, createdAt: 0 };
  const good = {
    kind: 'evaluation-evidence-v1',
    taskIds: ['one'],
    records: [record],
    events: [event],
  };
  const invalid = [
    'null',
    '{',
    JSON.stringify({ ...good, records: null }),
    JSON.stringify({ ...good, events: {} }),
    JSON.stringify({ ...good, records: [{ kind: 'task', id: 'one' }] }),
    JSON.stringify({ ...good, events: [{ ...event, seq: 1.5 }] }),
    JSON.stringify({ ...good, records: [record, { ...record, value: { id: 'other' } }] }),
    JSON.stringify({ ...good, events: [event, { ...event, payload: { n: 2 } }] }),
  ];
  for (const input of invalid) {
    const { hash } = artifacts.put(input);
    store.putRecord('evaluation-trial-evidence', 'trial', { hash });
    const grade = vi.fn();
    expect(() => withEvaluationEvidence(store, artifacts, 'trial', 'one', grade)).toThrow(
      expect.objectContaining({ code: 'EVAL_EVIDENCE_BINDING' }),
    );
    expect(grade).not.toHaveBeenCalled();
  }
  const historicallyRepeated = {
    ...good,
    taskIds: ['one', 'another'],
    records: [record, record],
    events: [event, event, { ...event, taskId: 'another' }],
  };
  const { hash } = artifacts.put(canonicalJson(historicallyRepeated));
  expect(portableSnapshot(artifacts, hash)).toEqual(historicallyRepeated);
});

it('restores only the current trial’s independent review when grading portable evidence', () => {
  const { store, artifacts } = fixture();
  const snapshot = {
    kind: 'evaluation-evidence-v1',
    taskIds: ['one'],
    records: [{ kind: 'task', id: 'one', value: { id: 'one' } }],
    events: [],
  };
  store.putRecord('evaluation-trial-evidence', 'trial', {
    hash: artifacts.put(canonicalJson(snapshot)).hash,
  });
  for (const [trialId, taskId, receiptHash] of [
    ['trial', 'one', 'first'],
    ['other', 'two', 'second'],
  ] as const) {
    store.putRecord('evaluation-trial-settled', trialId, { receiptHash });
    store.putRecord('evaluation-trial-receipt', receiptHash, { trial: { id: trialId, taskId } });
    store.putRecord('evaluation-blind-review', receiptHash + ':rubric:calibration', {
      receiptHash,
      rubricHash: 'rubric',
      calibrationHash: 'calibration',
    });
  }
  const reviews = withEvaluationEvidence(store, artifacts, 'trial', 'one', (isolated) =>
    isolated.listRecords<{ receiptHash: string }>('evaluation-blind-review'),
  );
  expect(reviews.map((review) => review.receiptHash)).toEqual(['first']);
});
