import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  hash,
  original,
  packet,
  path,
  receipt,
  reply,
  runScripted,
  type Wire,
} from './helpers/coding-chat-fixture.js';

const codec = 'codec.mjs',
  row = 'row.mjs',
  tally = 'tally.mjs';
const order = [codec, path, tally, row] as const;
const initial = {
  [path]: "export { total as answer } from './tally.mjs';\n",
  [tally]: [
    "import { parse } from './row.mjs';",
    'export function total(lines) {',
    '  return lines.map(parse).reduce((n, [quantity, cents]) => n + quantity * cents, 0n);',
    '}',
    '',
  ].join('\n'),
  [row]: "export { missing as parse } from './codec.mjs';\n",
  [codec]: "export const {decode} = {decode(line) { return line.split('@').map(BigInt); }};\n",
};
const fixed = {
  ...initial,
  [row]: initial[row].replace('missing', 'decode'),
  [codec]: [
    'export const {decode} = {',
    '  decode(line) {',
    "    if (!/^[0-9]+@[0-9]+$/.test(line)) throw new TypeError('invalid row');",
    "    return line.split('@').map(BigInt);",
    '  },',
    '};',
    '',
  ].join('\n'),
};

function repair(head: string, expectedRow: string) {
  return {
    expectedRevisionHash: head,
    edits: [
      { op: 'write', path: codec, expectedHash: head, content: fixed[codec] },
      {
        op: 'replace',
        path: row,
        expectedHash: expectedRow,
        oldText: 'missing',
        newText: 'decode',
      },
    ],
  };
}

function script(wires: Wire[]) {
  const step = wires.length,
    wire = wires.at(-1)!;
  if (step === 1) return reply(step, 'workspace_list', { cursor: 0, limit: 100 });
  if (step === 2) {
    const entry = receipt(wire).payload.entries[0];
    expect(entry).toMatchObject({ path, artifactHash: hash(original) });
    return reply(step, 'workspace_edit', {
      expectedRevisionHash: packet(wire).workspaceAccess.revisionHash,
      edits: Object.entries(initial).map(([name, content]) => ({
        path: name,
        op: name === path ? 'write' : 'create',
        content,
        expectedHash: name === path ? entry.artifactHash : null,
      })),
    });
  }
  if (step === 7 || step === 8) {
    const head = receipt(wires[2]!).nextRevisionHash;
    if (step === 7) {
      const checkpoint = JSON.parse(wire.messages.at(-1)!.content).codingCheckpoint;
      expect(checkpoint).toMatchObject({
        authority: 'guidance-only',
        matchingWholeFiles: 4,
        reviews: [{ kind: 'missing-export', caller: 5, i: 2, line: 1, column: 10 }],
      });
      // A stale second path must leave the first change uncommitted.
      return reply(step, 'workspace_edit', repair(head, hash(original)));
    }
    expect(receipt(wire)).toEqual({
      status: 'CONFLICT',
      code: 'WORKSPACE_FILE_CONFLICT',
      message: expect.stringContaining('edit 2'),
    });
    return reply(step, 'workspace_edit', repair(head, head));
  }
  const index = step < 7 ? step - 3 : step - 9;
  if (order[index])
    return reply(step, 'workspace_read', { path: order[index], offsetBytes: 0, maxBytes: 16384 });
  return reply(step);
}

// Run only this test's four fixed sources after independently verifying every
// file on disk. The simulated model has no execution grant or network access.
function verify(work: string) {
  for (const [name, source] of Object.entries(fixed))
    expect(readFileSync(join(work, name), 'utf8')).toBe(source);
  const probe = spawnSync(
    process.execPath,
    ['--permission', '--allow-fs-read=' + work, '--input-type=module', '-'],
    {
      cwd: work,
      windowsHide: true,
      timeout: 5000,
      encoding: 'utf8',
      input: [
        "import { answer } from './answer.mjs';",
        "import assert from 'node:assert/strict';",
        'assert.equal(answer([]), 0n);',
        "assert.equal(answer(['3@120', '2@80', '3@120']), 880n);",
        "assert.equal(answer(['9007199254740993@2']), 18014398509481986n);",
        "for (const bad of ['3.5@1', '-1@5', '1@', '1@@3']) assert.throws(() => answer(['1@2',bad]), TypeError);",
        "console.log('verified');",
      ].join('\n'),
    },
  );
  expect(probe.error).toBeUndefined();
  expect(probe.status, probe.stderr).toBe(0);
  expect(probe.stdout.trim()).toBe('verified');
}

it('repairs a broken re-export in a four-file project after a conflicting two-file transaction', async () => {
  const { wires, result } = await runScripted(
    script,
    'Create codec.mjs, row.mjs and tally.mjs. Expose the total as answer in answer.mjs. Sum unsigned quantity@cents rows with exact BigInt arithmetic. Reject malformed rows. Check the four files.',
    16,
    verify,
  );
  expect(result.run.reason).toBe('DELIVERED');
  expect(wires).toHaveLength(13);
  expect(result.toolRequests.map((r) => r.resultStatus)).toEqual([
    ...Array(6).fill('OK'),
    'CONFLICT',
    ...Array(5).fill('OK'),
  ]);
  for (const [i, next] of wires.slice(1).entries()) {
    const before = wires[i]!;
    expect(next.tools).toEqual(before.tools);
    expect(next.messages.slice(0, before.messages.length)).toEqual(before.messages);
  }
  for (const [step, pin, paths] of [
    [2, '@1', order],
    [8, '@7', [codec, row]],
  ] as const) {
    const after = wires[step]!;
    const active = receipt(after);
    expect(active.nextRevisionHash).toBe(pin);
    expect(active.updated).toHaveLength(paths.length);
    expect(active.updated).toEqual(expect.arrayContaining([...paths]));
    // Only the assistant's actual edit may carry its source body.
    const increment = after.messages.slice(wires[step - 1]!.messages.length);
    expect(increment[0]?.tool_calls?.[0]?.function.name).toBe('workspace_edit');
    const tail = JSON.stringify(increment.slice(1));
    expect(tail).not.toContain('return line.split');
    expect(Buffer.byteLength(tail)).toBeLessThan(1024);
  }
  const commands = result.toolRequests.filter((r) => r.call.name === 'workspace.edit');
  const conflict = commands[1]!.call.arguments as { expectedRevisionHash: string };
  expect(conflict.expectedRevisionHash).toMatch(/^[a-f0-9]{64}$/);
  expect(commands[2]!.call.arguments).toMatchObject({
    expectedRevisionHash: conflict.expectedRevisionHash,
    edits: [
      { path: codec, expectedHash: hash(initial[codec]) },
      { path: row, expectedHash: hash(initial[row]) },
    ],
  });
  for (const [i, name] of order.entries()) {
    expect(receipt(wires[3 + i]!).payload).toMatchObject({
      path: name,
      text: initial[name],
    });
    expect(receipt(wires[9 + i]!).payload).toMatchObject({
      path: name,
      text: fixed[name],
    });
  }
  const afterRepair = wires.at(-1)!.messages.slice(wires[8]!.messages.length);
  expect(JSON.stringify(afterRepair)).not.toContain('missing-export');
}, 45000);
