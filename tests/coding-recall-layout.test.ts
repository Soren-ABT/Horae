import { it } from 'vitest';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  codingRecallLayout,
  restoreRecallLayout,
} from '../packages/kernel/src/coding-recall-layout.js';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
type Row = Record<string, unknown>;
const base = () => {
  const workspaceRevision = hash('head');
  const binding = {
    snapshotId: 'snapshot',
    workspaceId: 'workspace',
    revisionHash: workspaceRevision,
    manifestHash: hash('tree'),
  };
  const text = 'export const greeting = "你好";\n';
  const path = 'a.ts',
    bytesRead = Buffer.byteLength(text);
  const body = JSON.stringify({
    ...binding,
    status: 'OK',
    truncated: false,
    nextCursor: null,
    nextOffsetBytes: null,
    payload: { kind: 'read', path, offsetBytes: 0, bytesRead, text },
    scannedBytes: bytesRead,
    sourceRefs: [{ path, offsetBytes: 0, lengthBytes: bytesRead, artifactHash: hash(text) }],
  });
  const versions = { inputVersion: 2, contractVersion: 3 };
  const row = {
    ...binding,
    ...versions,
    authorizationVersion: 4,
    resultRevisionHash: workspaceRevision,
    name: 'workspace.read',
    currentVersion: true,
    recalled: false,
    authority: 'untrusted-source-evidence',
    status: 'OK',
    resultArtifactHash: hash(body),
  };
  const observations: Row[] = [
    {
      ...row,
      required: false,
      requestId: 'read-a',
      receiptArtifactHash: hash('first'),
      contentReference: 'projectToolObservations[1].content',
    },
    {
      ...row,
      required: true,
      requestId: 'read-b',
      receiptArtifactHash: hash('second'),
      content: body,
    },
    {
      ...row,
      currentVersion: false,
      revisionHash: hash('old'),
      resultRevisionHash: hash('old'),
      required: false,
      requestId: 'retired',
      receiptArtifactHash: hash('third'),
    },
  ];
  return {
    mode: 'coding',
    version: 1,
    ...versions,
    rootAuthority: { goal: 'edit two files' },
    workspaceAccess: {
      ...binding,
      id: binding.workspaceId,
      state: 'ACTIVE',
      allowedTools: ['workspace.read', 'workspace.edit'],
      authorizationVersion: 4,
    },
    omittedToolObservations: [{ requestId: 'omitted' }],
    recalledToolRequestIds: [] as string[],
    messageDefaults: { role: 'assistant' },
    messages: [{ text: 'working' }],
    projectToolObservations: observations,
  };
};
it('shares only complete current read bindings in a standalone recall packet', () => {
  const packet = base(),
    copy = structuredClone(packet);
  const packed = codingRecallLayout(packet)!;
  const rows = packed.projectToolObservations as Row[];
  assert.deepEqual(packet, copy);
  assert.deepEqual(rows[2], packet.projectToolObservations[2]);
  for (const key of [
    'requestId',
    'content',
    'contentReference',
    'receiptArtifactHash',
    'resultArtifactHash',
    'authority',
    'required',
    'currentVersion',
  ])
    for (const index of [0, 1])
      assert.equal(rows[index]![key], packet.projectToolObservations[index]![key]);
  assert.equal('revisionHash' in rows[0]!, false);
  assert.equal('revisionHash' in rows[1]!, false);
  assert.deepEqual(restoreRecallLayout(JSON.parse(JSON.stringify(packed))), packet);
  assert.equal(restoreRecallLayout(packet), packet);
  assert.equal(codingRecallLayout(packed), undefined);
});
it('abstains on omitted duplicates, recalls, collisions, changed grants and missing bytes', () => {
  for (const mutate of [
    (p: ReturnType<typeof base>) => {
      p.omittedToolObservations[0]!.requestId = 'read-a';
    },
    (p: ReturnType<typeof base>) => {
      p.recalledToolRequestIds.push('read-b');
    },
    (p: ReturnType<typeof base>) => {
      p.projectToolObservations[1]!.requestId = 'read-a';
    },
    (p: ReturnType<typeof base>) => {
      p.workspaceAccess.revisionHash = hash('changed');
    },
    (p: ReturnType<typeof base>) => {
      delete p.projectToolObservations[1]!.content;
    },
  ]) {
    const packet = base();
    mutate(packet);
    assert.equal(codingRecallLayout(packet), undefined);
  }
});
it('rejects a substituted literal, changed defaults, alias chains and mixed versions', () => {
  const view = () => JSON.parse(JSON.stringify(codingRecallLayout(base()))) as Row;
  for (const mutate of [
    (r: Row[]) => {
      r[1]!.content = 'forged';
    },
    (r: Row[]) => {
      r[0]!.required = true;
    },
    (r: Row[]) => {
      r[0]!.contentReference = 'projectToolObservations[0].content';
    },
    (r: Row[]) => {
      r[0]!.contentReference = 'projectToolObservations[01].content';
    },
    (r: Row[]) => {
      r[0]!.resultArtifactHash = hash('different');
    },
    (r: Row[]) => {
      r[0]!.revisionHash = hash('head');
    },
    (r: Row[]) => {
      r[0]!.currentVersion = false;
    },
  ]) {
    const p = view();
    mutate(p.projectToolObservations as Row[]);
    assert.equal(restoreRecallLayout(p), undefined);
  }
  const p = view();
  (p.currentWorkspaceReadDefaults as Row).inputVersion = 99;
  assert.equal(restoreRecallLayout(p), undefined);
});
import { canonicalJson } from '../packages/contracts/src/canonical-json.js';
function canonicalReadFixture() {
  const packet = base();
  const [alias, literal] = packet.projectToolObservations;
  const result = canonicalJson(JSON.parse(literal!.content as string));
  literal!.content = result;
  literal!.resultArtifactHash = hash(result);
  alias!.resultArtifactHash = hash(result);
  const capabilityManifestHash = hash('turn capability');
  const projectSnapshotAccess = {
    state: 'ACTIVE',
    snapshotId: 'project-base',
    manifestHash: hash('project manifest'),
    authorizationVersion: packet.workspaceAccess.authorizationVersion,
    capabilityManifestHash,
  };
  const workspaceAccess = {
    ...packet.workspaceAccess,
    baseSnapshotId: projectSnapshotAccess.snapshotId,
    baseManifestHash: projectSnapshotAccess.manifestHash,
    capabilityManifestHash,
  };
  return { ...packet, workspaceAccess, projectSnapshotAccess };
}
it('preserves literal canonical UTF-8 bytes and reconstructs both active grants', () => {
  const packet = canonicalReadFixture();
  const copy = structuredClone(packet);
  const view = codingRecallLayout(packet)!;
  assert.deepEqual(packet, copy);
  const encoded = JSON.stringify(view);
  const content = packet.projectToolObservations[1]!.content as string;
  assert.ok(Buffer.from(encoded).includes(Buffer.from(content)));
  assert.equal(view.sharedCapabilityManifestHash, packet.workspaceAccess.capabilityManifestHash);
  assert.equal((view.workspaceAccess as Row).capabilityManifestHash, '@shared');
  assert.equal((view.projectSnapshotAccess as Row).capabilityManifestHash, '@shared');
  const decoded = restoreRecallLayout(JSON.parse(encoded));
  assert.deepEqual(decoded, packet);
  const rows = view.projectToolObservations as Row[];
  const body = rows[1]!.content as Row;
  assert.equal(JSON.stringify(body), content);
  assert.equal(rows[0]!.contentReference, packet.projectToolObservations[0]!.contentReference);
  const payload = body.payload as Row;
  payload.text = 'not this artifact';
  assert.equal(restoreRecallLayout(view), undefined);
});
it('retains separate grants on a different hash, version or base', () => {
  for (const change of [
    { capabilityManifestHash: hash('other') },
    { authorizationVersion: 99 },
    { snapshotId: 'other' },
    { manifestHash: hash('other manifest') },
    { state: 'REVOKED' },
  ]) {
    const packet = canonicalReadFixture();
    Object.assign(packet.projectSnapshotAccess, change);
    const packed = codingRecallLayout(packet)!;
    assert.equal('sharedCapabilityManifestHash' in packed, false);
    assert.deepEqual(restoreRecallLayout(JSON.parse(JSON.stringify(packed))), packet);
  }
});
it('rejects a missing or conflicting grant marker, malformed digest and reordered literal', () => {
  for (const mutate of [
    (p: Row) => { delete p.sharedCapabilityManifestHash; },
    (p: Row) => { p.sharedCapabilityManifestHash = 'bad'; },
    (p: Row) => { delete (p.workspaceAccess as Row).capabilityManifestHash; },
    (p: Row) => { (p.projectSnapshotAccess as Row).capabilityManifestHash = hash('other'); },
    (p: Row) => { (p.workspaceAccess as Row).baseSnapshotId = 'other'; },
    (p: Row) => { (p.projectSnapshotAccess as Row).authorizationVersion = 3; },
    (p: Row) => {
      const literal = (p.projectToolObservations as Row[])[1]!;
      literal.content = Object.fromEntries(Object.entries(literal.content as Row).reverse());
    },
  ]) {
    const packet = canonicalReadFixture();
    const view = JSON.parse(JSON.stringify(codingRecallLayout(packet))) as Row;
    mutate(view);
    assert.equal(restoreRecallLayout(view), undefined);
  }
  const raw = canonicalReadFixture();
  assert.equal(codingRecallLayout({ ...raw, sharedCapabilityManifestHash: hash('collision') }), undefined);
});
