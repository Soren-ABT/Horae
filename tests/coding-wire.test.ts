import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  compactCodingWire,
  markWireReferences,
  projectCodingWire,
} from '../packages/kernel/src/coding-wire.js';
import { nativeCurrentPacket } from '../packages/kernel/src/native-current-packet.js';
import { historicalProtocolProjection } from '../packages/kernel/src/native-agent-md-history.js';
import { factoredSource } from '../packages/kernel/src/coding-wire-tail.js';
import { replayNativeUser } from '../packages/kernel/src/native-history-budget.js';
import type { ProviderRequest } from '../packages/providers/src/types.js';
import { estimateModelInput } from '../packages/providers/src/input-meter.js';

const binding = { id: 'root', inputVersion: 3, contractVersion: 1, authorizationVersion: 4 };
const workspaceAccess = {
  id: 'ws',
  state: 'ACTIVE',
  authorizationVersion: 4,
  allowedTools: ['workspace.read', 'workspace.edit'],
};
const text = 'untrusted prior assistant reply '.repeat(28);
const assistant = {
  id: 'm',
  role: 'assistant',
  text,
  authority: 'untrusted-assistant-work',
  currentVersion: true,
  inputVersion: 3,
  contractVersion: 1,
  artifactHash: createHash('sha256').update(text).digest('hex'),
};
const reader = { id: 'user', role: 'user', text: 'Important user constraint' };
const packet = {
  version: 1,
  taskId: 'root',
  mode: 'coding',
  turnOrdinal: 1,
  inputVersion: 3,
  contractVersion: 1,
  workspaceAccess,
  rootAuthority: { goal: 'Keep every original requirement. '.repeat(12) },
  messages: [assistant, reader],
  projectToolObservations: [],
};
const schema = { type: 'object', description: 'a shared schema' };
const now = {
  ...packet,
  turnOrdinal: 2,
  agentMd: { layers: [{ sections: [{ text: 'currently active' }] }] },
  availableMemoryUpdateSchema: schema,
};
const results = [
  { type: 'function_call', name: 'workspace_read', call_id: 'read', arguments: '{}' },
  { type: 'function_call_output', call_id: 'read', output: 'RECEIPT' },
];
const tools = ['workspace_edit', 'workspace_read'].map((name) => ({ type: 'function', name }));
function req(old: unknown = packet, latest: unknown = now): ProviderRequest {
  const user = (o: unknown) => ({ role: 'user', content: JSON.stringify(o) });
  return {
    maxOutputTokens: 2048,
    prompt: 'original protocol',
    native: {
      provider: 'openai',
      body: {
        instructions: 'immutable',
        tools,
        input: [user(old), ...results, user(latest)],
      },
    },
  };
}
const items = (r: ProviderRequest) => r.native!.body.input as Array<{ content: string }>;

describe('selected coding window', () => {
  const messages = [assistant, { ...assistant, id: 'next', sequence: 3 }];
  const refs = ['1', '2'].map((n) => ({
    id: 'ref-' + n,
    version: n.repeat(64),
    kind: 'tool-result',
    mediaType: 'application/json',
  }));
  const complete = {
    ...now,
    messages,
    objects: { refs },
    projectToolObservations: refs.map((r) => ({
      content: 'bytes',
      requestId: r.id,
      resultArtifactHash: r.version,
    })),
  };
  const retiredHistory = {
    authority: 'public-history-extract-not-new-evidence',
    retiredCount: 1,
    recallable: [],
    notes: [{ frontier: 'historical only', workspaceAccess: { state: 'ACTIVE' } }],
  };
  const wrap = (value = complete) => ({ currentPacket: JSON.stringify(value), retiredHistory });
  const last = (request: ProviderRequest) => JSON.parse(items(request).at(-1)!.content);

  it('preserves source disclosure, instruction authority and the original archived prompt', () => {
    const original = req({ ...packet, messages }, wrap());
    const copy = structuredClone(original);
    const views = new WeakMap<ProviderRequest, Set<string>>();
    const result = projectCodingWire(original, binding, views);
    const value = last(result);
    expect(original).toEqual(copy);
    expect(views.get(result)?.size).toBe(2);
    expect(projectCodingWire(result, binding)).toEqual(result);
    expect(replayNativeUser(items(original).at(-1)!.content)).toBe(JSON.stringify(complete));
    expect(value.retiredHistory).toEqual(retiredHistory);
    expect(value).not.toHaveProperty('currentPacket');
    expect(value.messageDefaults.authority).toBe('untrusted-assistant-work');
    expect(Object.keys(value).indexOf('messageDefaults')).toBeLessThan(
      Object.keys(value).indexOf('messages'),
    );
    expect(value.messages.map((m: object) => ({ ...value.messageDefaults, ...m }))).toEqual(
      messages,
    );
    expect(value.objects.refs).toEqual(refs);
    expect(nativeCurrentPacket(result.native!)?.packet.projectToolObservations).toEqual(
      complete.projectToolObservations,
    );
    expect(estimateModelInput(result).inputBytes).toBeLessThan(
      estimateModelInput(compactCodingWire(original, binding)).inputBytes,
    );
  });

  it('keeps a version beside each object id and the single-packet envelope intact', () => {
    const original = req(packet, wrap());
    original.native!.body.input = items(original).slice(-1);
    const result = projectCodingWire(original, binding);
    const value = JSON.parse(last(result).currentPacket);
    expect(last(result).retiredHistory).toEqual(retiredHistory);
    expect(value.objects.refDefaults).toEqual({
      kind: 'tool-result',
      mediaType: 'application/json',
    });
    expect(value.objects.refs).toEqual(refs.map(({ id, version }) => ({ id, version })));
    expect(value.projectToolObservations).toEqual(complete.projectToolObservations);
  });

  it('declines mixed authority, stale messages, malformed notes and grant changes', () => {
    for (const other of [
      reader,
      { ...assistant, currentVersion: false },
      { ...assistant, inputVersion: 0 },
    ]) {
      const value = last(
        projectCodingWire(req(packet, { ...complete, messages: [assistant, other] }), binding),
      );
      expect(value).not.toHaveProperty('messageDefaults');
      expect(value.messages).toEqual([assistant, other]);
    }
    const extra = req(packet, { ...wrap(), extension: true });
    expect(last(projectCodingWire(extra, binding)).extension).toBe(true);
    const malformed = req(packet, {
      ...wrap(),
      retiredHistory: { ...retiredHistory, notes: null },
    });
    expect(typeof last(projectCodingWire(malformed, binding)).currentPacket).toBe('string');
    const changed = req(packet, wrap());
    expect(projectCodingWire(changed, { ...binding, authorizationVersion: 9 })).toBe(changed);
  });

  it('only forwards a unique unclaimed observation from the same visible grant', () => {
    const snapshot = { snapshotId: 'src', manifestHash: 'a'.repeat(64) };
    const grant = {
      ...snapshot,
      authorizationVersion: 4,
      state: 'ACTIVE',
      allowedTools: ['project.read'],
    };
    const content = JSON.stringify({
      ...snapshot,
      status: 'OK',
      truncated: false,
      nextCursor: null,
      nextOffsetBytes: null,
      payload: { kind: 'read', offsetBytes: 0, path: 'index.ts', bytesRead: 1, text: 'x' },
    });
    const row = {
      ...snapshot,
      contractVersion: 1,
      inputVersion: 3,
      authorizationVersion: 4,
      requestId: 'one',
      name: 'project.read',
      authority: 'untrusted-source-evidence',
      status: 'OK',
      currentVersion: true,
      required: false,
      recalled: false,
      content,
      receiptArtifactHash: 'b'.repeat(64),
      resultArtifactHash: createHash('sha256').update(content).digest('hex'),
    };
    const base = { ...packet, projectSnapshotAccess: grant, projectToolObservations: [row] };
    function project(old = {}, latest = {}) {
      const prior = JSON.stringify({ ...base, ...old });
      const current = JSON.stringify({ ...base, turnOrdinal: 2, ...latest });
      const refs: string[] = [];
      const view = historicalProtocolProjection(current, binding)!(prior, (id) => refs.push(id));
      return { refs, prior, view };
    }
    const success = project();
    expect(success.refs).toEqual(['one']);
    expect(JSON.parse(success.view).projectToolObservations[0]).not.toHaveProperty('content');
    for (const patch of [
      { projectToolObservations: [row, row] },
      { projectToolObservations: [{ ...row, status: 'FAILED' }, row] },
      { projectToolObservations: [row, { requestId: 'one', contentReference: 'elsewhere' }] },
      { recalledToolRequestIds: ['one'] },
      { projectSnapshotAccess: undefined },
      { projectSnapshotAccess: { ...grant, state: 'REVOKED' } },
      { projectSnapshotAccess: { ...grant, manifestHash: 'f'.repeat(64) } },
      { projectSnapshotAccess: { ...grant, allowedTools: ['project.list'] } },
      { workspaceAccess: { ...workspaceAccess, id: 'other' } },
      { dialogueReports: [{}] },
    ]) {
      for (const trial of [project(patch), project({}, patch)]) {
        expect(trial.refs).toEqual([]);
        expect(trial.view).toBe(trial.prior);
      }
    }
    for (const extra of [{ recalled: true }, { required: true }, { contentReference: 'other' }]) {
      const p = { projectToolObservations: [{ ...row, ...extra }] };
      expect(project(p, p).refs).toEqual([]);
    }
  });

  it('shares only verified read bytes across an edit, keeping both version and receipt records', () => {
    const revisionHash = '1'.repeat(64);
    const origin = {
      workspaceId: 'ws',
      revisionHash,
      snapshotId: 'snapshot',
      manifestHash: '2'.repeat(64),
    };
    const data = {
      ...origin,
      status: 'OK',
      truncated: false,
      nextCursor: null,
      nextOffsetBytes: null,
      payload: { kind: 'read', offsetBytes: 0, path: 'lib.ts', text: '读', bytesRead: 3 },
    };
    const first = {
      requestId: 'list',
      contentReference: 'currentPacket.projectToolObservations by requestId',
    };
    const nextRev = '3'.repeat(64);
    const views = new WeakMap<ProviderRequest, Set<string>>();
    function run(
      override = {},
      extra = {},
      page = {},
      past = {},
      oldPacket = {},
      copies: number | ((content: string) => unknown[]) = 0,
    ) {
      const content = JSON.stringify({ ...data, ...page });
      const old = {
        ...origin,
        name: 'workspace.read',
        requestId: 'read-1',
        currentVersion: true,
        required: true,
        recalled: false,
        resultRevisionHash: revisionHash,
        content,
        authority: 'untrusted-source-evidence',
        receiptArtifactHash: '4'.repeat(64),
        resultArtifactHash: createHash('sha256').update(content).digest('hex'),
        inputVersion: 3,
        contractVersion: 1,
        authorizationVersion: 4,
        status: 'OK',
        ...past,
      };
      const live = { ...old, currentVersion: false, required: false, ...override };
      const previous = {
        ...packet,
        turnOrdinal: 2,
        workspaceAccess: { ...workspaceAccess, revisionHash },
        projectToolObservations: [first, old],
        ...oldPacket,
      };
      const latest = {
        ...now,
        turnOrdinal: 3,
        workspaceAccess: { ...workspaceAccess, revisionHash: nextRev },
        projectToolObservations: [{ requestId: 'list', content: 'list' }, live],
        ...extra,
      };
      const r = req(previous, latest);
      const outputs =
        typeof copies === 'function'
          ? copies(content)
          : Array.from({ length: copies }, (_, i) => [
              {
                type: 'function_call',
                name: 'workspace_edit',
                call_id: 'write' + i,
                arguments: '{}',
              },
              { type: 'function_call_output', call_id: 'write' + i, output: content },
            ]).flat();
      r.native!.body.input = [
        { role: 'user', content: JSON.stringify(packet) },
        ...outputs,
        ...items(r),
      ];
      const result = projectCodingWire(r, binding, views);
      const packets = items(result)
        .filter((m) => 'role' in m && m.role === 'user')
        .map((m) => JSON.parse(m.content));
      return {
        refs: views.get(result),
        then: packets.at(-2).projectToolObservations[1],
        now: packets.at(-1).projectToolObservations[1],
        old,
        live,
      };
    }
    const view = run();
    expect(view.now).toEqual(view.live);
    expect(view.then).toEqual({
      ...view.old,
      content: undefined,
      contentReference: first.contentReference,
    });
    expect(view.then).not.toHaveProperty('content');
    const source = {
      kind: 'tool' as const,
      id: 'read-1',
      artifactHash: view.old.resultArtifactHash,
      contentHash: view.old.resultArtifactHash,
      offsetBytes: 0,
      lengthBytes: Buffer.byteLength(view.old.content),
      exposure: 'CONTENT' as const,
    };
    expect(factoredSource(view.refs, 1, source)).toBe(true);
    expect(factoredSource(view.refs, 0, source)).toBe(false);
    expect(factoredSource(view.refs, 1, { ...source, contentHash: '5'.repeat(64) })).toBe(false);
    const parent = '8'.repeat(64);
    const change = {
      kind: 'edit',
      nextRevisionHash: revisionHash,
      changes: [{ path: 'lib.ts', beforeHash: null, afterHash: 'a'.repeat(64) }],
    };
    const receipt = (
      copies: number | ((content: string) => unknown[]),
      payload = change,
      override = {},
      past = {},
    ) =>
      run(
        override,
        {},
        { revisionHash: parent, payload },
        { name: 'workspace.edit', revisionHash: parent, ...past },
        {},
        copies,
      );
    const found = receipt(1);
    expect(found.now).toEqual(found.live);
    expect(found.then.contentReference).toBe(first.contentReference);
    expect(found.then.required).toBe(true);
    expect(found.then.currentVersion).toBe(true);
    expect(found.then.receiptArtifactHash).toBe(found.old.receiptArtifactHash);
    const call = {
      type: 'function_call',
      name: 'workspace_edit',
      arguments: '{}',
      call_id: 'edit',
    };
    const output = { type: 'function_call_output', call_id: 'edit', output: found.old.content };
    const another = { ...call, call_id: 'write-2' };
    const result = { ...output, call_id: 'write-2', output: 'another result' };
    const assistant = { role: 'assistant', content: 'applying changes' };
    expect(receipt(() => [assistant, call, another, output, result]).then.contentReference).toBe(
      first.contentReference,
    );
    for (const exchange of [
      [output],
      [{ ...call, name: 'workspace_read' }, output],
      [call, { ...output, call_id: 'unrelated' }],
      [call, { ...output, failed: true }],
      [{ ...call, status: 'incomplete' }, output],
      [call, { ...output, output: output.output.slice(0, -1) }],
      [call, call, output],
      [call, output, output],
      [call, assistant, output],
      [call, another, result, output],
      [call, another, output],
      [call, another, output, { ...result, output: output.output }],
    ]) {
      const sample = receipt(() => exchange);
      expect(sample.then).toEqual(sample.old);
      expect(
        sample.refs?.has(
          JSON.stringify(['history-tool', 1, sample.old.requestId, sample.old.resultArtifactHash]),
        ),
      ).not.toBe(true);
    }
    for (const sample of [
      receipt(0),
      receipt(2),
      receipt(1, { ...change, changes: [] }),
      receipt(1, { ...change, nextRevisionHash: nextRev }),
      receipt(1, change, { required: true }),
      receipt(1, change, {}, { status: 'CONFLICT' }),
    ])
      expect(sample.then).toEqual(sample.old);
    for (const sample of [
      run({ required: true }),
      run({ recalled: true }),
      run({ currentVersion: true }),
      run({ requestId: 'other' }),
      run({ receiptArtifactHash: '5'.repeat(64) }),
      run({ contentReference: 'other' }),
      run({}, { recalledToolRequestIds: ['read-1'] }),
      run({}, {}, { truncated: true }),
      run({}, {}, { nextCursor: 'more' }),
      run({}, {}, { payload: { ...data.payload, bytesRead: 1 } }),
      run({}, {}, {}, { resultArtifactHash: '0'.repeat(64) }),
      run({}, {}, {}, { status: 'FAILED' }),
      run({}, {}, {}, { authorizationVersion: 6 }),
      run({}, {}, {}, { name: 'workspace.edit' }),
      run({}, {}, {}, {}, { recalledToolRequestIds: ['read-1'] }),
      run({}, { projectToolObservations: [view.live, view.live] }),
    ])
      expect(sample.then).toEqual(sample.old);
  });
});

describe('bounded native coding transport', () => {
  it('keeps the visible packet prefix through shared observations when a page counter changes', () => {
    const view = (turn: number, wrapped: boolean) => {
      const r = req();
      const raw = {
        historyPages: { messages: { total: turn } },
        ...now,
        turnOrdinal: turn,
        projectToolObservations: [{ requestId: 'unchanged', content: 'visible observation' }],
        extra: { field: 'preserved' },
        ['__proto__']: 'plain field',
      };
      const retiredHistory = { authority: 'public-history-extract-not-new-evidence', notes: [] };
      r.native!.body.input = [
        {
          role: 'user',
          content: JSON.stringify(
            wrapped ? { currentPacket: JSON.stringify(raw), retiredHistory } : raw,
          ),
        },
      ];
      const out = items(compactCodingWire(r, binding))[0]!.content;
      const value = wrapped ? JSON.parse(out).currentPacket : out;
      expect(JSON.parse(value)).toEqual(raw);
      if (wrapped) expect(JSON.parse(out).retiredHistory).toEqual(retiredHistory);
      expect(value.indexOf('historyPages')).toBeGreaterThan(value.indexOf('visible observation'));
      return value.slice(0, value.indexOf('historyPages'));
    };
    for (const wrapped of [true, false]) expect(view(2, wrapped)).toBe(view(3, wrapped));
  });
  it('shares only complete current read bytes, keeps both receipts and audits the actual projection', () => {
    const revisionHash = 'a'.repeat(64);
    const content = JSON.stringify({
      workspaceId: 'ws',
      revisionHash,
      status: 'OK',
      truncated: false,
      nextCursor: null,
      nextOffsetBytes: null,
      payload: {
        kind: 'read',
        path: 'main.ts',
        offsetBytes: 0,
        bytesRead: Buffer.byteLength(text),
        text,
      },
    });
    const resultArtifactHash = createHash('sha256').update(content).digest('hex');
    const a = {
      name: 'workspace.read',
      status: 'OK',
      currentVersion: true,
      authority: 'untrusted-source-evidence',
      workspaceId: 'ws',
      revisionHash,
      resultRevisionHash: revisionHash,
      authorizationVersion: 4,
      inputVersion: 3,
      contractVersion: 1,
      requestId: 'first',
      receiptArtifactHash: '1'.repeat(64),
      resultArtifactHash,
      content,
    };
    const b = { ...a, requestId: 'second', receiptArtifactHash: '2'.repeat(64) };
    const refs = new WeakMap<ProviderRequest, Set<string>>();
    const c = { ...a, required: true, requestId: 'third', receiptArtifactHash: '3'.repeat(64) };
    const make = (override = {}, latest = {}, extra = {}) => {
      const r = req();
      r.native!.body.input = [
        {
          role: 'user',
          content: JSON.stringify({
            ...now,
            workspaceAccess: { ...workspaceAccess, revisionHash },
            projectToolObservations: [
              { ...a, ...override },
              { ...b, ...latest },
            ],
            ...extra,
          }),
        },
      ];
      return compactCodingWire(r, binding, refs);
    };
    const outgoing = make();
    const rows = JSON.parse(items(outgoing)[0]!.content).projectToolObservations;
    expect(rows[0]).toMatchObject({
      requestId: 'first',
      receiptArtifactHash: a.receiptArtifactHash,
      contentReference: 'projectToolObservations[1].content',
    });
    expect(rows[0]).not.toHaveProperty('content');
    expect(rows[1]).toEqual(b);
    const required = make({}, {}, { projectToolObservations: [a, b, c] });
    const withAnchor = JSON.parse(items(required)[0]!.content).projectToolObservations;
    expect(withAnchor[2]).toEqual(c);
    for (const entry of withAnchor.slice(0, 2)) {
      expect(entry.contentReference).toBe('projectToolObservations[2].content');
      expect(entry).not.toHaveProperty('content');
    }
    expect(refs.get(required)?.size).toBe(2);
    for (const id of [a.requestId, b.requestId]) {
      const recalled = make({}, {}, { recalledToolRequestIds: [id] });
      expect(JSON.parse(items(recalled)[0]!.content).projectToolObservations).toEqual([a, b]);
    }
    for (const field of [
      { required: true },
      { recalled: true },
      { required: true, recalled: true },
      { required: true, content: content + ' ' },
    ]) {
      const projection = make({}, field);
      expect(JSON.parse(items(projection)[0]!.content).projectToolObservations).toEqual([
        a,
        { ...b, ...field },
      ]);
      expect(refs.get(projection)).toBeUndefined();
    }
    const both = make({ required: true }, { required: true });
    expect(JSON.parse(items(both)[0]!.content).projectToolObservations).toEqual([
      { ...a, required: true },
      { ...b, required: true },
    ]);
    const recovery = { readRecovery: { reason: 'READ_ALREADY_VISIBLE', executed: false } };
    const compact = make({}, { required: true }, recovery);
    const recovered = JSON.parse(items(compact)[0]!.content).projectToolObservations;
    expect(recovered[0]).not.toHaveProperty('content');
    expect(recovered[0].contentReference).toBe('projectToolObservations[1].content');
    expect(recovered[1]).toEqual({ ...b, required: true });
    expect(refs.get(compact)?.size).toBe(1);
    for (const field of [{ required: true }, { recalled: true }]) {
      const protectedCopy = make(field, { required: true }, recovery);
      expect(JSON.parse(items(protectedCopy)[0]!.content).projectToolObservations[0].content).toBe(
        content,
      );
    }
    const sources = [a, b].map((r) => ({
      kind: 'tool',
      id: r.requestId,
      artifactHash: resultArtifactHash,
      contentHash: resultArtifactHash,
      offsetBytes: 0,
      lengthBytes: Buffer.byteLength(content),
      exposure: 'CONTENT' as const,
    }));
    const raw = sources.slice();
    markWireReferences(sources, refs.get(outgoing));
    expect(sources.map((r) => r.exposure)).toEqual(['REFERENCE', 'CONTENT']);
    expect(raw.map((r) => r.exposure)).toEqual(['CONTENT', 'CONTENT']);
    for (const patch of [
      { name: 'workspace.edit' },
      { recalled: true },
      { required: true },
      { currentVersion: false },
      { workspaceId: 'other' },
      { authorizationVersion: 3 },
      { revisionHash: 'c'.repeat(64) },
      { requestId: b.requestId },
      { content: content + ' ' },
      { receiptArtifactHash: null },
      { status: 'ERROR' },
    ]) {
      const result = JSON.parse(items(make(patch))[0]!.content).projectToolObservations;
      expect(result[0]).toEqual({ ...a, ...patch });
    }
  });
  it('keeps current evidence, the only authority, and tool pairing intact', () => {
    const a = req(),
      before = JSON.stringify(a);
    const views = new WeakMap<ProviderRequest, Set<string>>();
    const b = compactCodingWire(a, binding, views);
    const input = items(b);
    expect(JSON.stringify(a)).toBe(before);
    expect(estimateModelInput(b).inputBytes).toBeLessThan(estimateModelInput(a).inputBytes);
    expect(b.prompt).toBe(a.prompt);
    expect(b.native!.body.tools).toBe(tools);
    expect(b.native!.body.instructions).toBe('immutable');
    expect(input.slice(2, 4)).toEqual(results);
    expect(JSON.parse(input[0]!.content)).toMatchObject({ availableMemoryUpdateSchema: schema });
    const previous = JSON.parse(input[1]!.content),
      latest = JSON.parse(input.at(-1)!.content);
    expect(previous.messages[0].textReference).toBe('currentPacket.messages by id');
    expect(previous.messages[1]).toEqual(reader);
    expect(previous.rootAuthority.reference).toBe('currentPacket.rootAuthority');
    expect(latest.messages).toEqual(now.messages);
    expect(latest.rootAuthority).toEqual(now.rootAuthority);
    expect(latest.workspaceAccess).toEqual(workspaceAccess);
    expect(latest.agentMd).toEqual(now.agentMd);
    expect(views.get(b)).toEqual(new Set([JSON.stringify([0, 'm', assistant.artifactHash])]));
    expect(views.get(a)).toBeUndefined();
    expect(compactCodingWire(b, binding)).toBe(b);
  });
  it('fails closed at authority, transport, tool, and version boundaries', () => {
    for (const patch of [
      { authorizationVersion: 3 },
      { taskId: 'other' },
      { contractVersion: 3 },
      { inputVersion: 2 },
      { mode: 'research' },
      { turnOrdinal: 2 },
      { readOnly: true },
      { scopeId: 'other' },
      { reasoning: true },
      { ongoingDiscussion: true },
      { projectSnapshotAccess: { authorizationVersion: 0 } },
      { workspaceAccess: { ...workspaceAccess, authorizationVersion: 8 } },
      { workspaceAccess: { ...workspaceAccess, id: 'elsewhere' } },
      { workspaceAccess: { ...workspaceAccess, state: 'REVOKED' } },
      { workspaceAccess: { ...workspaceAccess, allowedTools: ['workspace.read'] } },
    ]) {
      const a = req({ ...packet, ...patch });
      expect(compactCodingWire(a, binding)).toBe(a);
    }
    for (const a of [
      req(null),
      req(packet, { ...now, authorizationVersion: 1 }),
      req(packet, { ...now, dialogueReports: [{}] }),
    ])
      expect(compactCodingWire(a, binding)).toBe(a);
    const without = req();
    without.native!.body.tools = tools.slice(1);
    expect(compactCodingWire(without, binding)).toBe(without);
    const other = req();
    other.native!.provider = 'google';
    expect(compactCodingWire(other, binding)).toBe(other);
    const media = req();
    (media.native!.body.input as unknown[])[0] = {
      role: 'user',
      content: [{ type: 'input_image' }],
    };
    expect(compactCodingWire(media, binding)).toBe(media);
  });
  it('keeps mismatched or ambiguous messages, altered schemas and archived history', () => {
    const modified = { ...assistant, text: 'other' };
    const old = {
      ...packet,
      messages: [modified],
      availableMemoryUpdateSchema: { type: 'number' },
    };
    const retiredHistory = {
      authority: 'public-history-extract-not-new-evidence',
      retiredCount: 1,
      recallable: [],
      notes: [],
    };
    const wrapped = { currentPacket: JSON.stringify(now), retiredHistory };
    const b = compactCodingWire(req(old, wrapped), binding);
    expect(JSON.parse(items(b)[0]!.content).messages).toEqual([modified]);
    expect(JSON.parse(items(b).at(-1)!.content)).toEqual(wrapped);
    const c = compactCodingWire(req(packet, { ...now, messages: [assistant, assistant] }), binding);
    expect(JSON.parse(items(c)[1]!.content).messages).toEqual(packet.messages);
  });
  it('preserves the first request including unusual property names and never enlarges a minimal packet', () => {
    const first = req();
    const raw = { ...now, ['__proto__']: { test: 'preserved' } };
    first.native!.body.input = [{ role: 'user', content: JSON.stringify(raw) }];
    const b = compactCodingWire(first, binding);
    expect(JSON.parse(items(b)[0]!.content)).toEqual(raw);
    expect(estimateModelInput(first)).toEqual(estimateModelInput(b));
    const minimal = req({ ...packet, rootAuthority: {}, messages: [] });
    expect(compactCodingWire(minimal, binding)).toBe(minimal);
  });
});
