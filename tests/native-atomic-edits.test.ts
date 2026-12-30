import {
  canGroupSiblings,
  disjointEdits,
  proposedSiblingVersion,
  siblingModes,
} from '../packages/kernel/src/coding-chat-siblings.js';
import { receiptTools } from '../packages/kernel/src/coding-chat-receipts.js';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import {
  bindNativeCallGrants,
  nativeToolProposal,
} from '../packages/kernel/src/native-tool-proposal.js';
import {
  mapNativeResults,
  recordNativeCalls,
  refusedBatchKey,
  replayNativeCalls,
} from '../packages/kernel/src/native-call-plan.js';
import { atomicReplacements } from '../packages/kernel/src/native-atomic-edits.js';
import { userToolContextSchema } from '../packages/kernel/src/user-context.js';
import { nativeToolSchemas } from '../packages/kernel/src/tool-registry.js';
import {
  buildNativeConversation,
  type NativeCompletion,
} from '../packages/providers/src/native-conversation.js';

const grants = ['workspace.edit'];
const schema = userToolContextSchema(grants);
const prompt = JSON.stringify({ availableToolCallSchema: schema });
const request = buildNativeConversation({
  provider: 'openai',
  prompt,
  instructions: 'Edit scoped files',
  exchanges: [],
  tools: [...nativeToolSchemas(grants, undefined, schema)],
  maxOutputTokens: 1000,
});
const a = 'a'.repeat(64),
  b = 'b'.repeat(64);
const first = {
  op: 'replace',
  path: 'src/a.ts',
  expectedHash: a,
  oldText: 'old',
  newText: 'updated',
};
const second = { ...first, oldText: 'another', newText: 'other' };
const make = (edits: unknown[], id = 'one', extra = {}) => ({
  id,
  providerId: id,
  name: 'workspace_edit',
  arguments: { expectedRevisionHash: b, edits, ...extra },
});
const original: NativeCompletion = {
  version: 1,
  provider: 'openai',
  items: [],
  toolBatchMode: 'isolated-reads-v2',
  calls: [make([first, second]), make([{ ...first, path: 'docs/b.txt' }], 'two')],
};
it('requires the issued patch variant on both surfaces and keeps old plans unchanged', () => {
  expect(nativeToolProposal(original, prompt, false, grants)?.kind).toBe('progress');
  expect(bindNativeCallGrants(original, request).toolBatchMode).toBe('atomic-replacements-v1');
  for (const narrowed of [
    { ...request, prompt: prompt.replaceAll('"patch"', '"obsolete"') },
    {
      ...request,
      native: JSON.parse(JSON.stringify(request.native).replaceAll('"patch"', '"obsolete"')),
    },
    { ...request, prompt: '{}' },
  ]) {
    const bound = bindNativeCallGrants(original, narrowed);
    expect(bound.toolBatchMode).toBe('isolated-reads-v2');
    expect(nativeToolProposal(bound, narrowed.prompt, false, grants)?.kind).toBe('progress');
  }
});
it.each(['wire', 'prompt'])(
  'drops a stale batch grant when the current %s has no patch',
  (side) => {
    const earlier = bindNativeCallGrants(original, request);
    const narrowed =
      side === 'wire'
        ? {
            ...request,
            native: JSON.parse(JSON.stringify(request.native).replaceAll('"patch"', '"obsolete"')),
          }
        : { ...request, prompt: prompt.replaceAll('"patch"', '"obsolete"') };
    const rebound = bindNativeCallGrants(earlier, narrowed);
    expect(rebound.toolBatchMode).not.toBe('atomic-replacements-v1');
    expect(nativeToolProposal(rebound, narrowed.prompt, false, grants)?.kind).toBe('progress');
    expect(earlier.toolBatchMode).toBe('atomic-replacements-v1');
  },
);
it('requires an exact common base, supported shape, no aliases and bounded operations', () => {
  const good = make([first, second]);
  for (const calls of [
    [{ ...good, notDeclared: true as const }],
    [make([first, { ...second, expectedHash: b }])],
    [make([first, second, { ...second, path: 'SRC/A.ts' }])],
    [good, make([first], 'two', { expectedRevisionHash: a })],
    [make([first, second], 'one', { coordination: {} })],
    [make([first, second], 'one', { knowledgeTarget: null })],
    [make([first, second, { op: 'delete', expectedHash: b, path: 'b.txt' }])],
    [make([first, { ...second, path: '../outside' }])],
    [make(Array(17).fill(first))],
    [
      make(
        Array.from({ length: 16 }, (_, n) => ({
          ...first,
          oldText: 'key' + n,
          newText: 'a'.repeat(4000),
        })),
      ),
    ],
    [make([first, { ...second, newText: 'x'.repeat(65536) }])],
    [make([first, { ...second, unknown: 'invalid' }])],
  ])
    expect(atomicReplacements(calls)).toBeUndefined();
});
it('seals every original id, argument and transaction hash, and refuses plan substitution', () => {
  const bound = bindNativeCallGrants(original, request);
  const proposal = nativeToolProposal(bound, prompt, false, grants)!;
  const saved = recordNativeCalls(bound, proposal, 'op', grants);
  const plan = JSON.parse(JSON.stringify(saved.callPlan));
  expect(plan.version).toBe(2);
  expect(
    replayNativeCalls(plan, bound, 'op')?.map((e) => ('batchIndex' in e ? e.batchIndex : -1)),
  ).toEqual([0, 0]);
  const tampered = { ...bound, calls: [make([second, first]), bound.calls[1]!] };
  expect(() => replayNativeCalls(plan, tampered, 'op')).toThrow();
  expect(() => recordNativeCalls(tampered, proposal, 'op', grants)).toThrow();
  expect(() => replayNativeCalls(plan, original, 'op')).toThrow();
  plan.entries[1].batchIndex = 1;
  expect(() => replayNativeCalls(plan, bound, 'op')).toThrow();
});
it.each(['transaction', 'source', 'permission', 'alias', 'version'])(
  'requires the recorded transaction to match the v2 transformation after %s substitution',
  (field) => {
    const bound = bindNativeCallGrants(original, request);
    const proposal = nativeToolProposal(bound, prompt, false, grants)!;
    const saved = recordNativeCalls(bound, proposal, 'op', grants);
    const plan = structuredClone(saved.callPlan!);
    if (plan.version !== 2) throw new Error('missing plan');
    const replay = structuredClone(bound);
    if (field === 'transaction') {
      plan.transactionHash = b;
      for (const entry of plan.entries) if ('argsHash' in entry) entry.argsHash = b;
    } else if (field === 'version') {
      const downgraded = {
        version: 1 as const,
        operationId: 'op',
        entries: plan.entries.slice(0, 1),
      };
      replay.calls.splice(1);
      expect(() => replayNativeCalls(downgraded, replay, 'op')).toThrow();
      return;
    } else {
      if (field === 'source') replay.calls[0] = make([{ ...first, newText: 'changed' }, second]);
      if (field === 'permission') replay.calls[0]!.notDeclared = true;
      if (field === 'alias') {
        replay.calls[1]!.id = replay.calls[0]!.id;
        plan.entries[1]!.callId = replay.calls[0]!.id;
      }
      plan.sourceHash = createHash('sha256').update(canonicalJson(replay.calls)).digest('hex');
    }
    expect(() => replayNativeCalls(plan, replay, 'op')).toThrow();
  },
);
it.each([
  ['different.txt', 'REVIEW_SEPARATELY'],
  ['src/A.ts', 'REVIEW_DEPENDENCIES'],
])('only proposes manual recovery of a rejected sibling at %s', (path, retry) => {
  const invalid = { op: 'write', path: first.path, expectedHash: a, content: 'target' };
  const group = {
    ...original,
    calls: [make([invalid, invalid]), make([{ ...first, path }], 'second')],
  };
  const bound = bindNativeCallGrants(group, request);
  const proposal = nativeToolProposal(bound, prompt, false, grants);
  expect(proposal?.kind).toBe('progress');
  const plan = recordNativeCalls(bound, proposal, 'op', grants).callPlan!;
  const response = plan.entries.map((e) => ('rejection' in e ? JSON.parse(e.rejection) : null));
  expect(response[0].status).toBe('INVALID_ARGUMENTS');
  expect(response[1]).toMatchObject({
    status: 'BATCH_ABORTED',
    executed: false,
    retry,
    wireIndex: 1,
  });
});

it.each(['OK', 'CONFLICT', 'CANCELLED'])(
  'reads one verified atomic transaction once and preserves every %s output',
  (status) => {
    const bound = bindNativeCallGrants(original, request);
    const proposal = nativeToolProposal(bound, prompt, false, grants);
    const saved = recordNativeCalls(bound, proposal, 'op', grants);
    const entries = replayNativeCalls(saved.callPlan, bound, 'op');
    const pointers: Record<string, string> = Object.create(null);
    const loaded: number[] = [];
    const content = JSON.stringify({ status });
    const replies = mapNativeResults(bound.calls, entries, pointers, (call, index) => {
      loaded.push(index);
      if (status !== 'CANCELLED') pointers[call.id] = b;
      return { callId: call.id, content, failed: status !== 'OK' };
    });
    expect(loaded).toEqual([0]);
    expect(replies).toEqual(
      ['one', 'two'].map((callId) => ({ callId, content, failed: status !== 'OK' })),
    );
    expect(pointers).toEqual(status === 'CANCELLED' ? {} : { one: b, two: b });
    expect(replies[0]).not.toBe(replies[1]);
  },
);
it('never infers a shared result from equal legacy or refused calls, output bytes or pointers', () => {
  const refused = recordNativeCalls(
    original,
    nativeToolProposal(original, prompt, false, grants),
    'op',
    grants,
  );
  for (const plan of [undefined, refused.callPlan]) {
    const pointers: Record<string, string> = Object.create(null);
    const loaded: number[] = [];
    const entries = replayNativeCalls(plan, original, 'op');
    const results = mapNativeResults(original.calls, entries, pointers, (call, index) => {
      loaded.push(index);
      if (!plan) pointers[call.id] = a;
      return { callId: call.id, content: 'same', failed: true };
    });
    expect(loaded).toEqual([0, 1]);
    expect(results.map((x) => x.callId)).toEqual(['one', 'two']);
  }
});

it.each([3, 4] as const)(
  'requires current full grants and same-head whole-file evidence for V%i',
  (version) => {
    const patch = {
      op: 'patch',
      path: 'b.ts',
      expectedHash: a,
      hunks: [
        { oldText: first.oldText, newText: first.newText },
        { oldText: second.oldText, newText: second.newText },
      ],
    };
    const ops = [
      make([{ op: 'write', path: 'a.ts', content: 'changed', expectedHash: a }]),
      make([version === 4 ? patch : { ...first, path: 'b.ts' }], 'two'),
    ];
    const items = ops.map((c) => ({
      type: 'function_call',
      name: c.name,
      call_id: c.id,
      arguments: JSON.stringify(c.arguments),
    }));
    const c = { ...original, calls: ops, items };
    const names = ['workspace.edit', 'workspace.read'];
    const tools = nativeToolSchemas(names);
    const issued = {
      packet: {
        workspaceAccess: { partial: false, revisionHash: b },
        availableToolCallSchema: userToolContextSchema(names),
      },
      fullRevision: false,
      pins: new Map(),
      summarized: new Set<number>(),
      payloads: new Set<number>(),
      atHead: new Map([
        ['a.ts', a],
        ['b.ts', a],
      ]),
    };
    const wire = buildNativeConversation({
      provider: 'openai',
      prompt,
      instructions: '',
      exchanges: [],
      tools: [...receiptTools(tools)!],
      maxOutputTokens: 1000,
    });
    const eligible = (calls: NativeCompletion['calls'], proof = issued, req = wire) =>
      canGroupSiblings({ ...c, calls }, calls, req, proof, receiptTools, version);
    expect(eligible(ops)).toBe(true);
    expect(proposedSiblingVersion(ops)).toBe(version);
    const other = version === 3 ? 4 : 3;
    expect(disjointEdits(ops, other)).toBeUndefined();
    expect(
      eligible(ops, {
        ...issued,
        packet: { ...issued.packet, workspaceAccess: { partial: true, revisionHash: b } },
      }),
    ).toBe(false);
    for (const broken of [
      { status: 'incomplete' },
      { call_id: ops[0]!.id },
      { arguments: JSON.stringify(ops[0]!.arguments) },
      { arguments: items[1]!.arguments.replace('{', '{"edits":[],') },
    ]) {
      expect(
        canGroupSiblings(
          { ...c, items: [items[0]!, { ...items[1]!, ...broken }] },
          ops,
          wire,
          issued,
          receiptTools,
          version,
        ),
      ).toBe(false);
    }
    const limited = {
      ...issued,
      packet: { ...issued.packet, deliveryProgress: { targets: [{ path: 'a.ts' }] } },
    };
    expect(eligible(ops, limited)).toBe(false);
    expect(eligible(ops, { ...issued, fullRevision: true })).toBe(false);
    expect(eligible(ops, { ...issued, atHead: new Map([['a.ts', a]]) })).toBe(false);
    expect(
      eligible(ops, {
        ...issued,
        atHead: new Map([
          ['a.ts', b],
          ['b.ts', a],
        ]),
      }),
    ).toBe(false);
    expect(eligible(ops, issued, request)).toBe(false);
    const narrowed = JSON.parse(
      JSON.stringify(wire).replaceAll(version === 3 ? '"replace"' : '"patch"', '"other"'),
    );
    expect(eligible(ops, issued, narrowed)).toBe(false);
    const smaller = JSON.parse(JSON.stringify(issued.packet).replaceAll('"patch"', '"other"'));
    expect(eligible(ops, { ...issued, packet: smaller })).toBe(false);
    const valid = ops[1]!;
    for (const second of [
      { ...valid, notDeclared: true as const },
      { ...valid, id: ops[0]!.id },
      { ...valid, providerId: ops[0]!.providerId },
      { ...valid, name: 'workspace_read' },
      make(valid.arguments.edits, 'two', { expectedRevisionHash: a }),
      make([{ ...patch, hunks: [] }], 'two'),
      make([{ ...patch, hunks: Array(17).fill(patch.hunks[0]) }], 'two'),
      make([{ ...patch, path: 'A.ts' }], 'two'),
      make([...valid.arguments.edits, { op: 'delete', path: 'c.ts', expectedHash: a }], 'two'),
      make(
        [...valid.arguments.edits, { op: 'append', path: 'c.ts', expectedHash: a, content: 'x' }],
        'two',
      ),
      make(
        [
          ...valid.arguments.edits,
          { op: 'create', path: 'c.ts', expectedHash: null, content: 'x' },
        ],
        'two',
      ),
    ])
      expect(disjointEdits([ops[0]!, second], version)).toBeUndefined();
    const many = [
      ...ops,
      ...Array.from({ length: 7 }, (_, i) => make([{ ...first, path: 'p' + i }], String(i))),
    ];
    expect(disjointEdits(many.slice(0, 8), version)).toBeDefined();
    expect(disjointEdits(many, version)).toBeUndefined();
    // A schema and an opt-in cannot substitute for a sealed transcript.
    expect(bindNativeCallGrants(c, wire, true).toolBatchMode).toBe('isolated-reads-v2');
    const freeze = (x: NativeCompletion) =>
      recordNativeCalls(x, nativeToolProposal(x, prompt, false, grants), 'op', grants);
    const prior = freeze(c),
      saved = freeze({ ...c, toolBatchMode: siblingModes[version] });
    expect(prior.callPlan?.version).toBe(1);
    expect(canGroupSiblings(prior, ops, wire, issued, receiptTools, version)).toBe(false);
    const slots = (x: typeof saved) =>
      replayNativeCalls(x.callPlan, x, 'op')?.map((e) => ('batchIndex' in e ? e.batchIndex : null));
    expect(slots(prior)).toEqual([0, 1]);
    expect(slots(saved)).toEqual([0, 0]);
    const plan = saved.callPlan;
    if (plan?.version !== version) throw Error('missing sibling plan');
    expect(() =>
      replayNativeCalls(
        { ...plan, version: other },
        { ...saved, toolBatchMode: siblingModes[other] },
        'op',
      ),
    ).toThrow();
    expect(() => replayNativeCalls({ ...plan, transactionHash: a }, saved, 'op')).toThrow();
    expect(() =>
      replayNativeCalls(
        { ...plan, entries: plan.entries.map((e, i) => ({ ...e, batchIndex: i })) },
        saved,
        'op',
      ),
    ).toThrow();
    expect(() => replayNativeCalls({ ...plan, version: 2 }, saved, 'op')).toThrow();
    expect(() =>
      replayNativeCalls(
        {
          version: 1,
          operationId: 'op',
          entries: plan.entries.map((e) => ({
            callId: e.callId,
            wireIndex: e.wireIndex,
            rejection: 'invalid',
          })),
        },
        saved,
        'op',
      ),
    ).toThrow();
    expect(() => replayNativeCalls({ ...plan, sourceHash: a }, saved, 'op')).toThrow();
    expect(() => replayNativeCalls(undefined, saved, 'op')).toThrow();
    expect(() => replayNativeCalls(plan, { ...saved, provider: 'google' }, 'op')).toThrow();
    expect(() => replayNativeCalls(plan, { ...saved, items: [] }, 'op')).toThrow();
    expect(() =>
      replayNativeCalls(plan, { ...saved, calls: [...saved.calls].reverse() }, 'op'),
    ).toThrow();
  },
);

it.each([3, 4] as const)(
  'seals V%i only when the whole proposal fits, including UTF-8 commentary and metadata',
  (version) => {
    const build = (bytes: number, message = ''): NativeCompletion => {
      const calls = ['a.ts', 'b.ts'].map((path, i) => {
        const content = '测'.repeat(3000) + 'x'.repeat(Math.floor((bytes + i) / 2));
        return make(
          [
            {
              path,
              expectedHash: a,
              ...(version === 4 && i === 1
                ? { op: 'patch', hunks: [{ oldText: 'old', newText: content }] }
                : { op: 'write', content }),
            },
          ],
          path,
        );
      });
      return {
        ...original,
        calls,
        toolBatchMode: siblingModes[version],
        items: [
          ...(message
            ? [
                {
                  type: 'message',
                  role: 'assistant',
                  content: [{ type: 'output_text', text: message }],
                },
              ]
            : []),
          ...calls.map((c) => ({
            type: 'function_call',
            name: c.name,
            call_id: c.id,
            arguments: JSON.stringify(c.arguments),
          })),
        ],
      };
    };
    const propose = (c: NativeCompletion) => nativeToolProposal(c, prompt, false, grants)!;
    const size = (x: unknown) => Buffer.byteLength(canonicalJson(x));
    const remaining = 65536 - size(propose(build(0)));
    for (const [bytes, message, ok] of [
      [remaining - 1, '', true],
      [remaining, '', true],
      [remaining + 1, '', false],
      [remaining - 700, '测'.repeat(300), false],
      [0, 'x'.repeat(32768), true],
      [0, 'x'.repeat(32769), false],
    ] as const) {
      const c = build(bytes, message);
      expect(disjointEdits(c.calls, version)).toBeDefined();
      const proposal = propose(c);
      const saved = recordNativeCalls(c, proposal, 'op', grants);
      expect(saved.items).toEqual(c.items);
      expect(saved.calls).toEqual(c.calls);
      const entries = replayNativeCalls(saved.callPlan, saved, 'op')!;
      expect(entries).toHaveLength(2);
      if (ok) {
        expect(proposal.kind).toBe('tool');
        expect(size(proposal)).toBeLessThanOrEqual(65536);
        expect(saved.callPlan?.version).toBe(version);
        expect(entries.every((e) => 'batchIndex' in e && e.batchIndex === 0)).toBe(true);
      } else {
        expect(proposal.kind).toBe('progress');
        expect(proposal.message).toContain('64 KiB');
        expect(proposal.tool).toBeUndefined();
        expect(saved.callPlan?.version).toBe(1);
        expect(saved.toolBatchMode).toBeUndefined();
        expect(refusedBatchKey(saved, 'op')).toBeTruthy();
        for (const e of entries) {
          if (!('rejection' in e)) throw Error('oversize proposal dispatched');
          expect(JSON.parse(e.rejection)).toMatchObject({
            status: 'BATCH_ABORTED',
            executed: false,
          });
        }
        expect(() => replayNativeCalls(saved.callPlan, c, 'op')).toThrow();
      }
    }
    const empty = recordNativeCalls(build(0), null, 'op', grants);
    expect(empty.toolBatchMode).toBeUndefined();
    expect(replayNativeCalls(empty.callPlan, empty, 'op')).toBeUndefined();
  },
);
