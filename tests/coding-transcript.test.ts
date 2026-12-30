import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/canonical-json.js';
import { projectCodingTranscript, projectCodingWire } from '../packages/kernel/src/coding-wire.js';
import { nativeCurrentPacket } from '../packages/kernel/src/native-current-packet.js';
import type { ProviderRequest } from '../packages/providers/src/types.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const binding = { id: 'task', inputVersion: 1, authorizationVersion: 2, contractVersion: 3 };
const snapshot = { snapshotId: 'snap', manifestHash: sha('snapshot') };
const projectSnapshotAccess = {
  ...snapshot,
  state: 'ACTIVE',
  allowedTools: ['project.read', 'project.list'],
  authorizationVersion: 2,
};
const workspaceAccess = {
  ...snapshot,
  revisionHash: sha('new'),
  id: 'ws',
  state: 'ACTIVE',
  allowedTools: ['workspace.read', 'workspace.edit'],
  authorizationVersion: 2,
};
const text = '// 读 "source" \n'.repeat(64);
const payload = {
  kind: 'read',
  offsetBytes: 0,
  bytesRead: Buffer.byteLength(text),
  path: 'file.ts',
  text,
};
function observation(requestId: string, revisionHash?: string) {
  const identity = { ...snapshot, ...(revisionHash ? { workspaceId: 'ws', revisionHash } : {}) };
  const content = canonicalJson({
    ...identity,
    payload,
    status: 'OK',
    truncated: false,
    nextOffsetBytes: null,
    nextCursor: null,
  });
  return {
    ...identity,
    requestId,
    contractVersion: 3,
    inputVersion: 1,
    authorizationVersion: 2,
    authority: 'untrusted-source-evidence',
    name: revisionHash ? 'workspace.read' : 'project.read',
    status: 'OK',
    currentVersion: !revisionHash || revisionHash === workspaceAccess.revisionHash,
    required: false,
    recalled: false,
    content,
    receiptArtifactHash: sha(requestId),
    resultArtifactHash: sha(content),
    ...(revisionHash ? { resultRevisionHash: revisionHash } : {}),
  };
}
const assistant = (sequence: number, text: string) => ({
  sequence,
  text,
  role: 'assistant',
  currentVersion: true,
  id: 'm' + sequence,
  authority: 'untrusted-assistant-work',
  artifactHash: sha(text),
  contractVersion: 3,
  inputVersion: 1,
});
const anchor = observation('file');
const stale = observation('old', sha('old'));
const active = observation('live', workspaceAccess.revisionHash);
const base = {
  taskId: binding.id,
  contractVersion: 3,
  inputVersion: 1,
  turnOrdinal: 2,
  mode: 'coding',
  version: 1,
  rootAuthority: { goal: 'Keep user constraints. '.repeat(18) },
  projectSnapshotAccess,
  workspaceAccess,
  recalledToolRequestIds: [],
  messages: [assistant(1, 'first'), assistant(2, '长'.repeat(5000)), assistant(3, 'later')],
  projectToolObservations: [anchor, stale, active],
  memoryPolicy: { scope: 'current' },
  skills: {
    active: null,
    catalog: [{ owner: 'BUILTIN', scope: null, id: 'skill', text: 'stable guidance '.repeat(30) }],
  },
  delegationProtocol: 'advice '.repeat(36),
};
const schema = { type: 'object', description: 'schema' };
const latest = {
  ...base,
  turnOrdinal: 3,
  availableMemoryUpdateSchema: schema,
  agentMd: { layers: ['current'] },
};
const retiredHistory = {
  authority: 'public-history-extract-not-new-evidence',
  retiredCount: 2,
  notes: [{ index: 1 }],
  recallable: [],
};
const wrap = (value: unknown) => ({ retiredHistory, currentPacket: JSON.stringify(value) });
function request(...packets: unknown[]): ProviderRequest {
  return {
    maxOutputTokens: 400,
    prompt: 'original',
    native: {
      provider: 'openai',
      body: {
        instructions: 'instructions',
        tools: ['workspace_read', 'workspace_edit'].map((name) => ({ type: 'function', name })),
        input: packets.map((p) => ({ role: 'user', content: JSON.stringify(p) })),
      },
    },
  };
}
const items = (req: ProviderRequest) =>
  req.native!.body.input as { role: string; content: string }[];
const users = (req: ProviderRequest) =>
  items(req)
    .filter((x) => x.role === 'user')
    .map((x) => JSON.parse(x.content));
const current = (req: ProviderRequest) => nativeCurrentPacket(req.native!)?.packet;
const source = (packet: unknown = latest) => request(wrap(packet));
const mixed = (value: object = {}) =>
  request(
    {
      ...base,
      projectToolObservations: [
        {
          requestId: 'file',
          contentReference: 'currentPacket.projectToolObservations by requestId',
        },
      ],
      ...value,
    },
    latest,
  );

describe('coding conversation projection', () => {
  it('only shares a verified default frontier on the last retired turn', () => {
    const frontier = { nextSteps: [], summary: 'Continue the current work.', unresolved: [] };
    const notes = ['t1', 't2'].map((turnId) => ({
      turnId,
      sourceArtifactHash: sha(turnId),
      frontier,
    }));
    const recallable = notes.map(({ turnId }) => ({
      turnId,
      operationId: 'op-' + turnId,
      promptHash: sha('p-' + turnId),
      completionHash: sha('c-' + turnId),
    }));
    const history = { ...retiredHistory, notes, recallable };
    const proposal = { ...frontier, sourceMessageId: 'm3' };
    function send(patch: object = {}, retired: object = {}) {
      const packet = {
        ...latest,
        recalledMessageIds: [],
        untrustedFrontierProposal: proposal,
        ...patch,
      };
      const input = request({
        currentPacket: JSON.stringify(packet),
        retiredHistory: { ...history, ...retired },
      });
      const before = structuredClone(input);
      const output = projectCodingTranscript(input, binding);
      expect(input).toEqual(before);
      expect(projectCodingTranscript(output, binding)).toEqual(output);
      return users(output)[0].retiredHistory;
    }
    const shared = send();
    expect(shared.recallable).toEqual(recallable);
    expect(shared.notes[0]).toEqual(notes[0]);
    expect(shared.notes[1]).toEqual({
      turnId: 't2',
      sourceArtifactHash: sha('t2'),
      frontierFrom: 'untrustedFrontierProposal',
    });
    const id = 'turn-' + sha('the second operation').slice(0, 48);
    const long = {
      notes: [notes[0], { ...notes[1], turnId: id }],
      recallable: [recallable[0], { ...recallable[1], turnId: id }],
    };
    // In a flat window a direct ID remains stable across the next write.
    expect(send({}, long).notes[1].turnId).toBe(id);
    const nested = {
      messages: [assistant(1, 'first'), assistant(2, 'second'), assistant(3, 'later')],
    };
    const shorter = send(nested, long);
    expect(shorter.recallable).toEqual(long.recallable);
    expect(shorter.notes[0]).toEqual(notes[0]);
    expect(shorter.notes[1]).toEqual({
      turnIdFrom: 'recallable[1].turnId',
      sourceArtifactHash: sha('t2'),
      frontierFrom: 'untrustedFrontierProposal',
    });
    expect(
      send(nested, {
        ...long,
        recallable: [recallable[0], { ...long.recallable[1], promptHash: 'short' }],
      }).notes[1].turnId,
    ).toBe(id);
    for (const patch of [
      { recalledMessageIds: ['m3'] },
      { untrustedFrontierProposal: { ...proposal, sourceMessageId: 'm1' } },
      { untrustedFrontierProposal: { ...proposal, nextSteps: ['preserve this step'] } },
      { messages: latest.messages.map((m) => (m.id === 'm3' ? { ...m, text: 'modified' } : m)) },
    ]) {
      expect(send(patch)).toEqual(history);
    }
    for (const patch of [
      { notes: [notes[0], { ...notes[1], frontier: { ...frontier, unresolved: ['open'] } }] },
      { recallable: [recallable[1], recallable[1]] },
      { notes: [notes[0], { ...notes[1], sourceArtifactHash: 'bad' }] },
    ]) {
      expect(send({}, patch)).toEqual({ ...history, ...patch });
    }
  });
  it('keeps a short stable head inside the envelope when a long reply arrives later', () => {
    const head = Array.from({ length: 7 }, (_, i) => assistant(i + 1, 'reply '.repeat(128) + i));
    const render = (messages: typeof head) => {
      const input = source({ ...latest, messages, turnOrdinal: messages.length + 1 });
      const output = projectCodingTranscript(input, binding);
      const raw = users(output)[0];
      expect(raw.currentPacket).toBeTypeOf('string');
      const p = JSON.parse(raw.currentPacket);
      expect(p.earlierMessages.map((m: { id: string }) => m.id)).toEqual(head.map((m) => m.id));
      expect(p.projectToolObservations[1].content.payload.text).toBe(text);
      expect(p.projectToolObservations[2]).toEqual(active);
      const restored = current(JSON.parse(canonicalJson(output)));
      expect(restored?.messages).toEqual(current(projectCodingWire(input, binding))?.messages);
      expect(restored?.projectToolObservations).toEqual(base.projectToolObservations);
      return p.earlierMessages;
    };
    expect(render([...head, assistant(8, '长'.repeat(5000))])).toEqual(render(head));
  });
  it('will not factor recalled or ambiguous assistant identities', () => {
    for (const [old, now] of [
      [{ recalledMessageIds: ['m1'] }, {}],
      [{}, { recalledMessageIds: ['m1'] }],
      [{ messages: [...base.messages, assistant(1, 'other')] }, {}],
      [{ recalledMessageIds: 'm1' }, {}],
    ]) {
      const r = request({ ...base, ...old }, { ...latest, ...now });
      const v = projectCodingTranscript(r, binding);
      expect(users(v).at(-2).messages[0]).toEqual(base.messages[0]);
    }
  });
  it('does not fold read bytes across an explicit denial, malformed recall or mismatched snapshot', () => {
    for (const patch of [
      { projectSnapshotAccess: { ...projectSnapshotAccess, allowedTools: ['project.list'] } },
      { recalledToolRequestIds: 'file' },
      { recalledToolRequestIds: ['file'] },
    ]) {
      const copy = { ...anchor, requestId: 'copy', receiptArtifactHash: sha('copy') };
      const r = request({ ...latest, ...patch, projectToolObservations: [anchor, copy] });
      expect(current(projectCodingTranscript(r, binding))?.projectToolObservations).toEqual([
        anchor,
        copy,
      ]);
    }
    const copy = { ...active, requestId: 'copy', receiptArtifactHash: sha('copy') };
    for (const [patch, grant] of [
      [{ recalled: 1 }, {}],
      [{ required: 'yes' }, {}],
      [{}, { snapshotId: 'wrong' }],
      [{}, { manifestHash: sha('wrong') }],
    ]) {
      const rows = [{ ...active, ...patch }, copy];
      const r = request({
        ...latest,
        workspaceAccess: { ...workspaceAccess, ...grant },
        projectToolObservations: rows,
      });
      expect(current(projectCodingTranscript(r, binding))?.projectToolObservations).toEqual(rows);
    }
  });
  it('requires a unique request identity for an edit body, including malformed duplicates', () => {
    function edit(requestId: string, revisionHash: string, resultRevisionHash: string) {
      const payload = {
        kind: 'edit',
        nextRevisionHash: resultRevisionHash,
        changes: [{ path: 'f', afterHash: sha(requestId) }],
      };
      const content = canonicalJson({
        ...snapshot,
        workspaceId: 'ws',
        revisionHash,
        payload,
        status: 'OK',
        truncated: false,
        nextOffsetBytes: null,
        nextCursor: null,
      });
      return {
        ...observation(requestId, revisionHash),
        name: 'workspace.edit',
        content,
        resultRevisionHash,
        resultArtifactHash: sha(content),
      };
    }
    const old = edit('old', sha('initial'), sha('prev'));
    const last = {
      ...edit('new', sha('prev'), workspaceAccess.revisionHash),
      required: true,
      currentVersion: true,
    };
    const grant = { ...workspaceAccess, revisionHash: sha('prev') };
    const prior = { ...old, required: true, currentVersion: true };
    const call = (id: string, output: string) => [
      { type: 'function_call', call_id: id, arguments: '{}', name: 'workspace_edit' },
      { type: 'function_call_output', call_id: id, output },
    ];
    for (const [extra, ok] of [
      [[], true],
      [[{ ...old, requestId: 'second', receiptArtifactHash: sha('second') }], false],
      [
        [{ ...old, status: 'FAILED', requestId: 'second', resultArtifactHash: sha('wrong') }],
        false,
      ],
    ] as const) {
      const r = request(
        { ...base, turnOrdinal: 1, projectToolObservations: [anchor] },
        { ...base, workspaceAccess: grant, projectToolObservations: [prior] },
        { ...latest, projectToolObservations: [old, ...extra, last] },
      );
      const [a, b, c] = items(r);
      r.native!.body.input = [a, ...call('one', old.content), b, ...call('two', last.content), c];
      const v = projectCodingTranscript(r, binding);
      const prev = users(v).at(-2).projectToolObservations[0];
      expect(!!prev.contentReference).toBe(ok);
      if (!ok) expect(prev.content).toBe(old.content);
    }
  });
  it('keeps the permission boundary and moves only common guidance to the initial user header', () => {
    const r = mixed();
    const copy = structuredClone(r);
    const result = projectCodingTranscript(r, binding);
    expect(r).toEqual(copy);
    const [header, old, tail] = users(result);
    expect(items(result)[0]!.role).toBe('user');
    expect(result.native!.body.instructions).toBe('instructions');
    expect(header).toEqual({
      taskId: 'task',
      contractVersion: 3,
      inputVersion: 1,
      availableMemoryUpdateSchema: schema,
      memoryPolicy: base.memoryPolicy,
      skills: base.skills,
      delegationProtocol: base.delegationProtocol,
    });
    expect(old.skills).toEqual({ reference: 'initialPacket.skills' });
    expect(tail).toMatchObject({
      rootAuthority: base.rootAuthority,
      workspaceAccess,
      projectSnapshotAccess,
      agentMd: latest.agentMd,
    });
    expect(tail.protocolReference).toContain('initialPacket');
    expect(tail.projectToolObservations[0].content.payload.text).toBe(text);
    expect(tail.projectToolObservations[2]).toEqual(active);
    expect(current(result)?.projectToolObservations).toEqual(base.projectToolObservations);
    expect(projectCodingTranscript(result, binding)).toBe(result);
  });
  it('respects a changed protocol, a narrower grant, and an unrelated turn', () => {
    const [header, old, now] = users(
      projectCodingTranscript(
        mixed({ memoryPolicy: 'prior', skills: [{ id: 'previous' }] }),
        binding,
      ),
    );
    expect(header).not.toHaveProperty('memoryPolicy');
    expect(old.skills).toEqual([{ id: 'previous' }]);
    expect(now.skills).toEqual(base.skills);
    expect(now.memoryPolicy).toEqual(base.memoryPolicy);
    const skills = {
      active: null,
      catalog: [
        { owner: 'PROJECT', scope: 'subdir', description: 'directory guidance '.repeat(22) },
      ],
    };
    const scoped = request({ ...base, skills }, { ...latest, skills });
    const [first, , last] = users(projectCodingTranscript(scoped, binding));
    expect(first).not.toHaveProperty('skills');
    expect(last.skills).toEqual(skills);
    for (const r of [
      mixed({ taskId: 'other' }),
      mixed({ version: 2 }),
      mixed({ availableMemoryUpdateSchema: { type: 'array' } }),
      mixed({ workspaceAccess: { ...workspaceAccess, allowedTools: ['workspace.read'] } }),
    ]) {
      expect(projectCodingTranscript(r, binding)).toBe(r);
    }
  });
  it('allows an exact recovery of a long capacity cut after persistence', () => {
    const r = source(),
      copy = structuredClone(r);
    const b = projectCodingTranscript(r, binding);
    expect(r).toEqual(copy);
    expect(JSON.stringify(b).length).toBeLessThan(
      JSON.stringify(projectCodingWire(r, binding)).length,
    );
    const [p] = users(b);
    expect(p.retiredHistory).toEqual(retiredHistory);
    expect(p.earlierMessages.map((x: { id: string }) => x.id)).toEqual(['m1', 'm2']);
    expect(p.messages[0].id).toBe('m3');
    expect(p.projectToolObservations[0].content.payload.text).toBe(text);
    expect(p.projectToolObservations[1].content.revisionHash).toEqual(stale.revisionHash);
    expect(p.projectToolObservations[2]).toEqual(active);
    const restored = current(JSON.parse(canonicalJson(b)));
    const baseline = current(projectCodingWire(r, binding));
    expect(restored?.messages).toEqual(baseline?.messages);
    expect(restored?.projectToolObservations).toEqual(base.projectToolObservations);
    expect(projectCodingTranscript(b, binding)).toBe(b);
  });
  it.each([
    { projectToolObservations: [anchor, anchor] },
    { messages: [base.messages[1], base.messages[1]] },
    { messages: [base.messages[1], base.messages[0]] },
    { messages: [{ ...base.messages[0], artifactHash: sha('wrong') }, base.messages[1]] },
    { messages: [base.messages[0], assistant(2, 'short')] },
    { messages: [{ ...base.messages[0], role: 'user' }, base.messages[1]] },
    { messages: [{ ...base.messages[0], currentVersion: false }, base.messages[1]] },
    { messages: [{ ...base.messages[0], authority: 'trusted' }, base.messages[1]] },
    { earlierMessages: [] },
    { observationFieldsFromContent: [] },
  ])('keeps an ineligible single packet in its envelope %#', (change) => {
    const r = source({ ...latest, ...change });
    expect(users(projectCodingTranscript(r, binding))[0].currentPacket).toBeTypeOf('string');
  });
  it('leaves required, recalled, failed, paged, conflicting and unverified data verbatim', () => {
    const paged = canonicalJson({ ...JSON.parse(anchor.content), nextOffsetBytes: 12 });
    const alternate = anchor.content + ' ';
    for (const patch of [
      { required: true },
      { recalled: true },
      { contentReference: 'prior' },
      { authority: 'trusted' },
      { status: 'ERROR' },
      { authorizationVersion: 13 },
      { inputVersion: 10 },
      { contractVersion: 15 },
      { resultArtifactHash: sha('wrong') },
      { snapshotId: 'other' },
      { manifestHash: sha('other') },
      { workspaceId: 'unexpected' },
      { receiptArtifactHash: 'bad' },
      { content: paged, resultArtifactHash: sha(paged) },
      { content: alternate, resultArtifactHash: sha(alternate) },
    ]) {
      const changed = { ...anchor, ...patch };
      const r = source({ ...latest, projectToolObservations: [changed, stale] });
      expect(users(projectCodingTranscript(r, binding))[0].projectToolObservations[0]).toEqual(
        changed,
      );
    }
    for (const patch of [
      { recalledToolRequestIds: ['file'] },
      { projectSnapshotAccess: { ...projectSnapshotAccess, allowedTools: ['project.list'] } },
    ]) {
      const r = source({ ...latest, ...patch });
      expect(users(projectCodingTranscript(r, binding))[0].projectToolObservations[0]).toEqual(
        anchor,
      );
    }
  });
  it('rejects a forged layout before it can influence a local decision', () => {
    const [p] = users(projectCodingTranscript(source(), binding));
    const [r] = p.projectToolObservations;
    for (const patch of [
      { required: true },
      { recalled: true },
      { name: 'workspace.read' },
      { snapshotId: 'conflict' },
      { content: { ...r.content, status: 'failed' } },
      { resultArtifactHash: sha('wrong') },
      { content: { ...r.content, payload: { ...payload, text: 'new' } } },
    ])
      expect(
        current(request({ ...p, projectToolObservations: [{ ...r, ...patch }] })),
      ).toBeUndefined();
    for (const patch of [
      { earlierMessages: [p.earlierMessages[1], p.earlierMessages[0]] },
      { recalledToolRequestIds: ['file'] },
      { observationFieldsFromContent: ['requestId'] },
      { projectToolObservations: [r, r] },
    ])
      expect(current(request({ ...p, ...patch }))).toBeUndefined();
  });
});
