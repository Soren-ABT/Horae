import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ActivityEntry } from '../packages/contracts/src/activity.js';
import { markerWindow } from '../apps/desktop/src/renderer/features/chat/transcript-outline-model.js';
import { nextPosition } from '../apps/desktop/src/renderer/features/chat/transcript-motion.js';
import {
  readSummary,
  presentReadSequences,
} from '../apps/desktop/src/renderer/features/chat/read-sequence.js';
import type { TranscriptEntry } from '../apps/desktop/src/renderer/features/chat/assistant-preview.js';

const receipt = (id: string, extra: Partial<ActivityEntry> = {}): ActivityEntry => ({
  id,
  tool: 'workspace.read',
  kind: 'tool',
  taskId: 'a',
  turnId: id,
  status: 'OK',
  target: 'a.md',
  files: [],
  reason: null,
  durationMs: 24,
  startedAt: null,
  endedAt: null,
  ...extra,
});

describe('reading and returning to a reply', () => {
  it('keeps the current marker visible at each end and in long pages', () => {
    for (const total of [1, 6, 48, 1000]) {
      for (let i = 0; i < total; i++) {
        const start = markerWindow(total, i, 12);
        expect(
          i >= start && i < start + 12 && start >= 0 && start + Math.min(12, total) <= total,
        ).toBe(true);
      }
    }
  });
  it('advances monotonically at different frame rates and rests at the last pixel', () => {
    for (const step of [7, 16, 34, 125]) {
      let position = 12.5;
      for (const end of [48, 51, 143, 258]) {
        for (let time = 0; time < 300 && position < end; time += step) {
          const next = nextPosition(position, end, step);
          expect(next).toBeGreaterThan(position);
          expect(next).toBeLessThanOrEqual(end);
          position = next;
        }
        expect(position).toEqual(end);
      }
    }
  });
  it('summarizes actual reads, not unknown requests, other tasks, or writes', () => {
    const first = receipt('one');
    expect(
      readSummary([
        first,
        first,
        receipt('project', { tool: 'project.read' }),
        receipt('search', { tool: 'net.search' }),
      ]),
    ).toBe('已读取 2 个文件，搜索了 1 次');
    for (const change of [
      { status: 'RUNNING' },
      { status: 'DENIED' },
      { status: 'FAILED' },
      { reason: 'read error' },
      { tool: 'project.edit' },
      { tool: 'workspace.run' },
      { tool: 'mcp.call' },
      { taskId: 'b' },
      { pendingState: 'RECOVERY_REQUIRED' },
    ] as Partial<ActivityEntry>[]) {
      expect(readSummary([first, receipt('two', change)])).toBeUndefined();
    }
    expect(readSummary([receipt('one', { target: null })])).toBeUndefined();
    expect(readSummary([])).toBeUndefined();
  });
  it('folds settled observations without losing adjacent changes or the reply', () => {
    const ids = ['a', 'b'];
    const bursts = {
      runs: new Map(
        ids.map((id) => [
          id,
          [{ group: { turnId: id, entries: [receipt(id), receipt(id + '2')] }, note: null }],
        ]),
      ),
      inside: new Set<string>(),
      narration: new Map<string, string>(),
    };
    const entries = [
      ...ids.map((id) => ({ id, role: 'assistant', kind: 'tool' })),
      { id: 'c', kind: 'answer', excerpt: 'done', role: 'assistant' },
    ] as TranscriptEntry[];
    const render = (changes?: Map<string, string[]>) =>
      renderToStaticMarkup(
        createElement(
          'main',
          null,
          ...presentReadSequences(entries, ['first', 'second', 'done'], bursts, changes),
        ),
      );
    expect(render()).toContain('aria-expanded="false"');
    const changed = render(new Map([['a', ['changed']]]));
    expect(changed).not.toContain('read-sequence-toggle');
    expect(changed.replace(/<[^>]+>/g, '')).toBe('firstchangedseconddone');
    entries.pop();
    expect(render()).not.toContain('read-sequence-toggle');
  });
});
