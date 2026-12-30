import { it } from 'vitest';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { runtimeObjectId } from '../packages/kernel/src/object-state.js';
import { restoreObservations } from '../packages/kernel/src/coding-observation-layout.js';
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
it('links an optional historical result to its own canonical revision and keeps the actual tool bytes', () => {
  for (const edit of [false, true]) {
    const source = canonicalReadFixture();
    const row = source.projectToolObservations[2]!;
    const body = JSON.parse(source.projectToolObservations[1]!.content as string);
    body.revisionHash = row.revisionHash;
    if (edit) {
      row.name = 'workspace.edit';
      row.resultRevisionHash = source.workspaceAccess.revisionHash;
      row.currentVersion = true;
      body.payload = {
        kind: 'edit',
        changes: [{ path: 'a.ts', beforeHash: null, afterHash: hash('x') }],
        writtenBytes: 1,
        nextRevisionHash: row.resultRevisionHash,
      };
      body.sourceRefs = [{ path: 'a.ts', artifactHash: hash('x') }];
      body.scannedBytes = 0;
    }
    row.content = canonicalJson(body);
    row.resultArtifactHash = hash(row.content as string);
    const original = structuredClone(source);
    const packed = codingRecallLayout(source)!;
    const key = edit ? 'content.payload.nextRevisionHash' : 'content.revisionHash';
    const last = (p: Row) => (p.projectToolObservations as Row[])[2]!;
    assert.equal(last(packed).resultRevisionHashFrom, key);
    assert.ok(!('resultRevisionHash' in last(packed)));
    assert.equal(JSON.stringify(last(packed).content), row.content);
    assert.deepEqual(source, original);
    const view = (p: Row) => {
      const expanded = restoreRecallLayout(JSON.parse(JSON.stringify(p)));
      return expanded && restoreObservations(expanded);
    };
    assert.deepEqual(view(packed), original);
    const previous = structuredClone(packed);
    delete last(previous).resultRevisionHashFrom;
    last(previous).resultRevisionHash = row.resultRevisionHash;
    assert.deepEqual(view(previous), original);
    for (const patch of [
      {
        resultRevisionHashFrom: edit ? 'content.revisionHash' : 'content.payload.nextRevisionHash',
      },
      { resultRevisionHash: row.resultRevisionHash },
      { resultRevisionHashFrom: null },
      { required: true },
      { currentVersion: !row.currentVersion },
      { recalled: true },
      { status: 'STALE' },
      { inputVersion: 99 },
      { authority: 'guide' },
      { content: { ...body, scanExtra: 1 } },
      { resultArtifactHash: hash('unrelated') },
      { receiptArtifactHash: 'other' },
    ]) {
      const copy = structuredClone(packed);
      Object.assign(last(copy), patch);
      assert.equal(view(copy), undefined);
    }
    const collision = structuredClone(source);
    last(collision).resultRevisionHashFrom = key;
    assert.equal(codingRecallLayout(collision), undefined);
  }
});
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
    (p: Row) => {
      delete p.sharedCapabilityManifestHash;
    },
    (p: Row) => {
      p.sharedCapabilityManifestHash = 'bad';
    },
    (p: Row) => {
      delete (p.workspaceAccess as Row).capabilityManifestHash;
    },
    (p: Row) => {
      (p.projectSnapshotAccess as Row).capabilityManifestHash = hash('other');
    },
    (p: Row) => {
      (p.workspaceAccess as Row).baseSnapshotId = 'other';
    },
    (p: Row) => {
      (p.projectSnapshotAccess as Row).authorizationVersion = 3;
    },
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
  assert.equal(
    codingRecallLayout({ ...raw, sharedCapabilityManifestHash: hash('collision') }),
    undefined,
  );
});

function withVersions() {
  const packet = canonicalReadFixture(),
    taskId = 'task';
  const label = 'workspace.read.json';
  const [alias, literal] = packet.projectToolObservations;
  const size = Buffer.byteLength(literal!.content as string);
  const refs = [literal!, alias!].map((row) => {
    const version = row.resultArtifactHash as string;
    return {
      id: runtimeObjectId(taskId, null, row.requestId as string, version, 'tool-result', label),
      label,
      version,
      size,
    };
  });
  const objects = {
    authorizationVersion: 4,
    allowedTools: ['objects.read'],
    refDefaults: { kind: 'tool-result', mediaType: 'application/json' },
    refs,
  };
  return { ...packet, taskId, objects };
}

it('binds each active read to its own object by request id even when both versions are equal', () => {
  const p = withVersions();
  const source = structuredClone(p);
  const packed = codingRecallLayout(p)!;
  const r = packed.projectToolObservations as Row[];
  assert.deepEqual(p, source);
  assert.deepEqual(packed.objects, source.objects);
  assert.deepEqual(
    r.map((x) => x.resultObjectIndex),
    [1, 0, undefined],
  );
  assert.equal(
    (packed.currentWorkspaceReadDefaults as Row).resultArtifactHashFrom,
    'objects.refs[resultObjectIndex].version',
  );
  assert.ok(!('resultArtifactHash' in r[0]!) && !('resultArtifactHash' in r[1]!));
  assert.deepEqual(r[2], p.projectToolObservations[2]);
  assert.ok(JSON.stringify(packed).includes(p.projectToolObservations[1]!.content as string));
  assert.deepEqual(restoreRecallLayout(JSON.parse(JSON.stringify(packed))), p);
  const old = codingRecallLayout(canonicalReadFixture())!;
  assert.deepEqual(restoreRecallLayout({ ...old, taskId: p.taskId, objects: p.objects }), p);
});

it('shares the current workspace only with whole indexed reads and still accepts literal defaults', () => {
  const p = withVersions();
  const ws = p.workspaceAccess;
  const packed = codingRecallLayout(p)!;
  const linked = {
    fromWorkspaceAccess: ['manifestHash', 'revisionHash', 'snapshotId'],
    workspaceIdFrom: 'workspaceAccess.id',
    resultRevisionHashFrom: 'workspaceAccess.revisionHash',
  };
  const versions = {
    authorizationVersion: ws.authorizationVersion,
    inputVersion: p.inputVersion,
    contractVersion: p.contractVersion,
    resultArtifactHashFrom: 'objects.refs[resultObjectIndex].version',
  };
  const legacy = {
    ...versions,
    workspaceId: ws.id,
    manifestHash: ws.manifestHash,
    snapshotId: ws.snapshotId,
    revisionHash: ws.revisionHash,
    resultRevisionHash: ws.revisionHash,
  };
  assert.deepEqual(packed.currentWorkspaceReadDefaults, { ...linked, ...versions });
  assert.deepEqual(restoreRecallLayout({ ...packed, currentWorkspaceReadDefaults: legacy }), p);
  for (const other of [
    { workspaceIdFrom: 'workspaceAccess.snapshotId' },
    { resultRevisionHashFrom: 'workspaceAccess.manifestHash' },
    { fromWorkspaceAccess: ['manifestHash', 'revisionHash'] },
    { fromWorkspaceAccess: [...linked.fromWorkspaceAccess, 'revisionHash'] },
    { fromWorkspaceAccess: [...linked.fromWorkspaceAccess].reverse() },
    { ...legacy },
    { authorizationVersion: ws.authorizationVersion + 1 },
    { inputVersion: p.inputVersion + 1 },
    { contractVersion: p.contractVersion + 1 },
  ])
    assert.equal(
      restoreRecallLayout({
        ...packed,
        currentWorkspaceReadDefaults: { ...linked, ...versions, ...other },
      }),
      undefined,
    );
  for (const other of [
    { id: 'changed' },
    { snapshotId: 'other' },
    { manifestHash: hash('changed') },
    { revisionHash: hash('changed') },
  ])
    assert.equal(
      restoreRecallLayout({
        ...packed,
        workspaceAccess: { ...(packed.workspaceAccess as Row), ...other },
      }),
      undefined,
    );
  for (const field of [
    'workspaceId',
    'snapshotId',
    'manifestHash',
    'revisionHash',
    'resultRevisionHash',
  ]) {
    const r = structuredClone(packed);
    (r.projectToolObservations as Row[])[1]![field] = p.projectToolObservations[1]![field];
    assert.equal(restoreRecallLayout(r), undefined);
  }
});

it('keeps complete hashes on unknown object directories and rejects a redirected version', () => {
  type Source = ReturnType<typeof withVersions>;
  for (const mutate of [
    (p: Source) => p.objects.authorizationVersion++,
    (p: Source) => Object.assign(p.objects, { state: 'REVOKED' }),
    (p: Source) => p.objects.refs.pop(),
    (p: Source) => p.objects.allowedTools.splice(0),
    (p: Source) => (p.taskId += 'x'),
    (p: Source) => (p.objects.refs[0]!.id += 'x'),
    (p: Source) => (p.objects.refs[1]!.label = 'project.read.json'),
    (p: Source) => (p.objects.refs[0]!.version = hash('other')),
    (p: Source) => p.objects.refs[0]!.size++,
    (p: Source) => p.objects.refs.push(p.objects.refs[0]!),
    (p: Source) => Object.assign(p.objects.refs[0]!, { versionFrom: 'other' }),
    (p: Source) => (p.objects.refDefaults.kind = 'other'),
  ]) {
    const source = withVersions();
    const packed = JSON.parse(JSON.stringify(codingRecallLayout(source))) as Source;
    mutate(source);
    const ordinary = codingRecallLayout(source)!;
    assert.ok(!('resultArtifactHashFrom' in (ordinary.currentWorkspaceReadDefaults as Row)));
    assert.deepEqual(
      (ordinary.projectToolObservations as Row[]).map((r) => r.resultArtifactHash),
      source.projectToolObservations.map((r) => r.resultArtifactHash),
    );
    assert.deepEqual(restoreRecallLayout(ordinary), source);
    mutate(packed);
    assert.equal(restoreRecallLayout(packed), undefined);
  }
  for (const mutate of [
    (r: Row[]) => (r[0]!.resultObjectIndex = r[1]!.resultObjectIndex),
    (r: Row[]) => (r[1]!.resultObjectIndex = '0'),
    (r: Row[]) => (r[1]!.resultObjectIndex = -0),
    (r: Row[]) => (r[1]!.resultObjectIndex = 1.5),
    (r: Row[]) => (r[1]!.resultObjectIndex = 2),
    (r: Row[]) => delete r[1]!.resultObjectIndex,
    (r: Row[]) => (r[1]!.resultArtifactHash = hash('other')),
    (r: Row[]) => (r[2]!.resultObjectIndex = 0),
    (r: Row[]) => (r[0]!.requestId = 'changed'),
    (r: Row[]) => (r[1]!.content = JSON.stringify(r[1]!.content)),
  ]) {
    const packed = codingRecallLayout(withVersions())!;
    mutate(packed.projectToolObservations as Row[]);
    assert.equal(restoreRecallLayout(packed), undefined);
  }
});

it('requires an unambiguous version marker and rejects pre-indexed source rows', () => {
  const p = withVersions();
  const view = codingRecallLayout(p)!;
  const defaults = view.currentWorkspaceReadDefaults as Row;
  defaults.resultArtifactHashFrom = 'wrong';
  assert.equal(restoreRecallLayout(view), undefined);
  delete defaults.resultArtifactHashFrom;
  assert.equal(restoreRecallLayout(view), undefined);
  p.projectToolObservations[0]!.resultObjectIndex = 0;
  assert.equal(codingRecallLayout(p), undefined);
  assert.equal(restoreRecallLayout(p), undefined);
});

function retired() {
  const active = base(),
    preview = '// 旧版本内容🔍\r\n',
    old = hash('retired head');
  const omittedToolObservations = [0, 1, 2].map((i) => {
    const artifactHash = hash(preview + i);
    return {
      requestId: 'retired-' + i,
      name: 'workspace.read',
      status: 'OK',
      artifactHash,
      receiptArtifactHash: hash('receipt' + i),
      authorizationVersion: 4,
      contractVersion: active.contractVersion,
      inputVersion: active.inputVersion,
      workspaceId: active.workspaceAccess.id,
      snapshotId: active.workspaceAccess.snapshotId,
      manifestHash: hash('retired manifest'),
      revisionHash: old,
      resultRevisionHash: old,
      navigation: {
        strategy: 'literal-prefix-v1',
        authority: 'untrusted-source-evidence',
        complete: false,
        sourceArtifactHash: artifactHash,
        sourceTextHash: artifactHash,
        preview,
        previewHash: hash(preview),
        previewBytes: Buffer.byteLength(preview),
        sourceBytes: Buffer.byteLength(preview) + 1,
      },
    };
  });
  return { ...active, omittedToolObservations };
}
it('keeps the historic head separate while retaining a complete identity and literal preview per omitted read', () => {
  const p = retired(),
    original = structuredClone(p);
  const encoded = codingRecallLayout(p)!;
  const rows = encoded.omittedToolObservations as Row[];
  const defaults = encoded.omittedToolObservationDefaults as Row;
  assert.equal(defaults.revisionHash, hash('retired head'));
  assert.notEqual(defaults.revisionHash, p.workspaceAccess.revisionHash);
  assert.equal(defaults.resultRevisionHashFrom, 'revisionHash');
  for (const [i, r] of rows.entries()) {
    const source = p.omittedToolObservations[i]!;
    for (const k of ['requestId', 'name', 'status', 'artifactHash', 'receiptArtifactHash'] as const)
      assert.equal(r[k], source[k]);
    assert.equal((r.navigation as Row).preview, source.navigation.preview);
    assert.equal((r.navigation as Row).sourceHashesFrom, 'artifactHash');
  }
  assert.deepEqual(p, original);
  assert.deepEqual(restoreRecallLayout(JSON.parse(JSON.stringify(encoded))), original);
  const legacy = { ...encoded, omittedToolObservations: original.omittedToolObservations } as Row;
  delete legacy.omittedToolObservationDefaults;
  assert.deepEqual(restoreRecallLayout(legacy), original);
});

it('keeps an empty excerpt distinct from an empty or complete source', () => {
  const p = retired();
  Object.assign(p.omittedToolObservations[1]!.navigation, {
    preview: '',
    previewBytes: 0,
    previewHash: hash(''),
  });
  const wire = codingRecallLayout(p)!;
  assert.ok('omittedToolObservationDefaults' in wire);
  assert.deepEqual(restoreRecallLayout(wire), p);
  p.omittedToolObservations[1]!.navigation.sourceBytes = 0;
  assert.equal('omittedToolObservationDefaults' in codingRecallLayout(p)!, false);
});

it('never interprets an omitted edit as an unchanged read', () => {
  const p = retired();
  Object.assign(p.omittedToolObservations[1]!, {
    name: 'workspace.edit',
    resultRevisionHash: hash('edited'),
  });
  const wire = codingRecallLayout(p)!;
  const rows = wire.omittedToolObservations as Row[];
  assert.equal(rows[0]!.resultRevisionHashFrom, 'revisionHash');
  assert.equal(rows[1]!.resultRevisionHash, hash('edited'));
  assert.equal('resultRevisionHashFrom' in rows[1]!, false);
  assert.deepEqual(restoreRecallLayout(wire), p);
});

it('rejects moved, incomplete, clashing or altered retired metadata without dereferencing arbitrary keys', () => {
  const changes: Array<(p: Row, d: Row, r: Row[], n: Row) => unknown> = [
    (p) => delete p.omittedToolObservationDefaults,
    (p) => delete p.currentWorkspaceReadDefaults,
    (_, d) => delete d.rowsHash,
    (_, d) => (d.revisionHash = hash('different')),
    (_, d) => (d.inputVersion = 0),
    (_, d) => (d.resultRevisionHashFrom = 'workspaceAccess'),
    (_, d) => (d.status = 'OK'),
    (_, d) => (d.resultRevisionHash = d.revisionHash),
    (_, d, r) => (r[0]!.revisionHash = d.revisionHash),
    (_, __, r) => r.reverse(),
    (_, __, r) => (r[1]!.receiptArtifactHash = hash('different')),
    (_, __, r) => (r[1]!.artifactHash = hash('different')),
    (_, __, r) => (r[1]!.requestId = 'another'),
    (_, __, r) => (r[1]!.status = 'ERROR'),
    (_, __, ___, n) => (n.preview = 'altered'),
    (_, __, ___, n) => (n.read = {}),
    (_, __, ___, n) => (n.complete = true),
    (_, __, ___, n) => delete n.sourceHashesFrom,
    (_, __, ___, n) => (n.sourceHashesFrom = 'receiptArtifactHash'),
    (_, __, r, n) => (n.sourceTextHash = r[0]!.artifactHash),
  ];
  for (const mutate of changes) {
    const p = codingRecallLayout(retired())!;
    const r = p.omittedToolObservations as Row[];
    mutate(p, p.omittedToolObservationDefaults as Row, r, r[0]!.navigation as Row);
    assert.equal(restoreRecallLayout(p), undefined);
  }
});
it('leaves unfamiliar previews, stale grants and unsupported directory rows literal', () => {
  for (const delta of [
    { authorizationVersion: 0 },
    { name: 'external.tool' },
    { extra: 1 },
    { navigation: { read: {} } },
  ]) {
    const p = retired();
    Object.assign(p.omittedToolObservations[0]!, delta);
    const wire = codingRecallLayout(p)!;
    assert.equal('omittedToolObservationDefaults' in wire, false);
    assert.deepEqual(wire.omittedToolObservations, p.omittedToolObservations);
  }
});
