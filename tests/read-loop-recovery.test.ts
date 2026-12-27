import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { canonicalJson, type Task } from '../packages/contracts/src/index.js';
import type { UserToolRequest, UserTurnRecord } from '../packages/contracts/src/user-task.js';
import { markReadRecovery, readLoopHistory } from '../packages/kernel/src/read-loop-recovery.js';
import { rootRequestId } from '../packages/kernel/src/native-request-id.js';
import { readLoopRecords } from '../packages/kernel/src/task-read-ledger.js';
import { installTaskReadIndexes } from '../packages/storage/src/task-read-indexes.js';

// Synthetic, content-free reproductions of the relevant Live26 tool sequences.
// E changes the head, L lists it and ! ends the run. Test each recorded prefix
// independently. The suffix after an intervention is not a simulated outcome.
const samples: [string, number, string, number[], number[], number[]][] = [
  // label, first ordinal, actions, pure rereads, expected refusals, negative controls
  ['b1 graph', 6, 'G S GS GS GS', [8, 9, 10], [9, 10], []],
  ['b1 queue', 7, 'CP CP CP CP', [8, 9, 10], [8, 9, 10], []],
  ['b1 stream', 5, 'FD D E DF DF FD', [9, 10], [9, 10], [7]],
  ['r1 stream', 6, 'FD FD FD FD FD', [7, 8, 9, 10], [7, 8, 9, 10], []],
  ['r2 graph', 6, 'SG SG GST GST', [7, 9], [7, 9], [8]],
  ['r2 stream', 8, 'D D DF', [9], [9], [10]],
  ['r3 graph', 5, 'GS GS GST GS GST GST', [6, 8, 9, 10], [6, 9, 10], [7]],
  ['r3 queue', 6, 'PC T P C PC', [8, 9, 10], [9, 10], []],
  ['r3 stream', 4, 'FD F E F D FDT FDT', [10], [10], [6]],
  ['r4 graph', 7, 'S S SG SG', [8, 10], [8, 10], [9]],
  ['r4 stream', 4, 'FD F !', [], [], [6]],
  ['r6 graph', 6, 'GS GS GS GS GSL', [7, 8, 9], [7, 8, 9], [10]],
  ['r6 stream', 6, 'FD F E', [], [], [8]],
];

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const versions = { taskId: 'task', inputVersion: 1, contractVersion: 1 };
const context = { ...versions, authorizationVersion: 1, workspaceId: 'ws', snapshotId: 'ws' };
const turn = (ordinal: number) =>
  ({
    ...versions,
    id: 't' + ordinal,
    operationId: 'op' + ordinal,
    runId: 'run',
    ordinal,
    proposalKind: 'tool',
    status: 'SETTLED',
    capabilityManifestHash: hash('cap' + ordinal),
  }) as UserTurnRecord;

function history(sequence: string, start = 2) {
  const steps = ['E', ...sequence.split(' ')];
  const turns = steps.map((_, i) => turn(start + i - 1));
  const tools: UserToolRequest[] = [];
  const rows: Record<string, unknown>[] = [];
  let revision = 0;
  const head = () => ({
    revisionHash: hash('head' + revision),
    manifestHash: hash('manifest' + revision),
  });
  let batch: UserToolRequest[] = [];
  for (const [i, step] of steps.entries()) {
    const source = turns[i]!;
    batch = [];
    for (const [index, token] of [...step].entries()) {
      if (token === '!') continue;
      const id = rootRequestId(source.operationId, index);
      const name =
        token === 'E' ? 'workspace.edit' : token === 'L' ? 'workspace.list' : 'workspace.read';
      const path = token + '.txt';
      const call = { name, arguments: { path, offsetBytes: 0, maxBytes: 4096 } };
      const content = canonicalJson({
        workspaceId: 'ws',
        snapshotId: 'ws',
        ...head(),
        status: 'OK',
        payload: { kind: 'read', path, text: token, bytesRead: 1, offsetBytes: 0 },
        truncated: false,
        nextOffsetBytes: null,
        nextCursor: null,
      });
      const evidence = {
        ...context,
        ...head(),
        resultArtifactHash: hash(content),
        receiptArtifactHash: hash('receipt' + id),
      };
      const proposed = i === steps.length - 1;
      const request = {
        ...evidence,
        id,
        sourceTurnId: source.id,
        consumedByTurn: turns[i + 1]?.id ?? null,
        sourceOperationId: source.operationId,
        batchIndex: index,
        call,
        argsHash: hash(canonicalJson(call)),
        attemptId: 'attempt' + id,
        attempt: 1,
        capabilityManifestHash: source.capabilityManifestHash,
        state: 'SUCCEEDED',
        resultStatus: 'OK',
        ...(proposed && {
          attemptId: null,
          attempt: 0,
          state: 'QUEUED',
          resultStatus: null,
          resultArtifactHash: null,
          receiptArtifactHash: null,
        }),
      } as UserToolRequest;
      if (proposed) batch.push(request);
      else {
        tools.push(request);
        if (name === 'workspace.read')
          rows.push({
            ...evidence,
            requestId: id,
            name,
            content,
            status: 'OK',
            resultRevisionHash: evidence.revisionHash,
            currentVersion: true,
            authority: 'untrusted-source-evidence',
          });
      }
    }
    if (step === 'E' && i < steps.length - 1) revision++;
  }
  const latest = turns.at(-1)!;
  const packet = {
    ...versions,
    turnId: latest.id,
    turnOrdinal: latest.ordinal,
    mode: 'coding',
    rootAuthority: {},
    workspaceAccess: {
      ...context,
      ...head(),
      state: 'ACTIVE',
      id: 'ws',
      allowedTools: ['workspace.read', 'workspace.edit'],
    },
    projectToolObservations: rows,
    recalledToolRequestIds: [] as string[],
  };
  const classify = () => readLoopHistory(latest, turns, tools, batch, packet);
  return { turns, tools, rows, batch, packet, classify };
}

it('keeps all 11 first opportunities and protects 9 useful actions across 28 labeled repeats', () => {
  let positives = 0,
    hits = 0,
    negatives = 0,
    runs = 0,
    firstCalls = 0;
  for (const [name, start, sequence, targets, expected, controls] of samples) {
    const actions = sequence.split(' ');
    const seen: number[] = [];
    for (const [i] of actions.entries()) {
      const h = history(actions.slice(0, i + 1).join(' '), start);
      const decision = h.classify();
      if (controls.includes(start + i)) {
        expect(decision, name).toBeUndefined();
        negatives++;
      }
      if (decision) {
        expect(targets, name).toContain(start + i);
        expect(decision).toBe('READ_ALREADY_VISIBLE');
        if (!seen.length) firstCalls += h.batch.length;
        seen.push(start + i);
      }
    }
    expect(seen, name).toEqual(expected);
    positives += targets.length;
    hits += seen.length;
    if (seen.length) runs++;
  }
  expect({ positives, hits, negatives, runs, firstCalls }).toEqual({
    positives: 28,
    hits: 25,
    negatives: 9,
    runs: 11,
    firstCalls: 20,
  });
});

it.each(['A AA', 'AB A', 'A B AB', 'AB BA C', 'AB E AB', 'AB A E', 'AB AB ABL'])(
  'keeps the first focused check, multiplicity, edits and changes of scope: %s',
  (sequence) => {
    expect(history(sequence).classify()).toBeUndefined();
  },
);

it('agrees with a file-level oracle across permutations, splits, unions and multiplicity', () => {
  // Count turns containing each file, independently of request IDs, evidence
  // order, hashes, byte ceilings and the direction of the implementation scan.
  const actions = ['A', 'B', 'C', 'AA', 'AB', 'BA', 'AC'];
  const sorted = (s: string) => [...s].sort().join('');
  let prefixes = 0;
  for (const first of actions)
    for (const second of actions)
      for (const last of actions)
        for (const proposed of actions) {
          const rounds = [first, second, last];
          const count = (file: string) => rounds.filter((s) => s.includes(file)).length;
          const familiar = [...last].every((file) => count(file) >= 2);
          const repeat =
            sorted(last) === sorted(proposed) ||
            (familiar && [...proposed].every((file) => count(file) > 0));
          const covered = familiar && [...proposed].every((file) => count(file) >= 2);
          const label = [...rounds, proposed].join(' ');
          const h = history(label);
          expect(h.classify(), label).toBe(repeat ? 'READ_ALREADY_VISIBLE' : undefined);
          for (const r of h.batch) resize(r, 8192);
          expect(h.classify(), label + ' larger limit').toBe(
            covered ? 'READ_ALREADY_VISIBLE' : undefined,
          );
          prefixes++;
        }
  expect(prefixes).toBe(2401);
});

it('defers proof reads until a full match and limits them to the contributing suffix', () => {
  for (const scenario of ['A B', 'AB A', 'A B AB', 'B A A']) {
    const h = history(scenario);
    const latest = h.turns.at(-1)!;
    let inspected = 0;
    for (const row of h.rows) {
      const content = row.content;
      Object.defineProperty(row, 'content', {
        get() {
          inspected++;
          expect(row).toBe(h.rows.at(-1));
          return content;
        },
      });
    }
    const proofs: string[] = [];
    const classify = (valid: boolean) =>
      readLoopHistory(latest, h.turns, h.tools, h.batch, h.packet, {
        proposal() {
          proofs.push('proposal');
          return valid;
        },
        verify(t) {
          proofs.push(t.id);
          return true;
        },
        edit(t) {
          proofs.push(t.id);
          return true;
        },
        *earlier() {},
        refusal() {
          throw Error('no prior refusal');
        },
      });
    if (scenario === 'B A A') {
      expect(classify(false)).toBeUndefined();
      expect(proofs).toEqual(['proposal']);
      expect(classify(true)).toBe('READ_ALREADY_VISIBLE');
      expect(proofs).toEqual(['proposal', 'proposal', 't3', 't1']);
      expect(inspected).toBeGreaterThan(0);
    } else {
      expect(classify(true), scenario).toBeUndefined();
      expect(inspected).toBe(0);
      expect(proofs).toEqual([]);
    }
  }
});

it('requires intact authority, contiguous settled roots and current complete evidence', () => {
  const mutations: ((h: ReturnType<typeof history>) => void)[] = [
    (h) => {
      h.tools[0]!.state = 'FAILED';
    },
    (h) => {
      h.tools[1]!.ruleFingerprint = hash('old');
    },
    (h) => {
      h.tools[1]!.authorizationVersion++;
    },
    (h) => {
      h.tools[1]!.inputVersion++;
    },
    (h) => {
      h.tools[1]!.contractVersion++;
    },
    (h) => {
      h.tools[1]!.revisionHash = hash('old');
    },
    (h) => {
      h.tools[1]!.sourceOperationId = 'different';
    },
    (h) => {
      h.tools[1]!.state = 'RECOVERY_REQUIRED';
    },
    (h) => {
      h.tools[1]!.argsHash = hash('not the call');
    },
    (h) => {
      h.tools[1]!.attemptId = null;
    },
    (h) => {
      h.tools[1]!.attempt = 0;
    },
    (h) => {
      h.batch[1]!.attempt = 1;
    },
    (h) => {
      h.batch[0]!.resultArtifactHash = hash('future result');
    },
    (h) => {
      h.tools[1]!.consumer = { taskId: 'task', runId: 'run', scopeId: 'branch', workUnitId: null };
    },
    (h) => {
      h.batch[0]!.consumer = { taskId: 'task', runId: 'other', scopeId: null, workUnitId: null };
    },
    (h) => {
      h.tools[1]!.receiptArtifactHash = null;
    },
    (h) => {
      h.turns[1]!.ordinal--;
    },
    (h) => {
      h.turns[1]!.runId = 'other';
    },
    (h) => {
      h.turns[1]!.status = 'DISPATCHED';
    },
    (h) => {
      h.turns[1]!.duringDialogue = 'other';
    },
    (h) => {
      h.packet.workspaceAccess.id = 'other';
    },
    (h) => {
      h.packet.turnId = 'other';
    },
    (h) => {
      h.rows[0]!.receiptArtifactHash = hash('wrong');
    },
    (h) => {
      h.rows[0]!.currentVersion = false;
    },
    (h) => {
      h.rows[0]!.recalled = true;
    },
    (h) => {
      h.rows[0]!.content = String(h.rows[0]!.content) + ' ';
    },
    (h) => {
      h.packet.recalledToolRequestIds.push(h.tools[1]!.id);
    },
    (h) => {
      h.rows.push(h.rows[0]!);
    },
    (h) => {
      h.rows.shift();
    },
  ];
  for (const mutate of mutations) {
    const h = history('AB BA');
    expect(h.classify()).toBe('READ_ALREADY_VISIBLE');
    mutate(h);
    expect(h.classify(), String(mutate)).toBeUndefined();
  }
});

it('keeps a useful focused read when a missing or inconsistent sibling could mimic a match', () => {
  const h = history('AB A');
  h.tools[2]!.sourceOperationId = 'different';
  expect(h.classify()).toBeUndefined();
});

it('recovers the prior decision from the ledger, but never vetoes missing evidence', () => {
  const h = history('AB BA A');
  for (const r of h.tools.slice(3)) {
    Object.assign(r, {
      state: 'FAILED',
      reason: 'READ_ALREADY_VISIBLE',
      attempt: 0,
      attemptId: null,
      resultArtifactHash: null,
      receiptArtifactHash: null,
      resultStatus: null,
    });
  }
  h.rows.splice(2);
  expect(h.classify()).toBe('READ_LOOP_STALLED');
  h.rows.shift();
  expect(h.classify()).toBeUndefined();
});

it('resolves a complete single-hop wire reference only while its verified anchor is visible', () => {
  const h = history('AB A B');
  delete h.rows[0]!.content;
  h.rows[0]!.contentReference = 'projectToolObservations[2].content';
  expect(h.classify()).toBe('READ_ALREADY_VISIBLE');
  h.rows[0]!.contentReference = 'projectToolObservations[1].content';
  expect(h.classify()).toBeUndefined();
  h.rows[0]!.contentReference = 'projectToolObservations[2].content';
  delete h.rows[2]!.content;
  h.rows[2]!.contentReference = 'projectToolObservations[0].content';
  expect(h.classify()).toBeUndefined();
});

it('accepts only canonical forward references produced by the read projection', () => {
  const h = history('AB A B');
  const copy = h.rows[0]!;
  const anchor = h.rows[2]!;
  const content = copy.content;
  delete copy.content;
  anchor.required = true;
  copy.contentReference = 'projectToolObservations[2].content';
  expect(h.classify()).toBe('READ_ALREADY_VISIBLE');
  for (const index of ['02', ' 2', '2.0', '+2', '2e0', '-1', '9007199254740992']) {
    copy.contentReference = 'projectToolObservations[' + index + '].content';
    expect(h.classify(), index).toBeUndefined();
  }
  copy.contentReference = 'projectToolObservations[2].content';
  for (const [key, value] of Object.entries({
    recalled: 'false',
    required: null,
    currentVersion: false,
    resultRevisionHash: 'other',
    status: 'FAILED',
    authorizationVersion: 2,
    authority: 'trusted',
    content,
  })) {
    const initial = { ...copy };
    copy[key] = value;
    expect(h.classify(), key).toBeUndefined();
    delete copy[key];
    Object.assign(copy, initial);
  }
  Object.assign(h.packet, { recalledToolRequestIds: 'not-an-array' });
  expect(h.classify()).toBeUndefined();
  h.packet.recalledToolRequestIds = [];
  delete copy.contentReference;
  copy.content = content;
  delete anchor.required;
  delete anchor.content;
  anchor.contentReference = 'projectToolObservations[0].content';
  expect(h.classify()).toBeUndefined();
});

function resize(r: UserToolRequest, maxBytes: number, offsetBytes = 0) {
  if (r.call.name !== 'workspace.read') throw Error('read fixture required');
  r.call.arguments.maxBytes = maxBytes;
  r.call.arguments.offsetBytes = offsetBytes;
  r.argsHash = hash(canonicalJson(r.call));
}

it('counts independent covered rounds, not byte ceilings or copies within a batch', () => {
  for (const sequence of ['A A', 'AA A', 'AB A', 'A B AB', 'AB AB ABC AB', 'A A B A', 'A A AB']) {
    const h = history(sequence);
    for (const r of h.batch) resize(r, 8192);
    expect(h.classify(), sequence).toBeUndefined();
  }
  for (const sequence of ['A A A', 'AB BA AB', 'A B A B A']) {
    const h = history(sequence);
    for (const r of h.batch) resize(r, 8192);
    for (const r of h.tools.slice(1)) resize(r, 256 + Number(r.sourceTurnId.slice(1)));
    expect(h.classify(), sequence).toBe('READ_ALREADY_VISIBLE');
    resize(h.batch[0]!, 8192, 1);
    expect(h.classify(), sequence).toBeUndefined();
  }
});

it('compares limits with the full UTF-8 length, never the JavaScript character count', () => {
  const h = history('A A A');
  for (const [i, row] of h.rows.entries()) {
    const content = JSON.parse(String(row.content));
    content.payload.text = '一😀';
    content.payload.bytesRead = 7;
    row.content = canonicalJson(content);
    const digest = hash(String(row.content));
    row.resultArtifactHash = h.tools[i + 1]!.resultArtifactHash = digest;
    resize(h.tools[i + 1]!, 8 + i);
  }
  resize(h.batch[0]!, 6);
  expect(h.classify()).toBeUndefined();
  resize(h.batch[0]!, 7);
  expect(h.classify()).toBe('READ_ALREADY_VISIBLE');
  resize(h.tools[1]!, 5);
  expect(h.classify()).toBeUndefined();
});

function inMemoryLedger(h: ReturnType<typeof history>) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE records(kind TEXT, id TEXT, json TEXT, PRIMARY KEY(kind,id));
           CREATE TABLE events(task_id TEXT,type TEXT,seq INTEGER);`);
  installTaskReadIndexes(db);
  const put = db.prepare('INSERT INTO records(kind,id,json) VALUES (?,?,?)');
  for (const t of h.turns) put.run('user-turn', t.id, JSON.stringify(t));
  for (const r of [...h.tools].reverse()) put.run('user-tool-request', r.id, JSON.stringify(r));
  return { db, put };
}

it('rebuilds only the latest same-run notice and recomputes visible indices after a session rebase', () => {
  const h = history('AB BA A');
  const task = {
    id: 'task',
    mode: 'coding',
    inputVersion: 1,
    contractVersion: 1,
    authorizationVersion: 1,
  } as Task;
  for (const [i, r] of h.tools.slice(-2).entries())
    Object.assign(r, {
      id: rootRequestId(r.sourceOperationId, i),
      state: 'FAILED',
      reason: 'READ_ALREADY_VISIBLE',
      attempt: 0,
      attemptId: null,
      receiptArtifactHash: null,
      resultArtifactHash: null,
      resultStatus: null,
    });
  const { db } = inMemoryLedger(h);
  const project = (rows: unknown[], patch = {}, run = 'run') => {
    const packet: Record<string, unknown> = {
      ...h.packet,
      projectToolObservations: rows,
      ...patch,
    };
    markReadRecovery({ db }, task, run, packet);
    return packet.readRecovery;
  };
  try {
    const [a, b] = h.rows;
    const untouched = JSON.stringify(h.rows);
    const signal = project([{}, b, {}, a]);
    expect(signal).toMatchObject({
      reason: 'READ_ALREADY_VISIBLE',
      executed: false,
      reuse: [1, 3],
    });
    expect(JSON.stringify(signal)).not.toMatch(/\.txt|requestId|receiptArtifactHash/);
    expect(project([a, { ...b, currentVersion: false }])).toMatchObject({ reuse: [0] });
    expect(project([a, a, b])).toMatchObject({ reuse: [2] });
    expect(project([a, b], { recalledToolRequestIds: [a!.requestId] })).toMatchObject({
      reuse: [1],
    });
    expect(project([])).toMatchObject({ reuse: [] });
    expect(project([a, b], {}, 'different')).toBeUndefined();
    for (const override of [
      { turnOrdinal: h.packet.turnOrdinal + 1 },
      { inputVersion: 2 },
      { readOnly: true },
      { scopeId: 'branch' },
      { workspaceAccess: { ...h.packet.workspaceAccess, revisionHash: hash('another') } },
      { workspaceAccess: { ...h.packet.workspaceAccess, allowedTools: ['workspace.read'] } },
    ])
      expect(project([a, b], override)).toBeUndefined();
    expect(JSON.stringify(h.rows)).toBe(untouched);
    // A successful or differently rejected sibling invalidates this notice.
    const sibling = h.tools.at(-1)!;
    db.prepare("UPDATE records SET json=? WHERE kind='user-tool-request' AND id=?").run(
      JSON.stringify({ ...sibling, reason: 'NOT_AUTHORIZED' }),
      sibling.id,
    );
    expect(project([a, b])).toBeUndefined();
  } finally {
    db.close();
  }
});

it('seeks the last 24 turns and restores older run and revision limits only for matching proposals', () => {
  const h = history(['A', 'A', 'E', 'B', 'B', 'E', ...Array(24).fill('L'), 'AB', 'BA'].join(' '));
  const latest = h.turns.at(-1)!;
  const denies = h.tools.filter((r) => ['t3', 't6'].includes(r.sourceTurnId));
  expect(denies).toHaveLength(2);
  for (const r of denies)
    Object.assign(r, {
      state: 'FAILED',
      reason: 'READ_ALREADY_VISIBLE',
      attempt: 0,
      attemptId: null,
      receiptArtifactHash: null,
      resultArtifactHash: null,
      resultStatus: null,
    });
  expect(h.classify()).toBe('READ_LOOP_STALLED');
  const { db, put } = inMemoryLedger(h);
  try {
    // Other runs, the present turn and scoped requests are not part of
    // this ordered root suffix, even if the ordinals or source turn match.
    const unrelated = { ...turn(latest.ordinal - 1), id: 'foreign', runId: 'other' };
    put.run('user-turn', 'foreign', JSON.stringify(unrelated));
    const r = h.tools.at(-1)!;
    put.run(
      'user-tool-request',
      'foreign-read',
      JSON.stringify({ ...r, id: 'foreign-read', sourceTurnId: 'foreign' }),
    );
    put.run('user-tool-request', 'scoped', JSON.stringify({ ...r, id: 'scoped' }));
    put.run('cluster-tool-scope', 'scoped', '{}');
    put.run('user-tool-request', 'new', JSON.stringify({ ...h.batch[0], id: 'new' }));
    const { turns, tools, earlier, refusal } = readLoopRecords({ db }, latest);
    expect(turns).toHaveLength(24);
    expect(turns[0]?.ordinal).toBe(latest.ordinal - 24);
    expect(tools.slice(-2)).toEqual(h.tools.slice(-2));
    expect(tools).toHaveLength(25);
    expect([...earlier(() => false)].map((x) => x.request)).toEqual([...denies].reverse());
    let lookups = 0;
    const check = () =>
      readLoopHistory(latest, turns, tools, h.batch, h.packet, {
        refusal,
        earlier(needEdit) {
          lookups++;
          return earlier(needEdit);
        },
        verify: () => true,
        edit: () => true,
      });
    expect(check()).toBe('READ_LOOP_STALLED');
    expect(lookups).toBe(1);
    h.rows.length = 0;
    expect(check()).toBeUndefined();
    expect(lookups).toBe(1);
  } finally {
    db.close();
  }
});

it('rebuilds a same-revision recovery after the original turn left the read window', () => {
  const h = history(['A', 'A', ...Array(26).fill('L'), 'A', 'A'].join(' '));
  const latest = h.turns.at(-1)!;
  Object.assign(h.tools[2]!, {
    state: 'FAILED',
    reason: 'READ_ALREADY_VISIBLE',
    attempt: 0,
    attemptId: null,
    receiptArtifactHash: null,
    resultArtifactHash: null,
    resultStatus: null,
  });
  const { db } = inMemoryLedger(h);
  try {
    const { turns, tools, earlier, refusal } = readLoopRecords({ db }, latest);
    expect(
      readLoopHistory(latest, turns, tools, h.batch, h.packet, {
        refusal,
        earlier,
        verify: () => true,
        edit: () => true,
      }),
    ).toBe('READ_LOOP_STALLED');
    expect(
      readLoopHistory(latest, turns, tools, h.batch, h.packet, {
        refusal,
        earlier,
        verify: () => false,
        edit: () => true,
      }),
    ).toBeUndefined();
  } finally {
    db.close();
  }
});

it.each([1, 26])('requires the whole original refusal before stopping after %i turns', (gap) => {
  const h = history(['AB', 'BA', ...Array(gap).fill('L'), 'A', 'A'].join(' '));
  const latest = h.turns.at(-1)!;
  const denied = h.tools.filter((r) => r.sourceTurnId === 't3');
  expect(denied).toHaveLength(2);
  for (const r of denied)
    Object.assign(r, {
      state: 'FAILED',
      reason: 'READ_ALREADY_VISIBLE',
      attempt: 0,
      attemptId: null,
      receiptArtifactHash: null,
      resultArtifactHash: null,
      resultStatus: null,
    });
  const { db } = inMemoryLedger(h);
  try {
    const checked: string[][] = [];
    const classify = (verified = true) => {
      const { turns, tools, earlier, refusal } = readLoopRecords({ db }, latest);
      return readLoopHistory(latest, turns, tools, h.batch, h.packet, {
        earlier,
        refusal,
        edit: () => true,
        verify(source, group) {
          if (source.id !== 't3') return true;
          checked.push(group.map((r) => r.id));
          return verified;
        },
      });
    };
    expect(classify()).toBe('READ_LOOP_STALLED');
    expect(checked).toEqual([denied.map((r) => r.id)]);
    expect(classify(false)).toBeUndefined();
    const sibling = denied[1]!;
    for (const change of [
      { reason: 'NOT_AUTHORIZED' },
      { resultBytesReserved: 1 },
      { argsHash: hash('stale') },
      { revisionHash: hash('different') },
      { batchIndex: 3 },
      { sourceOperationId: 'different' },
    ]) {
      db.prepare("UPDATE records SET json=? WHERE kind='user-tool-request' AND id=?").run(
        JSON.stringify({ ...sibling, ...change }),
        sibling.id,
      );
      expect(classify(), JSON.stringify(change)).toBeUndefined();
    }
    expect(checked).toHaveLength(2);
  } finally {
    db.close();
  }
});

it('needs a complete hand-off of each read and the latest successful edit on this head', () => {
  const h = history('A E A A');
  expect(h.classify()).toBe('READ_ALREADY_VISIBLE');
  const prev = h.tools.at(-1)!;
  prev.consumedByTurn = 'other';
  expect(h.classify()).toBeUndefined();
  prev.consumedByTurn = h.packet.turnId;
  const { db } = inMemoryLedger(h);
  try {
    const latest = h.turns.at(-1)!;
    const { turns, tools, earlier, refusal } = readLoopRecords({ db }, latest);
    const checks: string[] = [];
    const classify = (accepted: string) =>
      readLoopHistory(latest, turns, tools, h.batch, h.packet, {
        refusal,
        verify: () => true,
        earlier,
        edit(source, r, head) {
          checks.push(r.id);
          return source.id === r.sourceTurnId && r.id === accepted && head === h.batch[0];
        },
      });
    expect(classify(h.tools[0]!.id)).toBeUndefined();
    expect(classify(h.tools[2]!.id)).toBe('READ_ALREADY_VISIBLE');
    h.rows.length = 0;
    expect(classify(h.tools[2]!.id)).toBeUndefined();
    expect(checks).toEqual([h.tools[2]!.id, h.tools[2]!.id]);
  } finally {
    db.close();
  }
});
