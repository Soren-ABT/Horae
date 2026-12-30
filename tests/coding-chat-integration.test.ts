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
  type Wire,
} from './helpers/coding-chat-fixture.js';

it('binds a byte-identical project read to a fresh workspace receipt and never reuses it after an edit', async () => {
  const initial = '// ' + '多字节🔎'.repeat(64) + '\r\n' + original;
  const proposed = initial.replace('answer = 1', 'answer = 42');
  // The source uses both CRLF and LF. A full workspace write normalizes
  // mixed endings to LF, so its result must carry the new bytes and hash.
  const changed = proposed.replace('\r\n', '\n');
  const { wires, saved, result } = await runScripted(
    (history) => {
      const i = history.length,
        current = history.at(-1)!;
      if (i === 1 || i === 4)
        return reply(i, 'project_read', { path, offsetBytes: 0, maxBytes: 8192 });
      if (i === 2 || i === 5)
        return reply(i, 'workspace_read', { path, offsetBytes: 0, maxBytes: 8192 });
      if (i === 3) {
        const row = receipt(current);
        expect(row).toEqual({
          status: 'OK',
          truncated: false,
          manifestHashAndRevisionHashFrom: 'workspaceAccess',
          payload: {
            kind: 'read',
            path,
            offsetBytes: 0,
            bytesRead: Buffer.byteLength(initial),
            textMatchesProjectRead: 'projectToolObservations[0].payload.text',
          },
          sourceRefs: [{ artifactHash: hash(initial) }],
        });
        return reply(
          i,
          'workspace_edit',
          write(
            packet(current).workspaceAccess.revisionHash,
            row.sourceRefs[0].artifactHash,
            proposed,
          ),
        );
      }
      return reply(i);
    },
    'Update the exported value in answer.mjs to 42 and preserve the header. Compare snapshot and saved contents.',
    10,
    undefined,
    initial,
  );
  expect(saved).toBe(changed);
  expect(wires).toHaveLength(6);
  expect(result.run.reason).toBe('DELIVERED');
  expect(result.toolRequests.map((r) => r.resultStatus)).toEqual(Array(5).fill('OK'));
  for (const i of [1, 4]) expect(receipt(wires[i]!).payload.text).toBe(initial);
  expect(receipt(wires[5]!)).toMatchObject({
    payload: { path, text: changed },
    sourceRefs: [{ artifactHash: hash(changed) }],
  });
  expect(receipt(wires[5]!).payload).not.toHaveProperty('textMatchesProjectRead');
  for (const [i, current] of wires.slice(1).entries()) {
    const previous = wires[i]!;
    expect(current.messages.slice(0, previous.messages.length)).toEqual(previous.messages);
  }
});

function steps(wires: Wire[]) {
  const i = wires.length;
  const current = wires.at(-1)!;
  if (i === 1) return reply(i, 'workspace_list', { cursor: 0, limit: 100 });
  if (i === 2)
    return reply(
      i,
      'workspace_edit',
      write(
        packet(current).workspaceAccess.revisionHash,
        receipt(current).payload.entries[0].artifactHash,
        first,
      ),
    );
  if (i === 3) {
    const ok = receipt(current);
    expect(ok.updated).toEqual([path]);
    return reply(i, 'workspace_edit', write(ok.nextRevisionHash, ok.nextRevisionHash, final));
  }
  if (i === 4) return reply(i, 'workspace_read', { path, offsetBytes: 0, maxBytes: 16384 });
  return reply(i);
}

it('extends real Chat messages across two writes while recording full hashes and committing the right bytes', async () => {
  const { wires, result, saved } = await runScripted(steps);
  expect(result.run.reason).toBe('DELIVERED');
  expect(wires).toHaveLength(5);
  expect(saved).toBe(final);
  expect(result.toolRequests.map((r) => r.resultStatus)).toEqual(['OK', 'OK', 'OK', 'OK']);
  expect(packet(wires[0]!).codingTranscript).toBe('coding-transcript-v1');
  for (const [i, wire] of wires.entries()) {
    expect(wire.tools).toEqual(wires[0]!.tools);
    if (!i) continue;
    const previous = wires[i - 1]!.messages;
    expect(wire.messages.slice(0, previous.length)).toEqual(previous);
    expect(wire.messages[previous.length]?.tool_calls?.[0]?.id).toBe('call_' + i);
    expect(wire.messages[previous.length + 1]?.tool_call_id).toBe('call_' + i);
  }
  expect(receipt(wires[2]!)).toEqual({
    status: 'OK',
    nextRevisionHash: '@1',
    updated: [path],
  });
  const onWire = wires[3]!.messages.filter((m) => m.role === 'assistant').at(-1)!.tool_calls![0]!;
  expect(JSON.parse(onWire.function.arguments)).toEqual(write('@1', '@1', final));
  expect(result.toolRequests[2]!.call.arguments).toMatchObject(
    write(expect.stringMatching(/^[a-f0-9]{64}$/), hash(first), final),
  );
  expect(receipt(wires[4]!).payload).toMatchObject({ kind: 'read', path, text: final });
});

it('retains the serialized history and exact revision across double-digit edit receipts', async () => {
  const versions = [
    original,
    first,
    ...Array.from({ length: 9 }, (_, i) => 'export const answer = ' + (i + 3) + ';\n'),
    final,
  ];
  const { wires, result, saved } = await runScripted(
    (history) => {
      const i = history.length;
      const wire = history.at(-1)!;
      if (i <= 2) return steps(history);
      const last = receipt(wire);
      if (i <= versions.length) {
        expect(last.nextRevisionHash).toBe('@' + (i - 2));
        expect(last.updated).toEqual([path]);
        return reply(
          i,
          'workspace_edit',
          write(last.nextRevisionHash, last.nextRevisionHash, versions[i - 1]!),
        );
      }
      if (i === versions.length + 1)
        return reply(i, 'workspace_read', { path, offsetBytes: 0, maxBytes: 16384 });
      return reply(i);
    },
    undefined,
    16,
  );
  expect(result.run.reason).toBe('DELIVERED');
  expect(saved).toBe(final);
  expect(wires).toHaveLength(versions.length + 2);
  expect(receipt(wires.at(-1)!).payload.text).toBe(final);
  const edits = result.toolRequests.filter((r) => r.call.name === 'workspace.edit');
  expect(edits).toHaveLength(versions.length - 1);
  for (const [i, request] of edits.entries()) {
    expect(request.resultStatus).toBe('OK');
    expect(request.call.arguments).toEqual(
      write(expect.stringMatching(/^[a-f0-9]{64}$/), hash(versions[i]!), versions[i + 1]!),
    );
  }
  for (const [i, wire] of wires.entries()) {
    if (!i) continue;
    const prev = wires[i - 1]!;
    expect(wire.tools).toEqual(prev.tools);
    expect(wire.messages.slice(0, prev.messages.length)).toEqual(prev.messages);
    if (i >= 2 && i <= versions.length) {
      expect(receipt(wire).nextRevisionHash).toBe('@' + (i - 1));
      expect(
        Buffer.byteLength(JSON.stringify(wire.messages.slice(prev.messages.length + 1))),
      ).toBeLessThan(800);
    }
  }
}, 45000);

it.each(['old revision', 'old file', 'unissued receipt'] as const)(
  'refuses a write with an %s even after the workspace has advanced',
  async (mode) => {
    const { wires, result, saved } = await runScripted((history) => {
      if (history.length < 4) return steps(history);
      if (history.length === 4)
        return reply(
          4,
          'workspace_edit',
          write(
            mode === 'old revision' ? '@1' : '@2',
            mode === 'old file' ? '@1' : mode === 'unissued receipt' ? '@99' : '@2',
            'must not be committed',
          ),
        );
      if (history.length === 5)
        return reply(5, 'workspace_read', { path, offsetBytes: 0, maxBytes: 16384 });
      return reply(history.length);
    });
    expect(saved).toBe(final);
    expect(result.run.reason).toBe('DELIVERED');
    expect(
      result.toolRequests.filter(
        (r) => r.call.name === 'workspace.edit' && r.resultStatus === 'OK',
      ),
    ).toHaveLength(2);
    expect(wires).toHaveLength(6);
    expect(receipt(wires[4]!)).toMatchObject({
      status: 'INVALID_ARGUMENTS',
      reason: expect.any(String),
      retry: expect.stringContaining('workspace_read'),
    });
    expect(receipt(wires[5]!).payload.text).toBe(final);
    expect(wires[4]!.messages.slice(0, wires[3]!.messages.length)).toEqual(wires[3]!.messages);
  },
);

it('corrects an omitted pin target with one fresh call, no duplicate edit and no forced reread', async () => {
  const { wires, result, saved } = await runScripted((history) => {
    const i = history.length;
    if (i <= 2) return steps(history);
    if (i === 3)
      return reply(i, 'workspace_edit', {
        expectedRevisionHash: '@1',
        edits: [{ op: 'write', expectedHash: '@1', content: final }],
      });
    if (i === 4) return reply(i, 'workspace_edit', write('@1', '@1', final));
    if (i === 5) return reply(i, 'workspace_read', { path, offsetBytes: 0, maxBytes: 16384 });
    return reply(i);
  });
  expect(wires).toHaveLength(6);
  expect(result.run.reason).toBe('DELIVERED');
  expect(saved).toBe(final);
  const rejected = receipt(wires[3]!);
  expect(rejected).toMatchObject({
    status: 'INVALID_ARGUMENTS',
    reason: expect.any(String),
    retry: expect.stringContaining('edits[0].path'),
  });
  expect(rejected.retry).not.toContain('workspace_read');
  expect(receipt(wires[4]!)).toMatchObject({ status: 'OK', nextRevisionHash: '@2' });
  expect(result.toolRequests.map((r) => r.call.name)).toEqual([
    'workspace.list',
    'workspace.edit',
    'workspace.edit',
    'workspace.read',
  ]);
  for (const [j, current] of wires.slice(1).entries()) {
    const previous = wires[j]!;
    expect(current.messages.slice(0, previous.messages.length)).toEqual(previous.messages);
  }
});

it('keeps cycle advice with its own repeated reads and starts a new literal read after a write', async () => {
  const { wires, result, saved } = await runScripted((history) => {
    const i = history.length;
    if (i <= 3 || i === 5)
      return reply(i, 'workspace_read', { path, offsetBytes: 0, maxBytes: 16384 });
    if (i === 4)
      return reply(
        i,
        'workspace_edit',
        write(packet(history[0]!).workspaceAccess.revisionHash, hash(original), final),
      );
    return reply(i);
  });
  expect(saved).toBe(final);
  expect(result.run.reason).toBe('DELIVERED');
  expect(wires).toHaveLength(6);
  for (const [i, row] of wires.entries()) {
    if (!i) continue;
    const previous = wires[i - 1]!.messages;
    expect(row.messages.slice(0, previous.length)).toEqual(previous);
    const current = row.messages.slice(previous.length);
    expect(JSON.stringify(current).includes('READ_CYCLE')).toBe(i === 3);
  }
  expect(receipt(wires[1]!).payload.text).toBe(original);
  for (const i of [2, 3])
    expect(receipt(wires[i]!)).toEqual({ status: 'OK', sameAs: 'projectToolObservations[0]' });
  expect(receipt(wires[5]!).payload.text).toBe(final);
});

it('resolves two distinct hashes from one multi-file receipt and preserves an unchanged pin across revisions', async () => {
  const second = 'second.mjs';
  const { wires, result, saved } = await runScripted((history) => {
    const i = history.length;
    const wire = history.at(-1)!;
    if (i === 1) return steps(history);
    if (i === 2)
      return reply(i, 'workspace_edit', {
        expectedRevisionHash: packet(wire).workspaceAccess.revisionHash,
        edits: [
          { op: 'write', path, expectedHash: hash(original), content: first },
          { op: 'create', path: second, expectedHash: null, content: '// initial\n' },
        ],
      });
    if (i === 3)
      return reply(i, 'workspace_edit', {
        expectedRevisionHash: '@1',
        edits: [
          { op: 'replace', path: second, expectedHash: '@1', oldText: 'initial', newText: 'saved' },
        ],
      });
    if (i === 4) return reply(i, 'workspace_edit', write('@2', '@1', final));
    if (i === 5 || i === 6)
      return reply(i, 'workspace_read', {
        path: i === 5 ? second : path,
        offsetBytes: 0,
        maxBytes: 16384,
      });
    return reply(i);
  }, 'Update answer.mjs to export 42 and create second.mjs containing a saved comment. Check both changes.');
  expect(result.run.reason).toBe('DELIVERED');
  expect(wires).toHaveLength(7);
  expect(receipt(wires[2]!)).toEqual({
    status: 'OK',
    nextRevisionHash: '@1',
    updated: [path, second],
  });
  expect(receipt(wires[5]!).payload.text).toBe('// saved\n');
  expect(receipt(wires[6]!).payload.text).toBe(final);
  expect(result.toolRequests[2]!.call.arguments).toMatchObject({
    edits: [{ path: second, expectedHash: hash('// initial\n') }],
  });
  expect(result.toolRequests[3]!.call.arguments).toMatchObject({
    edits: [{ path, expectedHash: hash(first) }],
  });
  expect(saved).toBe(final);
});

it('keeps the diagnostic on conflict, does not advance a pin and can retry from a real receipt', async () => {
  const { wires, result, saved } = await runScripted((history) => {
    const i = history.length;
    if (i <= 2) return steps(history);
    if (i === 3) return reply(i, 'workspace_edit', write('@1', hash(original), 'stale write'));
    if (i === 4) return reply(i, 'workspace_edit', write('@1', '@1', final));
    if (i === 5) return reply(i, 'workspace_read', { path, offsetBytes: 0, maxBytes: 16384 });
    return reply(i);
  });
  expect(saved).toBe(final);
  expect(result.run.reason).toBe('DELIVERED');
  expect(receipt(wires[3]!)).toEqual({
    status: 'CONFLICT',
    code: expect.any(String),
    message: expect.any(String),
  });
  expect(receipt(wires[4]!)).toMatchObject({ status: 'OK', nextRevisionHash: '@3' });
  expect(receipt(wires[5]!).payload.text).toBe(final);
});

it('preserves literal snapshot data and carries a large edit exactly once, separate from its workspace proof', async () => {
  const marker = '/* ' + 'an offline example '.repeat(250) + '*/\n';
  const large = marker + final;
  const { wires, saved, result } = await runScripted((history) => {
    const i = history.length;
    if (i === 1) return reply(i, 'project_list', { cursor: 0, limit: 100 });
    if (i === 2 || i === 4)
      return reply(i, 'project_read', { path, offsetBytes: 0, maxBytes: 16384 });
    if (i === 3)
      return reply(
        i,
        'workspace_edit',
        write(
          packet(history[0]!).workspaceAccess.revisionHash,
          receipt(history[2]!).sourceRefs[0].artifactHash,
          large,
        ),
      );
    if (i === 5) return reply(i, 'workspace_read', { path, offsetBytes: 0, maxBytes: 16384 });
    return reply(i);
  });
  expect(result.run.reason).toBe('DELIVERED');
  expect(saved).toBe(large);
  expect(wires).toHaveLength(6);
  const listing = receipt(wires[1]!);
  expect(listing.payload.entries).toMatchObject([{ path, artifactHash: hash(original) }]);
  expect(listing.sourceRefs).toBeUndefined();
  expect(receipt(wires[2]!).payload.text).toBe(original);
  expect(receipt(wires[2]!).manifestHash).toBeUndefined();
  const previous = wires[2]!.messages,
    next = wires[3]!.messages;
  expect(next.slice(0, previous.length)).toEqual(previous);
  const added = next.slice(previous.length);
  expect(JSON.parse(added[0]!.tool_calls![0]!.function.arguments).edits[0].content).toBe(large);
  expect(Buffer.byteLength(JSON.stringify(added.slice(1)))).toBeLessThan(800);
  expect(JSON.stringify(added.slice(1))).not.toContain('an offline example');
  expect(receipt(wires[4]!).payload.text).toBe(original);
  expect(receipt(wires[5]!).payload.text).toBe(large);
});

it('finds a broken named import after a real two-file write and clears it after a pinned repair', async () => {
  const other = 'values.mjs';
  const implementation = 'export const value = 42;\n';
  const broken = "import { missing } from './values.mjs';\nexport const answer = missing;\n";
  const fixed = "import { value } from './values.mjs';\nexport const answer = value;\n";
  const { wires, result, saved } = await runScripted((history) => {
    const i = history.length,
      wire = history.at(-1)!;
    if (i === 1) return steps(history);
    if (i === 2)
      return reply(i, 'workspace_edit', {
        expectedRevisionHash: packet(wire).workspaceAccess.revisionHash,
        edits: [
          { op: 'write', path, expectedHash: hash(original), content: broken },
          { op: 'create', path: other, expectedHash: null, content: implementation },
        ],
      });
    if (i === 5) {
      const delta = JSON.parse(wire.messages.at(-1)!.content);
      expect(delta.codingCheckpoint).toMatchObject({
        authority: 'guidance-only',
        reviews: [{ kind: 'missing-export', i: 3, caller: 2, line: 1 }],
      });
      return reply(i, 'workspace_edit', write('@1', '@1', fixed));
    }
    if ([3, 4, 6, 7].includes(i))
      return reply(i, 'workspace_read', {
        path: i === 3 || i === 6 ? path : other,
        offsetBytes: 0,
        maxBytes: 16384,
      });
    return reply(i);
  }, 'Create values.mjs exporting value 42. Import it in answer.mjs and export it as answer. Check both files after editing.');
  expect(result.run.reason).toBe('DELIVERED');
  expect(result.toolRequests.map((r) => r.resultStatus)).toEqual(Array(7).fill('OK'));
  expect(result.toolRequests[4]!.call.arguments).toMatchObject({
    edits: [{ path, expectedHash: hash(broken), content: fixed }],
  });
  expect(saved).toBe(fixed);
  expect(wires).toHaveLength(8);
  expect(receipt(wires[6]!).payload.text).toBe(fixed);
  expect(receipt(wires[7]!).payload.text).toBe(implementation);
  expect(JSON.stringify(wires[7]!.messages.slice(wires[4]!.messages.length))).not.toContain(
    'missing-export',
  );
  for (const [i, wire] of wires.slice(1).entries()) {
    const prior = wires[i]!.messages;
    expect(wire.messages.slice(0, prior.length)).toEqual(prior);
  }
});

it('keeps the edit section local to the triggering turn across reads and an old pin', async () => {
  const { wires, result, saved } = await runScripted((history) => {
    const i = history.length;
    if (i <= 2) return steps(history);
    if (i === 3 || i === 5)
      return reply(i, 'workspace_read', { path, offsetBytes: 0, maxBytes: 16384 });
    if (i === 4) return reply(i, 'workspace_edit', write('@1', '@1', final));
    return reply(i);
  }, 'Update answer.mjs twice, checking it after each change.');
  expect(saved).toBe(final);
  expect(wires).toHaveLength(6);
  expect(result.toolRequests.map((r) => r.resultStatus)).toEqual(Array(5).fill('OK'));
  expect(result.toolRequests[3]!.call.arguments).toMatchObject({
    edits: [{ path, expectedHash: hash(first) }],
  });
  for (const [i, w] of wires.slice(1).entries()) {
    const prior = wires[i]!.messages;
    expect(w.messages.slice(0, prior.length)).toEqual(prior);
    expect(w.tools).toEqual(wires[0]!.tools);
    const delta = w.messages
      .slice(prior.length)
      .filter((m) => m.role === 'user')
      .map((m) => JSON.parse(m.content));
    const scopes = delta.flatMap((d) => d.agentMdThisStepOnly ?? []);
    if (i === 1 || i === 3) expect(scopes).toMatchObject([{ layer: 0, section: { id: 'edit' } }]);
    else expect(scopes).toEqual([]);
  }
});
