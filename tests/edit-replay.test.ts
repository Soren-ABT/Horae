import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { UserToolRequest } from '../packages/contracts/src/user-task.js';
import { ProjectManifestSchema, type ProjectManifest } from '../packages/contracts/src/project.js';
import type { WorkspaceEdit } from '../packages/contracts/src/workspace.js';
import { priorSuccessfulEdits, type EditTarget } from '../packages/kernel/src/task-read-ledger.js';
import { branchFixture } from './helpers/backend-branches.js';
import {
  confirmedEdit,
  editIdentity,
  recordedEditResult,
  replayedEdit,
} from '../packages/kernel/src/edit-replay.js';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const digest = (v: unknown) => hash(canonicalJson(v));
const base = hash('old'),
  after = hash('old / new'),
  path = 'src/file.txt';
const append: WorkspaceEdit = { op: 'append', path, expectedHash: base, content: ' / new' };
const create: WorkspaceEdit = { op: 'create', path: 'other', expectedHash: null, content: 'other' };
const call = (edits: WorkspaceEdit[], expectedRevisionHash = hash('revision')) => ({
  name: 'workspace.edit' as const,
  arguments: { edits, expectedRevisionHash },
});
const scope = { taskId: 'task', runId: 'run', scopeId: 'scope', workUnitId: 'unit' };
function fixture(
  options: {
    receipt?: object;
    result?: object;
    change?: object;
    local?: boolean;
    edit?: WorkspaceEdit;
    id?: string;
    siblings?: WorkspaceEdit[];
  } = {},
) {
  const blobs = new Map<string, Buffer>();
  const artifacts = {
    read: vi.fn((h: string) => {
      const data = blobs.get(h);
      if (!data) throw new Error('missing');
      return data;
    }),
  };
  const put = (v: unknown) => {
    blobs.set(digest(v), Buffer.from(canonicalJson(v)));
    return digest(v);
  };
  const ref = { workspaceId: 'ws', revisionHash: hash('revision') };
  const source = { ...ref, snapshotId: 'snap', manifestHash: hash('manifest') };
  const outcome = options.local
    ? { kind: 'error', code: 'WORKSPACE_EDIT_ALREADY_APPLIED', message: 'already applied' }
    : {
        kind: 'edit',
        nextRevisionHash: hash('next'),
        writtenBytes: 9,
        changes: [{ path, beforeHash: base, afterHash: after, ...options.change }],
      };
  const state = options.local ? 'CONFLICT' : 'OK';
  const resultArtifactHash = put({
    ...source,
    status: state,
    payload: outcome,
    scannedBytes: 3,
    truncated: false,
    nextCursor: null,
    nextOffsetBytes: null,
    sourceRefs: [],
    ...options.result,
  });
  const editCall = call([...(options.siblings ?? []), options.edit ?? append]);
  const argsHash = digest(editCall);
  const receiptArtifactHash = put({
    version: 1,
    requestId: options.id ?? 'prev',
    attemptId: 'attempt',
    argsHash,
    ...(options.local
      ? { ...ref, executorVersion: 'workspace-local-v1' }
      : { ...source, executorVersion: 'workspace-v1' }),
    resultArtifactHash,
    ...options.receipt,
  });
  const prev: UserToolRequest = {
    id: options.id ?? 'prev',
    taskId: 'task',
    sourceTurnId: 'turn',
    sourceOperationId: 'op',
    sourceProposalHash: hash('proposal'),
    consumer: scope,
    inputVersion: 1,
    contractVersion: 2,
    authorizationVersion: 3,
    ruleFingerprint: 'rules',
    ...source,
    capabilityManifestHash: hash('capability'),
    call: editCall,
    argsHash,
    state: options.local ? 'FAILED' : 'SUCCEEDED',
    reason: options.local ? 'WORKSPACE_EDIT_ALREADY_APPLIED' : null,
    attemptId: 'attempt',
    attempt: 1,
    resultBytesReserved: 0,
    scannedBytesReserved: 0,
    resultArtifactHash,
    receiptArtifactHash,
    resultStatus: state,
    consumedByTurn: 'next-turn',
  };
  const next = { ...prev };
  const current = (edits: WorkspaceEdit[] = [append]): UserToolRequest => {
    const editCall = call(edits, hash('next'));
    return {
      ...next,
      id: 'current',
      sourceTurnId: 'next-turn',
      sourceOperationId: 'op2',
      call: editCall,
      argsHash: digest(editCall),
      revisionHash: hash('next'),
      snapshotId: 'next-snap',
      manifestHash: hash('next-manifest'),
      attemptId: null,
      attempt: 0,
      resultArtifactHash: null,
      receiptArtifactHash: null,
      resultStatus: null,
      consumedByTurn: null,
      state: 'QUEUED',
      reason: null,
    };
  };
  const head: ProjectManifest = {
    version: 1,
    kind: 'project-snapshot',
    policyVersion: 'project-readonly-v1',
    createdAt: '2026-01-01T00:00:00.000Z',
    consistency: 'per-file-capture',
    entries: [{ path, artifactHash: after, size: 9 }],
    totalBytes: 9,
    partial: false,
    excludedCount: 0,
    exclusions: [],
  };
  const history = vi.fn(() => [prev]);
  const replay = (edits?: WorkspaceEdit[]) =>
    replayedEdit(artifacts, current(edits), head, history);
  return { artifacts, history, head, prev, current, blobs, replay };
}
it('avoids loading history on a fresh base, even for an intentional identical append', () => {
  const { history, replay, artifacts } = fixture();
  expect(replay([{ ...append, expectedHash: after }])).toBeUndefined();
  expect(history).not.toHaveBeenCalled();
  expect(artifacts.read).not.toHaveBeenCalled();
  expect(replay()?.code).toBe('WORKSPACE_EDIT_ALREADY_APPLIED');
  expect(history).toHaveBeenCalledOnce();
  expect(artifacts.read).toHaveBeenCalledTimes(2);
});
it('bounds manifest lookups to the requested paths on both the fresh and stale paths', () => {
  const { head, replay, history } = fixture();
  const entries = [
    ...head.entries,
    ...Array.from({ length: 4999 }, (_, i) => ({
      path: 'tree/' + i + '.txt',
      artifactHash: base,
      size: 3,
    })),
  ].sort((a, b) => (a.path < b.path ? -1 : 1));
  let reads = 0;
  head.totalBytes = entries.reduce((n, item) => n + item.size, 0);
  head.entries = new Proxy(ProjectManifestSchema.parse({ ...head, entries }).entries, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) ++reads;
      return Reflect.get(target, key, receiver);
    },
  });
  expect(replay([{ ...append, expectedHash: after }])).toBeUndefined();
  expect(history).not.toHaveBeenCalled();
  expect(reads).toBeLessThanOrEqual(13);
  reads = 0;
  expect(replay([append, create])?.code).toBe('WORKSPACE_EDIT_PARTIALLY_APPLIED');
  expect(reads).toBeLessThanOrEqual(26);
});

it('identifies the submitted index and refuses the entire transaction without splitting it', () => {
  const { replay } = fixture();
  expect(replay([create, append])).toMatchObject({
    status: 'CONFLICT',
    code: 'WORKSPACE_EDIT_PARTIALLY_APPLIED',
    message: expect.stringContaining('indices [1]'),
  });
});
it('does not infer equivalence from path, content alone, missing target, or a historic head', () => {
  const { head, replay } = fixture();
  expect(replay([{ ...append, content: ' / New' }])).toBeUndefined();
  expect(replay([{ ...append, path: 'SRC/file.txt' }])).toBeUndefined();
  expect(replay([{ ...append, expectedHash: hash('older') }])).toBeUndefined();
  head.entries[0]!.artifactHash = hash('external');
  expect(replay()).toBeUndefined();
  head.entries = [];
  expect(replay()).toBeUndefined();
});
it('compares patch hunks as whole pairs, preserving multiplicity, exact text and base', () => {
  const [one, two] = [
    { oldText: 'a', newText: 'x' },
    { oldText: 'b', newText: 'y' },
  ] as const;
  const patch: WorkspaceEdit = { op: 'patch', path, expectedHash: base, hunks: [one, two] };
  const a = editIdentity(patch);
  expect(editIdentity({ ...patch, hunks: [two, one] })).toBe(a);
  for (const hunks of [
    [
      { ...one, newText: 'y' },
      { ...two, newText: 'x' },
    ],
    [one, two, two],
    [one, { ...two, oldText: 'b ' }],
  ])
    expect(editIdentity({ ...patch, hunks })).not.toBe(a);
  expect(editIdentity({ ...patch, expectedHash: after })).not.toBe(a);
});
it.each([
  ['task', { taskId: 'other' }],
  ['input', { inputVersion: 2 }],
  ['contract', { contractVersion: 3 }],
  ['grant', { authorizationVersion: 4 }],
  ['rules', { ruleFingerprint: 'changed' }],
  ['scope', { consumer: { ...scope, scopeId: 'different' } }],
  ['consumer task', { consumer: { ...scope, taskId: 'different' } }],
  ['runtime task', { originRuntime: { taskId: 'different' } }],
  ['work unit', { consumer: { ...scope, workUnitId: 'different' } }],
  ['workspace', { workspaceId: 'elsewhere' }],
  ['state', { state: 'FAILED' }],
  ['outcome', { resultStatus: 'CONFLICT' }],
  ['argument fingerprint', { argsHash: hash('bad') }],
  ['attempt', { attemptId: 'later' }],
  ['snapshot', { snapshotId: 'later' }],
  ['manifest', { manifestHash: hash('later') }],
  ['request id', { id: 'earlier' }],
  ['revision', { revisionHash: hash('older') }],
  ['detached receipt', { receiptArtifactHash: hash('absent') }],
  ['missing result', { resultArtifactHash: null }],
] as const)('ignores a prior edit with a different %s', (_, patch) => {
  const { prev, replay } = fixture();
  Object.assign(prev, patch);
  expect(replay()).toBeUndefined();
});
it.each([
  ['receipt executor', { receipt: { executorVersion: 'workspace-local-v1' } }],
  ['receipt result', { receipt: { resultArtifactHash: hash('other') } }],
  ['truncated result', { result: { truncated: true } }],
  ['continuing cursor', { result: { nextCursor: 1 } }],
  ['continuing offset', { result: { nextOffsetBytes: 1 } }],
  ['foreign workspace result', { result: { workspaceId: 'other' } }],
  ['foreign revision result', { result: { revisionHash: hash('other') } }],
  ['foreign snapshot result', { result: { snapshotId: 'other' } }],
  ['foreign manifest result', { result: { manifestHash: hash('other') } }],
  ['status mismatch', { result: { status: 'CONFLICT' } }],
  ['wrong target', { change: { path: 'other' } }],
  ['wrong precondition', { change: { beforeHash: hash('wrong') } }],
  ['append claiming deletion', { change: { afterHash: null } }],
  ['unchanged target', { change: { afterHash: base } }],
] as const)('rejects invalid evidence for a published edit (%s)', (_, options) => {
  const { artifacts, prev, replay } = fixture(options);
  expect(confirmedEdit(artifacts, prev, 'ws')).toBeUndefined();
  expect(replay()).toBeUndefined();
});
it('binds a created file to the exact submitted bytes, including any BOM', () => {
  const edit = { ...create, content: '\uFEFFtext\r\n' };
  for (const contents of [edit.content, 'text\r\n', '\uFEFFtext\n']) {
    const { artifacts, prev } = fixture({
      edit,
      change: { path: edit.path, beforeHash: null, afterHash: hash(contents) },
      result: { scannedBytes: 0 },
    });
    expect(!!confirmedEdit(artifacts, prev, 'ws')).toBe(contents === edit.content);
  }
});
it('skips the ledger for a request whose current arguments do not match its fingerprint', () => {
  const { current, artifacts, history, head } = fixture();
  expect(
    replayedEdit(artifacts, { ...current(), argsHash: hash('other') }, head, history),
  ).toBeUndefined();
  expect(history).not.toHaveBeenCalled();
});
it.each(['receiptArtifactHash', 'resultArtifactHash'] as const)(
  'a corrupt %s cannot prove publication',
  (field) => {
    const { artifacts, prev, blobs, replay } = fixture();
    blobs.set(prev[field]!, Buffer.from('{'));
    expect(confirmedEdit(artifacts, prev, 'ws')).toBeUndefined();
    expect(replay()).toBeUndefined();
  },
);
it('accepts a complete local refusal as conflict evidence only, never as a successful write', () => {
  const { artifacts, prev, replay } = fixture({ local: true });
  expect(recordedEditResult(artifacts, prev, true)?.status).toBe('CONFLICT');
  expect(recordedEditResult(artifacts, prev, false)).toBeUndefined();
  expect(confirmedEdit(artifacts, prev, 'ws')).toBeUndefined();
  expect(replay()).toBeUndefined();
  prev.attemptId = 'wrong';
  expect(recordedEditResult(artifacts, prev, true)).toBeUndefined();
});

it('obtains the same diagnostic in every receipt order, skipping detached and malformed proofs', () => {
  const { artifacts, blobs, head, prev, current } = fixture();
  const created = fixture({
    id: 'created',
    edit: create,
    change: { path: create.path, beforeHash: null, afterHash: hash('other') },
  });
  for (const [key, value] of created.blobs) blobs.set(key, value);
  // Vary the receipt order independently of the manifest's canonical order.
  head.entries.unshift({ path: create.path, artifactHash: hash('other'), size: 5 });
  head.totalBytes += 5;
  expect(ProjectManifestSchema.safeParse(head).success).toBe(true);
  const bad = { ...prev, id: 'bad', receiptArtifactHash: hash('missing') };
  const broken = { ...prev, id: 'broken', call: { name: 'workspace.edit' } } as UserToolRequest;
  const req = current([create, append]);
  const valid = [prev, created.prev];
  const expected = replayedEdit(artifacts, req, head, () => valid);
  expect(expected?.code).toBe('WORKSPACE_EDIT_ALREADY_APPLIED');
  expect(expected?.message).toContain('[0,1]');
  for (const order of [valid, valid.toReversed()]) {
    for (let i = 0; i <= order.length; i++) {
      const rows = order.toSpliced(i, 0, bad, broken);
      expect(replayedEdit(artifacts, req, head, () => rows)).toEqual(expected);
    }
  }
  expect(replayedEdit(artifacts, req, head, () => [broken, bad, prev])?.message).toContain('[1]');
});

it('requests only stale targets and closes the candidate iterator after the last proof', () => {
  const { artifacts, head, prev, current } = fixture();
  const closed = vi.fn();
  function* rows(targets: readonly EditTarget[]) {
    expect(targets).toEqual([[path, base]]);
    try {
      yield prev;
      throw Error('The replay witness was already complete');
    } finally {
      closed();
    }
  }
  expect(replayedEdit(artifacts, current([create, append]), head, rows)?.message).toContain('[1]');
  expect(closed).toHaveBeenCalledOnce();
});

it('uses the task index without crossing granted scopes, file bases or transaction boundaries', () => {
  const env = branchFixture();
  try {
    const { store } = env;
    const { prev, current, artifacts, head } = fixture();
    const req = current();
    const target = '模块/é-🚀.ts';
    const targets: EditTarget[] = [
      [path, base],
      [target, null],
    ];
    const matching = () =>
      Array.from(priorSuccessfulEdits(store, req, targets), (r) => r.id).sort();
    const put = (id: string, patch: Partial<UserToolRequest> = {}) =>
      store.putRecord('user-tool-request', id, { ...prev, id, ...patch });
    put(prev.id);
    put('unicode', { call: call([{ ...create, path: target }]) });
    put('swapped-a', { call: call([{ ...create, path }]) });
    put('swapped-b', { call: call([{ ...append, path: target }]) });
    put('different case', { call: call([{ ...append, path: path.toUpperCase() }]) });
    put('same request', { id: prev.id });
    put(req.id);
    put('worker');
    store.putRecord('cluster-tool-scope', 'worker', { scopeId: 'another-worker' });
    for (const [i, patch] of [
      { taskId: 'another' },
      { authorizationVersion: 42 },
      { inputVersion: 42 },
      { contractVersion: 42 },
      { workspaceId: 'foreign' },
      { ruleFingerprint: 'other' },
      { consumer: { ...scope, scopeId: 'another' } },
      { consumer: { ...scope, workUnitId: 'another' } },
      { call: { name: 'workspace.read', arguments: { path, offsetBytes: 0, maxBytes: 20 } } },
      { state: 'FAILED' },
      { resultStatus: 'CONFLICT' },
    ].entries())
      put('excluded-' + i, patch as Partial<UserToolRequest>);
    expect(matching()).toEqual(['prev', 'unicode']);
    const replay = () =>
      replayedEdit(artifacts, req, head, (t) => priorSuccessfulEdits(store, req, t));
    expect(replay()?.code).toBe('WORKSPACE_EDIT_ALREADY_APPLIED');
    expect(() =>
      store.transaction(() => {
        put(prev.id, { state: 'STALE' });
        expect(matching()).toEqual(['unicode']);
        expect(replay()).toBeUndefined();
        throw new Error('rollback');
      }),
    ).toThrow('rollback');
    expect(replay()?.code).toBe('WORKSPACE_EDIT_ALREADY_APPLIED');
    expect(matching()).toEqual(['prev', 'unicode']);
  } finally {
    env.close();
  }
});

it('never treats a different task attribution on the new edit as a replay', () => {
  const { artifacts, current, history, head } = fixture();
  const request = current();
  request.consumer = { ...scope, taskId: 'other' };
  expect(replayedEdit(artifacts, request, head, history)).toBeUndefined();
  expect(history).not.toHaveBeenCalled();
});

it('checks omitted sibling edits against exact old bytes, accepting only a true no-op', () => {
  const original = '\uFEFFbefore\r\nafter\r\n';
  const expectedHash = hash(original);
  const existing = { path: 'second.txt', expectedHash };
  const cases: Array<[WorkspaceEdit, boolean]> = [
    [{ op: 'create', path: existing.path, expectedHash: null, content: original }, false],
    [{ op: 'delete', ...existing }, false],
    [{ op: 'write', ...existing, content: 'before\nafter\n' }, true],
    [{ op: 'write', ...existing, content: 'before\nrenamed\n' }, false],
    [{ op: 'replace', ...existing, oldText: 'after', newText: 'after' }, true],
    [{ op: 'replace', ...existing, oldText: 'unknown', newText: 'unknown' }, false],
    [{ op: 'patch', ...existing, hunks: [{ oldText: 'before', newText: 'Before' }] }, false],
    [{ op: 'append', ...existing, content: '\uFEFF' }, true],
    [{ op: 'append', ...existing, content: 'more' }, false],
  ];
  for (const [sibling, unchanged] of cases) {
    const { artifacts, prev, replay, blobs } = fixture({ siblings: [sibling] });
    blobs.set(expectedHash, Buffer.from(original));
    expect(!!confirmedEdit(artifacts, prev, 'ws'), sibling.op).toBe(unchanged);
    expect(!!replay(), sibling.op).toBe(unchanged);
  }
});

it('declines an omitted replace when the old bytes are unavailable or contradictory', () => {
  const sibling: WorkspaceEdit = {
    op: 'replace',
    path: 'second.txt',
    expectedHash: base,
    oldText: 'old',
    newText: 'old',
  };
  const { artifacts, blobs, prev, replay } = fixture({ siblings: [sibling] });
  expect(confirmedEdit(artifacts, prev, 'ws')).toBeUndefined();
  expect(replay()).toBeUndefined();
  blobs.set(base, Buffer.from('old but different'));
  expect(replay()).toBeUndefined();
  blobs.set(base, Buffer.from('old'));
  expect(replay()?.code).toBe('WORKSPACE_EDIT_ALREADY_APPLIED');
});

it('finds a stale file at the end of a multi-file receipt without loading other singleton writes', () => {
  const env = branchFixture();
  try {
    const sibling: WorkspaceEdit = {
      op: 'write',
      path: 'unchanged.txt',
      expectedHash: base,
      content: 'old',
    };
    const { artifacts, current, head, prev } = fixture({ siblings: [sibling] });
    const req = current();
    env.store.putRecords(
      Array.from({ length: 999 }, (_, i) => {
        const id = 'other-' + i;
        const edit =
          i % 2 ? { ...append, path: 'other.ts' } : { ...append, expectedHash: hash(id) };
        return { kind: 'user-tool-request', id, value: { ...prev, id, call: call([edit]) } };
      }),
    );
    env.store.putRecord('user-tool-request', prev.id, prev);
    const rows = Array.from(priorSuccessfulEdits(env.store, req, [[path, base]]));
    expect(rows).toEqual([prev]);
    expect(replayedEdit(artifacts, req, head, () => rows)?.code).toBe(
      'WORKSPACE_EDIT_ALREADY_APPLIED',
    );
  } finally {
    env.close();
  }
});
