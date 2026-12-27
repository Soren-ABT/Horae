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

function streamedEdit(deltas: unknown[], finish: 'length' | 'tool_calls') {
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

function interrupted() {
  const [fragment] = JSON.stringify(write('@1', '@1', 'UNFINISHED_CONTENT<CUT>')).split('<CUT>');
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
