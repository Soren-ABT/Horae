import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { UserToolRequest, UserTurnRecord } from '../packages/contracts/src/user-task.js';
import { rootRequestId } from '../packages/kernel/src/native-request-id.js';
import { previousReadProof, publishedReadHead } from '../packages/kernel/src/read-loop-evidence.js';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
function evidence() {
  const t = {
    id: 'turn',
    taskId: 'task',
    operationId: 'op',
    capabilityManifestHash: hash('cap'),
    responseArtifactHash: hash('proposal'),
  } as UserTurnRecord;
  const call = {
    name: 'workspace.read',
    arguments: { path: 'scope.txt', offsetBytes: 0, maxBytes: 1024 },
  } as const;
  const r = {
    id: rootRequestId('op', 0),
    attemptId: 'attempt',
    call,
    argsHash: hash(canonicalJson(call)),
    state: 'SUCCEEDED',
    workspaceId: 'ws',
    manifestHash: hash('manifest'),
    snapshotId: 'snap',
    revisionHash: hash('rev'),
    resultArtifactHash: hash('file'),
    receiptArtifactHash: hash('receipt'),
    capabilityManifestHash: t.capabilityManifestHash,
    sourceProposalHash: t.responseArtifactHash,
  } as UserToolRequest;
  const receipt = {
    version: 1,
    requestId: r.id,
    attemptId: r.attemptId,
    argsHash: r.argsHash,
    workspaceId: r.workspaceId,
    revisionHash: r.revisionHash,
    snapshotId: r.snapshotId,
    manifestHash: r.manifestHash,
    resultArtifactHash: r.resultArtifactHash,
    executorVersion: 'workspace-v1',
  };
  const entry = { wireIndex: 0, batchIndex: 0, argsHash: r.argsHash, callId: 'wire' };
  const wire = { id: 'wire', name: 'workspace_read', arguments: call.arguments };
  const plan = { version: 1, operationId: t.operationId, entries: [entry] };
  const completion = { calls: [wire], callPlan: plan };
  const f = {
    operationId: t.operationId,
    taskId: t.taskId,
    candidateArtifactHash: t.responseArtifactHash,
    terminal: true,
    hasErrors: false,
    nativeCompletionHash: hash('completion'),
  };
  const boundReceipt = r.receiptArtifactHash;
  const getRecord = <T>(kind: string, id: string) =>
    kind === 'model-result' && id === 'op' ? (f as T) : undefined;
  const fetched: string[] = [];
  const verify = previousReadProof(
    { getRecord },
    {
      read(key) {
        fetched.push(key);
        if (key === boundReceipt) return Buffer.from(canonicalJson(receipt));
        if (key === f.nativeCompletionHash) return Buffer.from(canonicalJson(completion));
        throw Error('missing artifact');
      },
    },
  );
  return { t, r, f, receipt, wire, entry, plan, completion, fetched, prove: () => verify(t, [r]) };
}

it('ties an admitted read to its entire native batch and its own immutable receipt', () => {
  const h = evidence();
  expect(h.prove()).toBe(true);
  expect(h.fetched).toEqual([h.f.nativeCompletionHash, h.r.receiptArtifactHash]);
  for (const key of [
    'requestId',
    'attemptId',
    'argsHash',
    'workspaceId',
    'snapshotId',
    'manifestHash',
    'revisionHash',
    'resultArtifactHash',
    'executorVersion',
  ] as const) {
    const damaged = evidence();
    Object.assign(damaged.receipt, { [key]: hash('other') });
    expect(damaged.prove(), key).toBe(false);
  }
});

it('defaults only omitted schema fields in the recorded native call', () => {
  const h = evidence();
  for (const [args, valid] of [
    [{ path: 'scope.txt', maxBytes: 1024 }, true],
    [{ path: 'scope.txt' }, false],
    [{ path: 'scope.txt', maxBytes: '1024' }, false],
    [{ path: 'scope.txt', maxBytes: 1024, offsetBytes: null }, false],
    [{ path: 'scope.txt', maxBytes: 1024, offsetBytes: 1 }, false],
    [{ path: 'scope.txt', maxBytes: 1024, extra: true }, false],
  ] as const) {
    Object.assign(h.wire, { arguments: args });
    expect(h.prove(), JSON.stringify(args)).toBe(valid);
  }
});

it('leaves partial, unbound and pre-plan history out of the refusal path', () => {
  for (const damage of [
    (h: ReturnType<typeof evidence>) => {
      h.r.receiptArtifactHash = hash('missing');
    },
    (h) => {
      h.r.sourceProposalHash = hash('other');
    },
    (h) => {
      h.t.responseArtifactHash = hash('other');
    },
    (h) => {
      h.t.capabilityManifestHash = hash('other');
    },
    (h) => {
      h.r.id = rootRequestId('another', 0);
    },
    (h) => {
      h.f.taskId = 'other';
    },
    (h) => {
      h.f.terminal = false;
    },
    (h) => {
      h.f.hasErrors = true;
    },
    (h) => {
      h.plan.operationId = 'other';
    },
    (h) => {
      h.plan.version = 2;
    },
    (h) => {
      h.entry.callId = 'other';
    },
    (h) => {
      h.entry.wireIndex = 1;
    },
    (h) => {
      h.entry.batchIndex = 1;
    },
    (h) => {
      h.entry.argsHash = hash('fake');
    },
    (h) => {
      Object.assign(h.wire, { arguments: { ...h.wire.arguments, path: 'other.txt' } });
    },
    (h) => {
      Object.assign(h.completion, { toolBatchMode: 'atomic-replacements-v1' });
    },
    (h) => {
      h.wire.name = 'workspace_edit';
    },
    (h) => {
      Object.assign(h.wire, { notDeclared: true });
    },
    (h) => {
      h.plan.entries.push({ ...h.entry, wireIndex: 1 });
    },
    (h) => {
      h.completion.calls.push({ ...h.wire, id: 'wire-2' });
    },
    (h) => {
      Object.assign(h.entry, { rejection: 'rejected' });
    },
    (h) => {
      Object.assign(h.completion, { callPlan: undefined });
    },
  ] satisfies ((h: ReturnType<typeof evidence>) => void)[]) {
    const h = evidence();
    damage(h);
    expect(h.prove(), String(damage)).toBe(false);
  }
});

function editFixture() {
  const { t, r, receipt } = evidence();
  const head = { ...r, revisionHash: hash('published') };
  const path = 'data/file.txt';
  const call = {
    name: 'workspace.edit',
    arguments: {
      expectedRevisionHash: r.revisionHash,
      edits: [{ op: 'create', path, expectedHash: null, content: 'x' }],
    },
  };
  receipt.argsHash = hash(canonicalJson(call));
  Object.assign(r, {
    call,
    argsHash: receipt.argsHash,
    attempt: 1,
    consumedByTurn: 'next',
    resultStatus: 'OK',
  });
  const result = {
    workspaceId: r.workspaceId,
    revisionHash: r.revisionHash,
    snapshotId: r.snapshotId,
    manifestHash: r.manifestHash,
    status: 'OK',
    truncated: false,
    nextCursor: null,
    nextOffsetBytes: null,
    scannedBytes: 0,
    sourceRefs: [],
    payload: {
      kind: 'edit',
      writtenBytes: 1,
      nextRevisionHash: head.revisionHash,
      changes: [{ path, beforeHash: null, afterHash: hash('x') }],
    },
  };
  const prove = () =>
    publishedReadHead(
      {
        read(key) {
          if (key === r.receiptArtifactHash) return Buffer.from(canonicalJson(receipt));
          if (key === r.resultArtifactHash) return Buffer.from(canonicalJson(result));
          throw Error('missing artifact');
        },
      },
      t,
      r,
      head,
    );
  return { t, r, receipt, result, head, prove };
}

it('requires a published edit receipt producing the current head before suppressing reads', () => {
  expect(editFixture().prove()).toBe(true);
  for (const damage of [
    (h: ReturnType<typeof editFixture>) => {
      h.receipt.resultArtifactHash = hash('unrelated');
    },
    (h) => {
      h.result.payload.nextRevisionHash = hash('another');
    },
    (h) => {
      h.result.payload.changes[0]!.path = 'other.txt';
    },
    (h) => {
      h.result.truncated = true;
    },
    (h) => {
      h.r.consumedByTurn = null;
    },
    (h) => {
      h.r.id = rootRequestId('other', 0);
    },
    (h) => {
      h.r.attempt = 0;
    },
    (h) => {
      h.r.argsHash = hash('different');
    },
    (h) => {
      h.r.ruleFingerprint = hash('different');
    },
    (h) => {
      h.t.responseArtifactHash = hash('other');
    },
    (h) => {
      h.t.capabilityManifestHash = hash('other');
    },
    (h) => {
      h.head.workspaceId = 'another';
    },
  ] satisfies ((h: ReturnType<typeof editFixture>) => void)[]) {
    const h = editFixture();
    damage(h);
    expect(h.prove(), String(damage)).toBe(false);
  }
});
