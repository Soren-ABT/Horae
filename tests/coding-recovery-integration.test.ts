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

const read = (i: number) => reply(i, 'workspace_read', { path, offsetBytes: 0, maxBytes: 16384 });
function begin(history: Wire[]) {
  const n = history.length;
  return n === 2
    ? reply(
        n,
        'workspace_edit',
        write(packet(history[0]!).workspaceAccess.revisionHash, hash(original), first),
      )
    : read(n);
}

function verifyRefusal(history: Wire[]) {
  const before = history[3]!,
    after = history[4]!;
  expect(receipt(before).payload.text).toBe(first);
  expect(receipt(after)).toMatchObject({
    status: 'FAILED',
    reason: 'READ_ALREADY_VISIBLE',
    reuse: 2,
    atRefusal: expect.stringContaining('stop'),
  });
  expect(after.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id)).toEqual([
    'call_1',
    'call_2',
    'call_3',
    'call_4',
  ]);
  for (const m of after.messages)
    if (m.role === 'user') expect(JSON.parse(m.content)).not.toHaveProperty('readRecovery');
  for (let i = 1; i < history.length; i++) {
    const previous = history[i - 1]!,
      current = history[i]!;
    expect(current.messages.slice(0, previous.messages.length)).toEqual(previous.messages);
    expect(current.tools).toEqual(previous.tools);
  }
}

it('uses a refused read as a reference without invalidating the last edit or repeating the read', async () => {
  const { wires, saved, result } = await runScripted((history) => {
    const n = history.length;
    if (n <= 4) return begin(history);
    if (n === 5) return reply(n, 'workspace_edit', write('@1', '@1', final));
    if (n === 6) return read(n);
    return reply(n);
  });
  expect(result.run.reason).toBe('DELIVERED');
  expect(saved).toBe(final);
  expect(wires).toHaveLength(7);
  verifyRefusal(wires);
  expect(receipt(wires[5]!)).toMatchObject({
    status: 'OK',
    nextRevisionHash: '@3',
    updated: [path],
  });
  expect(receipt(wires[6]!).payload.text).toBe(final);
  expect(
    result.toolRequests.filter((t) => t.resultStatus === 'OK').map((t) => t.call.name),
  ).toEqual([
    'workspace.read',
    'workspace.edit',
    'workspace.read',
    'workspace.edit',
    'workspace.read',
  ]);
}, 45000);

it('stops a second identical refusal on the same revision before another provider request', async () => {
  const { wires, saved, result } = await runScripted((history) =>
    history.length <= 5 ? begin(history) : reply(history.length),
  );
  expect(result.run.reason).toBe('READ_LOOP_STALLED');
  expect(saved).toBe(first);
  expect(wires).toHaveLength(5);
  verifyRefusal(wires);
  expect(
    result.toolRequests.filter((t) => t.resultStatus === 'OK').map((t) => t.call.name),
  ).toEqual(['workspace.read', 'workspace.edit', 'workspace.read']);
}, 45000);
