import { expect, it } from 'vitest';
import {
  final,
  first,
  hash,
  original,
  packet,
  path,
  receipt,
  reply,
  runScripted,
  write,
} from './helpers/coding-chat-fixture.js';

function streamedEdit(deltas: unknown[], finish: 'length' | 'tool_calls' | 'stop') {
  const base = {
    id: 'offline-stream',
    model: 'offline-coding',
    created: 100,
    object: 'chat.completion.chunk',
  };
  const chunks = deltas.map((delta, index) => ({
    ...base,
    choices: [{ index: 0, finish_reason: index + 1 === deltas.length ? finish : null, delta }],
  }));
  const generated = finish === 'length' ? 4096 : 100;
  const usage = {
    ...base,
    choices: [],
    usage: {
      prompt_tokens: 12500,
      completion_tokens: generated,
      total_tokens: 12500 + generated,
      prompt_cache_hit_tokens: 0,
    },
  };
  const events = [...chunks, usage].map((chunk) => 'data: ' + JSON.stringify(chunk) + '\n\n');
  return new Response(events.join('') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
}

it.each([
  ['Updated the parser and fixtures. All 14 tests pas', 'sed.', true],
  ['Updated the parser and fixtures. I cannot confirm that ', 'all 14 tests passed.', false],
  [
    'I kept the following output as an example only.\n~~~text\n',
    'All 14 tests passed.\n~~~',
    false,
  ],
] as const)('checks only the new prose after the public cutoff %j', async (draft, last, flag) => {
  const { wires, result } = await runScripted((history) => {
    const first = history.length === 1;
    return streamedEdit(
      [{ role: 'assistant', content: first ? draft : last }],
      first ? 'length' : 'stop',
    );
  }, 'Explain the remaining verification work in English. Do not edit files.');
  expect(wires).toHaveLength(2);
  expect(result.toolRequests).toHaveLength(0);
  const answers = result.messages.filter((m) => m.role === 'assistant').map((m) => m.excerpt);
  expect(answers[0]).toBe(draft);
  expect(answers).toHaveLength(2);
  expect(answers[1]).not.toContain(draft);
  if (flag) expect(answers[1]).toContain('No run receipt for this revision.');
  else expect(answers[1]).toBe(last);
});

it('resumes one exact Unicode draft before a pinned write without replaying its tail as user text', async () => {
  const draft = '核对当前文件。' + '🔧'.repeat(480);
  const { wires, saved, result } = await runScripted((history) => {
    const current = history.at(-1)!;
    const i = history.length;
    if (i === 1 || i === 4)
      return reply(i, 'workspace_read', { path, offsetBytes: 0, maxBytes: 8192 });
    if (i === 2) return streamedEdit([{ role: 'assistant', content: draft }], 'length');
    if (i === 3) {
      const source = receipt(history[1]!);
      expect(source.sourceRefs).toEqual([{ artifactHash: hash(original) }]);
      const [partial, delta] = current.messages.slice(-2);
      expect(partial).toMatchObject({ role: 'assistant', content: draft });
      expect(delta?.role).toBe('user');
      expect(JSON.parse(delta!.content)).toMatchObject({
        continuationPoint: {
          messageId: expect.any(String),
          publicTail: { from: 'preceding assistant message', lastCodePoints: 480 },
        },
      });
      expect(delta!.content).not.toContain('🔧');
      return reply(
        i,
        'workspace_edit',
        write(packet(current).workspaceAccess.revisionHash, hash(original), final),
      );
    }
    return reply(i);
  });
  expect(saved).toBe(final);
  expect(result.run.reason).toBe('DELIVERED');
  expect(wires).toHaveLength(5);
  expect(result.toolRequests.map((row) => [row.call.name, row.resultStatus])).toEqual([
    ['workspace.read', 'OK'],
    ['workspace.edit', 'OK'],
    ['workspace.read', 'OK'],
  ]);
  for (const [i, next] of wires.slice(1).entries()) {
    const before = wires[i]!;
    expect(next.tools).toEqual(before.tools);
    expect(next.messages.slice(0, before.messages.length)).toEqual(before.messages);
  }
  expect(receipt(wires[4]!)).toMatchObject({ payload: { path, text: final } });
  expect(wires[4]!.messages.filter((m) => m.content?.includes('🔧'))).toHaveLength(1);
});

function interrupted(revision = '@1', file = '@1') {
  const [fragment] = JSON.stringify(write(revision, file, 'UNFINISHED_CONTENT<CUT>')).split(
    '<CUT>',
  );
  const call = {
    index: 0,
    id: 'offline-cut-edit',
    type: 'function',
    function: {
      name: 'workspace_edit',
      arguments: fragment,
    },
  };
  return streamedEdit([{ role: 'assistant', tool_calls: [call] }], 'length');
}

const drafting = '先核对文件导出的当前值，再写入需要的常量并读回检查，不改动工作区中的其他文件。';

it('rechecks the unchanged file after consecutive prose and native write cutoffs', async () => {
  const { wires, result, saved } = await runScripted((history) => {
    const i = history.length;
    if ([1, 4, 6].includes(i))
      return reply(i, 'workspace_read', { path, offsetBytes: 0, maxBytes: 16384 });
    if (i === 2)
      return streamedEdit([{ role: 'assistant', content: drafting.repeat(14) }], 'length');
    if (i === 3)
      return interrupted(packet(history[0]!).workspaceAccess.revisionHash, hash(original));
    if (i === 5) {
      const check = receipt(history.at(-1)!);
      expect(check.payload).toMatchObject({ path, text: original });
      expect(check.revisionHash).toBe(packet(history[0]!).workspaceAccess.revisionHash);
      return reply(
        i,
        'workspace_edit',
        write(check.revisionHash, check.sourceRefs[0].artifactHash, final),
      );
    }
    return reply(i);
  });
  expect(result.run.reason).toBe('DELIVERED');
  expect(wires).toHaveLength(7);
  expect(saved).toBe(final);
  expect(result.toolRequests.map((r) => [r.call.name, r.resultStatus])).toEqual([
    ['workspace.read', 'OK'],
    ['workspace.read', 'OK'],
    ['workspace.edit', 'OK'],
    ['workspace.read', 'OK'],
  ]);
  expect(receipt(wires[6]!)).toMatchObject({ payload: { path, text: final } });
  expect(JSON.stringify(wires.slice(3))).not.toMatch(/UNFINISHED_CONTENT|offline-cut-edit/);
});

it('stops if the interrupted edit after a partial answer used a pin that was never issued', async () => {
  const { wires, result, saved } = await runScripted((history) => {
    if (history.length === 1)
      return reply(1, 'workspace_read', { path, offsetBytes: 0, maxBytes: 16384 });
    if (history.length === 2)
      return streamedEdit([{ role: 'assistant', content: drafting }], 'length');
    return interrupted();
  });
  expect(wires).toHaveLength(3);
  expect(saved).toBe(original);
  expect(result.run.reason).toBe('MODEL_OUTPUT_TRUNCATED');
  expect(result.toolRequests.map((r) => r.call.name)).toEqual(['workspace.read']);
});

it('keeps the exact streamed text, call identity and argument spelling at a split JSON escape', async () => {
  const prose = '  修改为 42，再读回核对。\n';
  const args = JSON.stringify(write('@1', '@1', final), null, 2);
  const cut = args.indexOf('\\n') + 1;
  expect(cut).toBeGreaterThan(0);
  const id = 'edit-stream-2';
  const { wires, result, saved } = await runScripted((history) => {
    const i = history.length;
    if (i === 1 || i === 4)
      return reply(i, 'workspace_read', { path, offsetBytes: 0, maxBytes: 16384 });
    if (i === 2)
      return reply(
        i,
        'workspace_edit',
        write(packet(history[0]!).workspaceAccess.revisionHash, hash(original), first),
      );
    if (i === 3)
      return streamedEdit(
        [
          { role: 'assistant', content: prose.slice(0, 4) },
          { content: prose.slice(4) },
          { tool_calls: [{ index: 0, id, type: 'function', function: { name: 'workspace_' } }] },
          { tool_calls: [{ index: 0, function: { name: 'edit', arguments: args.slice(0, cut) } }] },
          { tool_calls: [{ index: 0, function: { arguments: args.slice(cut) } }] },
          {},
        ],
        'tool_calls',
      );
    return reply(i);
  });
  expect(result.run.reason).toBe('DELIVERED');
  expect(wires).toHaveLength(5);
  expect(saved).toBe(final);
  const before = wires[2]!.messages;
  const after = wires[3]!.messages;
  expect(after.slice(0, before.length)).toEqual(before);
  expect(after[before.length]).toEqual({
    role: 'assistant',
    content: prose,
    tool_calls: [{ id, type: 'function', function: { name: 'workspace_edit', arguments: args } }],
  });
  expect(after[before.length + 1]).toMatchObject({ role: 'tool', tool_call_id: id });
  expect(receipt(wires[3]!)).toMatchObject({ status: 'OK', nextRevisionHash: '@2' });
  expect(wires[4]!.messages.slice(0, after.length)).toEqual(after);
});

it('can retry an unissued pin from a shared workspace head and obtains a new literal after commit', async () => {
  const { wires, saved, result } = await runScripted((history) => {
    const i = history.length;
    const current = history.at(-1)!;
    if (i === 1 || i === 3 || i === 5)
      return reply(i, 'workspace_read', { path, offsetBytes: 0, maxBytes: 16384 });
    if (i === 2) {
      expect(receipt(current)).toMatchObject({
        manifestHashAndRevisionHashFrom: 'workspaceAccess',
        payload: { path, text: original },
      });
      return reply(i, 'workspace_edit', write('@99', '@99', 'must not be saved'));
    }
    if (i === 4) {
      expect(receipt(history[2]!)).toMatchObject({
        status: 'INVALID_ARGUMENTS',
        retry: expect.stringContaining('manifestHashAndRevisionHashFrom'),
      });
      expect(receipt(current)).toEqual({ status: 'OK', sameAs: 'projectToolObservations[0]' });
      const source = receipt(history[1]!);
      return reply(
        i,
        'workspace_edit',
        write(
          packet(current)[source.manifestHashAndRevisionHashFrom].revisionHash,
          source.sourceRefs[0].artifactHash,
          final,
        ),
      );
    }
    return reply(i);
  });
  expect(saved).toBe(final);
  expect(result.run.reason).toBe('DELIVERED');
  expect(wires).toHaveLength(6);
  const edits = result.toolRequests.filter((r) => r.call.name === 'workspace.edit');
  expect(edits.map((r) => r.resultStatus)).toEqual(['OK']);
  expect(receipt(wires[5]!)).toMatchObject({
    manifestHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    revisionHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    payload: { path, text: final },
  });
  expect(receipt(wires[5]!).revisionHash).not.toBe(packet(wires[0]!).workspaceAccess.revisionHash);
  for (const [i, wire] of wires.entries()) {
    if (!i) continue;
    const prev = wires[i - 1]!;
    expect(wire.messages.slice(0, prev.messages.length)).toEqual(prev.messages);
  }
});

it('recovers from a truncated Chat edit using the visible receipt without publishing the fragment or a phantom write', async () => {
  const { wires, result, saved } = await runScripted((history) => {
    const i = history.length,
      current = history.at(-1)!;
    if ([1, 4, 6].includes(i))
      return reply(i, 'workspace_read', { path, offsetBytes: 0, maxBytes: 16384 });
    if (i === 2)
      return reply(
        i,
        'workspace_edit',
        write(packet(current).workspaceAccess.revisionHash, hash(original), first),
      );
    if (i === 3) {
      expect(receipt(current)).toMatchObject({
        nextRevisionHash: '@1',
        updated: [path],
      });
      return interrupted();
    }
    if (i === 5) {
      const read = receipt(current);
      expect(read.payload).toMatchObject({ kind: 'read', text: first, path });
      return reply(
        i,
        'workspace_edit',
        write(read.revisionHash, read.sourceRefs[0].artifactHash, final),
      );
    }
    return reply(i);
  });
  expect(result.run.reason).toBe('DELIVERED');
  expect(saved).toBe(final);
  expect(wires).toHaveLength(7);
  const edits = result.toolRequests.filter((r) => r.call.name === 'workspace.edit');
  expect(edits.map((r) => r.resultStatus)).toEqual(['OK', 'OK']);
  expect(edits[1]!.call.arguments).toEqual(
    write(expect.stringMatching(/^[a-f0-9]{64}$/), hash(first), final),
  );
  for (const wire of wires.slice(3)) {
    const body = JSON.stringify(wire.messages);
    expect(body).not.toContain('UNFINISHED_CONTENT');
    expect(body).not.toContain('offline-cut-edit');
  }
});
