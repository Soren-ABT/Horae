import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  hash,
  original,
  packet,
  path,
  reply,
  replyBatch,
  runScripted,
  write,
} from './helpers/coding-chat-fixture.js';

const twin = 'twin.mjs';
const source = '\uFEFFexport const twin = 1;\r\n';
const unchanged = 'WORKSPACE_NO_CHANGE';
const missing = 'WORKSPACE_REPLACE_NOT_UNIQUE';

it.each([
  { change: 'order only', before: unchanged, after: 'EDIT_LOOP_STALLED' },
  { change: 'corrected replacement', before: unchanged, after: 'OK' },
  { change: 'new anchor with identical bytes', before: unchanged, after: unchanged },
  { change: 'order of a missing anchor', before: missing, after: missing },
  { change: 'single call first', before: unchanged, after: unchanged },
  { change: 'single call second', before: unchanged, after: unchanged },
  { change: 'patch order only', before: unchanged, after: 'EDIT_LOOP_STALLED' },
  { change: 'patch corrected', before: unchanged, after: 'OK' },
  { change: 'patch new anchor', before: unchanged, after: unchanged },
])(
  'checks a reversed two-file retry with $change',
  async ({ change, before, after }) => {
    const patch = change.startsWith('patch ');
    const marker = patch ? /^v4\./ : /^v3\./;
    const { wires, result, saved } = await runScripted(
      (history) => {
        const i = history.length;
        if (i === 1) return reply(i, 'workspace_list', { cursor: 0, limit: 100 });
        if (i === 2)
          return reply(i, 'workspace_edit', {
            expectedRevisionHash: packet(history.at(-1)!).workspaceAccess.revisionHash,
            edits: [{ op: 'create', path: twin, content: source, expectedHash: null }],
          });
        if (i === 3 || i === 4)
          return reply(i, 'workspace_read', {
            path: i === 3 ? path : twin,
            offsetBytes: 0,
            maxBytes: 16384,
          });
        if (i !== 5 && i !== 6) return reply(i);

        const retry = i === 6;
        const anchor = retry && change.includes('new anchor') ? '= 1;' : '1;';
        const first = write('@1', hash(original), original);
        const replacement = {
          oldText: before === missing ? 'absent' : anchor,
          newText: retry && after === 'OK' ? '2;' : anchor,
        };
        const hunks = [{ oldText: 'export const', newText: 'export const' }, replacement];
        if (retry) hunks.reverse();
        const second = {
          expectedRevisionHash: '@1',
          edits: [
            {
              path: twin,
              expectedHash: retry ? hash(source) : '@1',
              ...(patch ? { op: 'patch', hunks } : { op: 'replace', ...replacement }),
            },
          ],
        };
        const pair = retry ? [second, first] : [first, second];
        if (change === (retry ? 'single call second' : 'single call first'))
          return reply(i, 'workspace_edit', {
            expectedRevisionHash: '@1',
            edits: pair.map((entry) => entry.edits[0]),
          });
        return replyBatch(
          i,
          pair.map((args) => ['workspace_edit', args] as const),
        );
      },
      'Check the values in both modules and save the requested change.',
      10,
      (work) =>
        expect(readFileSync(join(work, twin), 'utf8')).toBe(
          after === 'OK' ? source.replace('1;', '2;') : source,
        ),
    );

    expect(saved).toBe(original);
    const outputs = (step: number) =>
      wires[step]!.messages.slice(wires[step - 1]!.messages.length)
        .filter((m) => m.role === 'tool')
        .map((m) => JSON.parse(m.content));
    const prior = outputs(5);
    expect(prior[0]).toMatchObject({ status: 'CONFLICT', code: before });
    if (change !== 'single call first') expect(prior[0].atomicEdit).toMatch(marker);
    const last = result.toolRequests.at(-1)!;
    if (after === 'EDIT_LOOP_STALLED') {
      expect(wires).toHaveLength(6);
      expect(result.run.reason).toBe(after);
      expect(last).toMatchObject({
        state: 'FAILED',
        reason: after,
        attempt: 0,
        resultStatus: null,
      });
      return;
    }
    expect(result.run.reason).not.toBe('EDIT_LOOP_STALLED');
    expect(last.resultStatus).toBe(after === 'OK' ? 'OK' : 'CONFLICT');
    const next = outputs(6);
    expect(next[0]).toMatchObject(
      after === 'OK'
        ? { status: 'OK', updated: [twin], nextRevisionHash: '@5' }
        : { status: 'CONFLICT', code: after },
    );
    if (change !== 'single call second') expect(next[0].atomicEdit).toMatch(marker);
    if (before === missing) {
      expect(prior[0].message).toContain('Edit 2');
      expect(next[0].message).toContain('Edit 1');
    }
  },
  45_000,
);
