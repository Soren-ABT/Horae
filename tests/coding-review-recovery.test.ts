import { expect, it } from 'vitest';
import {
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

// Inert, synthetic source only. Observe the real Chat messages and saved
// bytes. Do not import the project or interpret a hint as a successful test.
const peer = 'roll.mjs';
const roll = [
  'export class Roll {',
  '  constructor(start) { this.next = start; }',
  '  take(tickets) {',
  '    this.next += tickets.length;',
  '    return tickets;',
  '  }',
  '}',
].join('\n');

const desk = [
  "import { Roll } from './roll.mjs';",
  'export class Desk {',
  '  constructor(start) { this.roll = new Roll(start); this.next = start; }',
  '  save() { return {resume: this.next}; }',
  '  accept(ticketList) {',
  '    const tickets = this.roll.take(ticketList);',
  '    for (const {voided, number} of tickets) {',
  '      if (voided) continue;',
  '      if (!Number.isInteger(number)) throw Error();',
  '      this.next = number;',
  '    }',
  '  }',
  '}',
].join('\n');

const staged = desk
  .replace(
    'const tickets = this.roll.take(ticketList);',
    'const draft = new Roll(this.next);\n    const tickets = draft.take(ticketList);',
  )
  .replace(
    '      this.next = number;\n    }',
    '    }\n    this.roll = draft;\n    this.next = draft.next;',
  );

function check(wire: Wire) {
  const message = wire.messages.at(-1)!;
  expect(message.role).toBe('user');
  return JSON.parse(message.content).codingCheckpoint;
}

function read(step: number, file = path) {
  return reply(step, 'workspace_read', { path: file, offsetBytes: 0, maxBytes: 16384 });
}

it('keeps a cross-file finding actionable through a refused reread and retires it after a staged edit', async () => {
  const { wires, result, saved } = await runScripted((history) => {
    const i = history.length,
      wire = history.at(-1)!;
    if (i === 1) return read(i);
    if (i === 2)
      return reply(i, 'workspace_edit', {
        expectedRevisionHash: packet(wire).workspaceAccess.revisionHash,
        edits: [
          { op: 'write', path, expectedHash: hash(original), content: desk },
          { op: 'create', path: peer, expectedHash: null, content: roll },
        ],
      });
    if (i === 3 || i === 8) return read(i, peer);
    if (i === 4 || i === 7) return read(i);
    if (i === 5) {
      const advice = check(wire);
      expect(advice).toMatchObject({
        authority: 'guidance-only',
        matchingWholeFiles: 2,
        skippedUpdate: { continueLine: 8, writeLine: 10 },
      });
      expect(advice.reviews[0]).toEqual({
        i: 2,
        writeLine: 4,
        caller: 3,
        callLine: 6,
        failureLine: 9,
      });
      expect(JSON.stringify(advice)).not.toMatch(/roll\.mjs|answer\.mjs|voided|ticketList/);
      return read(i);
    }
    if (i === 6) {
      expect(receipt(wire)).toMatchObject({
        reason: 'READ_ALREADY_VISIBLE',
        reuse: 3,
        status: 'FAILED',
      });
      const previous = history[4]!.messages;
      expect(wire.messages.slice(0, previous.length)).toEqual(previous);
      return reply(i, 'workspace_edit', write('@1', '@1', staged));
    }
    return reply(i);
  }, 'Create roll.mjs, track tickets in a Desk in answer.mjs and check both files. Validate before publishing progress.');
  expect(result.run.reason).toBe('DELIVERED');
  expect(wires).toHaveLength(9);
  expect(saved).toBe(staged);
  expect(
    result.toolRequests.filter((r) => r.resultStatus === 'OK').map((r) => r.call.name),
  ).toEqual([
    'workspace.read',
    'workspace.edit',
    'workspace.read',
    'workspace.read',
    'workspace.edit',
    'workspace.read',
    'workspace.read',
  ]);
  expect(result.toolRequests[5]?.call.arguments).toMatchObject({
    edits: [{ path, expectedHash: hash(desk), content: staged }],
  });
  const fresh = wires.at(-1)!.messages.slice(wires[5]!.messages.length);
  expect(JSON.stringify(fresh)).not.toMatch(/skippedUpdate|failureLine|continueLine/);
}, 45000);

it('points at the reachable const write, preserves the edit receipt after a skipped read and clears a corrected diagnostic', async () => {
  const source = 'export const answer = 1;\nif (false) answer++;\nanswer = 42;\n';
  const fixed = 'export const answer = 42;\n';
  const { wires, saved, result } = await runScripted((history) => {
    const i = history.length,
      wire = history.at(-1)!;
    if (i === 1 || i === 3 || i === 6) return read(i);
    if (i === 2)
      return reply(
        i,
        'workspace_edit',
        write(packet(wire).workspaceAccess.revisionHash, hash(original), source),
      );
    if (i === 4) {
      expect(check(wire)).toMatchObject({
        authority: 'guidance-only',
        diagnostics: [{ kind: 'const-write', changeIndex: 0, line: 3, column: 1 }],
      });
      return read(i);
    }
    if (i === 5) {
      expect(receipt(wire)).toMatchObject({
        status: 'FAILED',
        reason: 'READ_ALREADY_VISIBLE',
        reuse: 2,
      });
      return reply(i, 'workspace_edit', write('@1', '@1', fixed));
    }
    return reply(i);
  });
  expect(wires).toHaveLength(7);
  expect(saved).toBe(fixed);
  expect(result.run.reason).toBe('DELIVERED');
  expect(receipt(wires.at(-1)!).payload.text).toBe(fixed);
  expect(JSON.stringify(wires.at(-1)!.messages.slice(wires[4]!.messages.length))).not.toContain(
    'const-write',
  );
}, 45000);
