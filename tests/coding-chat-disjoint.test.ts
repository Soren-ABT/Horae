import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  final,
  hash,
  original,
  packet,
  path,
  receipt,
  reply,
  replyBatch,
  runScripted,
  write,
} from './helpers/coding-chat-fixture.js';

const twin = 'twin.mjs',
  source = '\uFEFFexport const twin = 1;\r\n';
const second = source.replace('1;', '2;'),
  done = source.replace('1;', '42;');
it('commits disjoint edits once, rolls back a bad second anchor and reuses a still valid older file pin', async () => {
  const { wires, result, saved } = await runScripted(
    (history) => {
      const i = history.length;
      const now = history.at(-1)!;
      if (i === 1) return reply(i, 'workspace_list', { cursor: 0, limit: 100 });
      if (i === 2)
        return reply(i, 'workspace_edit', {
          expectedRevisionHash: packet(now).workspaceAccess.revisionHash,
          edits: [{ op: 'create', path: twin, content: source, expectedHash: null }],
        });
      if ([3, 4, 7, 8, 10, 11].includes(i))
        return reply(i, 'workspace_read', {
          path: [3, 7, 10].includes(i) ? path : twin,
          offsetBytes: 0,
          maxBytes: 16384,
        });
      if ([5, 6, 9, 12].includes(i)) {
        // Attempt 5 fails after the first write was staged. The original
        // hashes must still work at 6. At 9 the first path stays unchanged.
        const head = i <= 6 ? '@1' : i === 9 ? '@5' : '@8';
        return replyBatch(i, [
          ['workspace_edit', write(head, i <= 6 ? hash(original) : '@5', final)],
          [
            'workspace_edit',
            {
              expectedRevisionHash: head,
              edits: [
                {
                  op: 'replace',
                  path: twin,
                  expectedHash: head,
                  oldText: i === 5 ? 'absent' : i === 6 ? '1;' : i === 9 ? '2;' : '42;',
                  newText: i <= 6 ? '2;' : '42;',
                },
              ],
            },
          ],
        ]);
      }
      return reply(i);
    },
    'Edit both modules to export 42 and verify each saved version.',
    16,
    (work) => expect(readFileSync(join(work, twin), 'utf8')).toBe(done),
  );
  expect(saved).toBe(final);
  expect(wires).toHaveLength(13);
  expect(result.toolRequests.map((r) => r.resultStatus)).toEqual([
    'OK',
    'OK',
    'OK',
    'OK',
    'CONFLICT',
    'OK',
    'OK',
    'OK',
    'OK',
    'OK',
    'OK',
    'CONFLICT',
  ]);
  for (const [i, w] of wires.slice(1).entries()) {
    const prior = wires[i]!.messages;
    expect(w.messages.slice(0, prior.length)).toEqual(prior);
    expect(w.tools).toEqual(wires[0]!.tools);
  }
  expect(receipt(wires[8]!).payload.text).toBe(second);
  expect(receipt(wires[11]!).payload.text).toBe(done);
  for (const step of [5, 6, 9, 12]) {
    const extra = wires[step]!.messages.slice(wires[step - 1]!.messages.length);
    const outputs = extra.filter((m) => m.role === 'tool');
    expect(outputs.map((m) => m.tool_call_id)).toEqual(extra[0]!.tool_calls!.map((c) => c.id));
    const [main, alias] = outputs.map((m) => JSON.parse(m.content));
    expect(main.atomicEdit).toMatch(/^v3\./);
    expect(alias).toEqual({
      status: main.status,
      sameTransactionAs: 'projectToolObservations[' + (step - 1) + ']',
    });
    if (step === 5) expect(main.code).toBe('WORKSPACE_REPLACE_NOT_UNIQUE');
    if (step === 6) expect(main).toMatchObject({ updated: [path, twin], nextRevisionHash: '@5' });
    if (step === 9) expect(main).toMatchObject({ updated: [twin], nextRevisionHash: '@8' });
    if (step === 12) expect(main.code).toBe('WORKSPACE_NO_CHANGE');
  }
  expect(result.toolRequests[11]!.call.arguments).toMatchObject({
    edits: [
      { path, expectedHash: hash(final) },
      { path: twin, expectedHash: hash(done) },
    ],
  });
}, 45000);

it('stops the second identical atomic conflict without publishing either member', async () => {
  const { wires, result, saved } = await runScripted(
    (history) => {
      const i = history.length;
      const now = history.at(-1)!;
      if (i === 1) return reply(i, 'workspace_list', { cursor: 0, limit: 100 });
      if (i === 2)
        return reply(i, 'workspace_edit', {
          expectedRevisionHash: packet(now).workspaceAccess.revisionHash,
          edits: [{ op: 'create', path: twin, content: source, expectedHash: null }],
        });
      if (i === 3 || i === 4)
        return reply(i, 'workspace_read', {
          path: i === 3 ? path : twin,
          offsetBytes: 0,
          maxBytes: 16384,
        });
      if (i === 5 || i === 6)
        return replyBatch(i, [
          ['workspace_edit', write('@1', hash(original), final)],
          [
            'workspace_edit',
            {
              expectedRevisionHash: '@1',
              edits: [
                {
                  op: 'replace',
                  path: twin,
                  expectedHash: '@1',
                  oldText: 'absent',
                  newText: '2;',
                },
              ],
            },
          ],
        ]);
      return reply(i);
    },
    'Edit both modules and verify the saved files.',
    10,
    (work) => expect(readFileSync(join(work, twin), 'utf8')).toBe(source),
  );
  expect(saved).toBe(original);
  expect(wires).toHaveLength(6);
  expect(result.run.reason).toBe('EDIT_LOOP_STALLED');
  expect(result.toolRequests.map((r) => r.resultStatus)).toEqual([
    'OK',
    'OK',
    'OK',
    'OK',
    'CONFLICT',
    null,
  ]);
  expect(result.toolRequests.at(-1)).toMatchObject({
    state: 'FAILED',
    reason: 'EDIT_LOOP_STALLED',
    attempt: 0,
    resultStatus: null,
  });
  const outputs = wires[5]!.messages
    .slice(wires[4]!.messages.length)
    .filter((m) => m.role === 'tool');
  expect(outputs.map((m) => JSON.parse(m.content))).toMatchObject([
    {
      status: 'CONFLICT',
      code: 'WORKSPACE_REPLACE_NOT_UNIQUE',
      atomicEdit: expect.stringMatching(/^v3\./),
    },
    { status: 'CONFLICT', sameTransactionAs: 'projectToolObservations[4]' },
  ]);
}, 45000);
