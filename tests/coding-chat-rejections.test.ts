import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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

it('points to a malformed literal sibling without retrying the refused pin or modifying the second file', async () => {
  const other = 'export const offset = 4;\n';
  const { wires, result, saved } = await runScripted(
    (history) => {
      const i = history.length;
      if (i === 1 || i === 4)
        return reply(i, 'workspace_read', { path, offsetBytes: 0, maxBytes: 16384 });
      const revision = packet(history[0]!).workspaceAccess.revisionHash;
      if (i === 2)
        return reply(i, 'workspace_edit', {
          expectedRevisionHash: revision,
          edits: [
            { op: 'write', path, expectedHash: '@9', content: first },
            {
              op: 'patch',
              path: 'helper.mjs',
              expectedHash: hash(other),
              hunks: [{ oldText: '', newText: 'private-test-value' }],
            },
          ],
        });
      if (i === 3) return reply(i, 'workspace_edit', write(revision, hash(original), final));
      return reply(i);
    },
    'Update answer.mjs to export the value 42. Leave helper.mjs unchanged and check the saved file.',
    9,
    (work) => expect(readFileSync(join(work, 'helper.mjs'), 'utf8')).toBe(other),
    original,
    { 'helper.mjs': other },
  );
  expect(wires).toHaveLength(5);
  expect(result.run.reason).toBe('DELIVERED');
  expect(saved).toBe(final);
  const error = receipt(wires[2]!);
  expect(error).toMatchObject({
    status: 'INVALID_ARGUMENTS',
    retry: expect.stringContaining('edits[1].hunks[0].oldText'),
  });
  expect(error.retry).not.toMatch(/private-test-value|helper.mjs|workspace_read/);
  expect(result.toolRequests.map((r) => r.call.name)).toEqual([
    'workspace.read',
    'workspace.edit',
    'workspace.read',
  ]);
  expect(receipt(wires[3]!)).toMatchObject({ status: 'OK', nextRevisionHash: '@1' });
  expect(receipt(wires[4]!).payload.text).toBe(final);
  for (const [i, w] of wires.slice(1).entries()) {
    const prefix = wires[i]!.messages;
    expect(w.messages.slice(0, prefix.length)).toEqual(prefix);
  }
});

// A real working copy and real proposal admission, with scripted replies only.
// Rejected batches must never advance @n, edit a file, or force a fresh read.
it.each(['missing operation', 'reused path'])(
  'recovers from a %s in a literal batch and commits exactly the corrected call',
  async (fault) => {
    const { wires, saved, result } = await runScripted((history) => {
      const i = history.length;
      if (i === 1 || i === 4)
        return reply(i, 'workspace_read', { path, offsetBytes: 0, maxBytes: 16384 });
      const expectedRevisionHash = packet(history[0]!).workspaceAccess.revisionHash;
      const expectedHash = hash(original);
      if (i === 2) {
        const edit = { op: 'write', path, expectedHash, content: first };
        return reply(i, 'workspace_edit', {
          expectedRevisionHash,
          edits:
            fault === 'missing operation'
              ? [{ path, expectedHash, content: first }]
              : [edit, { ...edit, content: final }],
        });
      }
      if (i === 3)
        return reply(i, 'workspace_edit', write(expectedRevisionHash, expectedHash, final));
      return reply(i);
    });
    expect(result.run.reason).toBe('DELIVERED');
    expect(wires).toHaveLength(5);
    expect(saved).toBe(final);
    expect(result.toolRequests.map((r) => [r.call.name, r.resultStatus])).toEqual([
      ['workspace.read', 'OK'],
      ['workspace.edit', 'OK'],
      ['workspace.read', 'OK'],
    ]);
    expect(result.toolRequests[1]!.call.arguments).toEqual(
      write(packet(wires[0]!).workspaceAccess.revisionHash, hash(original), final),
    );
    const error = receipt(wires[2]!);
    expect(error).toMatchObject({ status: 'INVALID_ARGUMENTS', executed: false });
    if (fault === 'missing operation') {
      expect(error.reason).toMatch(/edits\[0\] missing op.*advertised ops only/);
      expect(error.parserOps).toContain('create|write|replace|delete|append|patch');
    } else {
      expect(error.reason).toMatch(/One edit per path.*one patch/);
      expect(error.samePath).toEqual([0, 1]);
    }
    expect(error).not.toHaveProperty('nextRevisionHash');
    expect(receipt(wires[3]!)).toMatchObject({ status: 'OK', nextRevisionHash: '@1' });
    expect(receipt(wires[4]!).payload.text).toBe(final);
    for (const [i, wire] of wires.slice(1).entries()) {
      const before = wires[i]!.messages;
      expect(wire.messages.slice(0, before.length)).toEqual(before);
    }
  },
);
