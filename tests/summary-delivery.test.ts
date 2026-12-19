import { randomBytes, randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import {
  mergeAssistantPreview,
  previewNeedsBaseline,
} from '../apps/desktop/src/renderer/features/chat/assistant-preview.js';
import type { AssistantPreviewPage } from '../packages/contracts/src/assistant-preview.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';
import { AssistantPreview } from '../packages/control/src/assistant-preview.js';
import {
  authenticatedRequest,
  MAX_AUTHENTICATED_RESPONSE_BYTES,
  PipeAuthenticator,
} from '../packages/control/src/pipe-auth.js';
import { fitTaskMessagePage } from '../packages/control/src/task-message-page.js';
import {
  MAX_PUBLIC_REASONING_UNITS,
  settledReasoningSummaryDetails,
} from '../packages/providers/src/public-reasoning-summary.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';

const desktop = { readerId: randomUUID(), includeReasoningSummary: true } as const;
function cursor(page: AssistantPreviewPage) {
  return {
    ...desktop,
    operationId: page.operationId,
    afterSequence: page.nextSequence,
    afterReasoningSummarySequence: page.reasoningSummarySequence,
  };
}
function delta(text: string, index = 0) {
  return {
    type: 'native',
    provider: 'openai',
    raw: { type: 'response.reasoning_summary_text.delta', delta: text, summary_index: index },
  } as const;
}

it('sends one long baseline, then only new characters and versioned corrections', () => {
  const preview = new AssistantPreview('live');
  const text = '一段说明。'.repeat(11_000);
  preview.observe(delta(text, 1), 1);
  const first = preview.read(desktop)!;
  expect(first.reasoningSummary).toBe(text);
  preview.observe(delta('补充🙂', 1), 2);
  const suffix = preview.read(cursor(first))!;
  expect(suffix).not.toHaveProperty('reasoningSummary');
  expect(suffix.reasoningSummaryPatch).toEqual({ fromSequence: 1, text: '补充🙂' });
  const current = mergeAssistantPreview(first, suffix)!;
  expect(current.reasoningSummary).toBe(text + '补充🙂');
  expect(mergeAssistantPreview(current, suffix)).toBe(current);
  for (let i = 3; i < 103; i++) preview.observe({ type: 'text', delta: '答' }, i);
  const reply = preview.read(cursor(current))!;
  expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThan(600);
  const withBody = mergeAssistantPreview(current, reply)!;
  expect(withBody.reasoningSummary).toBe(current.reasoningSummary);
  expect(withBody.text).toBe('答'.repeat(100));
  const stale = { ...current, reasoningSummarySequence: 1 };
  expect(previewNeedsBaseline(stale, reply)).toBe(true);
  expect(mergeAssistantPreview(stale, reply)).toBe(stale);
  preview.observe(delta('开头'), 103);
  const correction = preview.read(cursor(withBody))!;
  expect(correction).not.toHaveProperty('reasoningSummaryPatch');
  expect(correction.reasoningSummary).toBe('开头\n\n' + current.reasoningSummary);
  expect(mergeAssistantPreview(withBody, correction)!.text).toBe(withBody.text);
  // A second reader missed a version. A legacy client never echoes a version.
  expect(preview.read({ ...cursor(first), readerId: randomUUID() })?.reasoningSummary).toBe(
    correction.reasoningSummary,
  );
  expect(
    preview.read({ ...desktop, operationId: 'live', afterSequence: 102 })?.reasoningSummary,
  ).toBe(correction.reasoningSummary);
  expect(
    preview.read({ readerId: randomUUID(), afterReasoningSummarySequence: 103 }),
  ).not.toHaveProperty('reasoningSummaryPatch');
  expect(preview.read({})).not.toHaveProperty('reasoningSummary');
});

it('keeps clipping separate from answer truncation and clears it on a corrected snapshot', () => {
  const preview = new AssistantPreview('live');
  const event = delta('摘'.repeat(MAX_PUBLIC_REASONING_UNITS + 5));
  preview.observe(event, 1);
  const first = preview.read(desktop)!;
  expect(first.reasoningSummaryTruncated).toBe(true);
  expect(first.truncated).toBe(false);
  expect(first.reasoningSummary).toHaveLength(MAX_PUBLIC_REASONING_UNITS);
  preview.observe(
    {
      type: 'native',
      provider: 'openai',
      raw: { type: 'response.reasoning_summary_text.done', text: '已核实' },
    },
    2,
  );
  const next = mergeAssistantPreview(first, preview.read(cursor(first))!)!;
  expect(next.reasoningSummary).toBe('已核实');
  expect(next).not.toHaveProperty('reasoningSummaryTruncated');
  preview.observe({ type: 'finish', reason: 'cancelled', nativeReason: null, usage: null }, 3);
  expect(mergeAssistantPreview(next, preview.read(cursor(next))!)).toBeNull();
});

it('reassembles 100,000 one-character deltas without re-sending any published prefix', () => {
  const preview = new AssistantPreview('burst');
  const part = delta('字');
  let current: AssistantPreviewPage | null = null;
  let delivered = 0;
  for (let sequence = 1; sequence <= 100_000; sequence++) {
    preview.observe(part, sequence);
    if (sequence % 50 !== 0) continue;
    const page = preview.read(current ? cursor(current) : desktop)!;
    delivered += (page.reasoningSummary ?? page.reasoningSummaryPatch?.text ?? '').length;
    current = mergeAssistantPreview(current, page);
  }
  expect(delivered).toBe(100_000);
  expect(current?.reasoningSummary).toBe('字'.repeat(100_000));
  expect(current?.reasoningSummaryTruncated).toBeUndefined();
});

it('retrieves the complete saved summary and explicit clipping flag from the result ledger', () => {
  const f = branchFixture();
  try {
    const details = settledReasoningSummaryDetails([delta('段落\n'.repeat(45000))]);
    const commit = f.engine.modelResult.bind(f.engine);
    vi.spyOn(f.engine, 'modelResult').mockImplementation((raw, facts) =>
      commit(raw, { ...facts, ...details }),
    );
    f.start();
    f.settle(f.issue(), proposal('candidate', '结论'));
    const saved = f.current().messages.at(-1)!;
    expect(saved.reasoningSummaryTruncated).toBe(true);
    expect(saved.reasoningSummary).toBe(details.reasoningSummary);
    expect(saved.excerpt).toBe('结论');
    expect(saved.truncated).toBe(false);
  } finally {
    f.close();
  }
});

it('walks oversized public pages in both directions over authenticated frames without skipped rows', async () => {
  const text = '摘'.repeat(120000);
  const source = Array.from({ length: 20 }, (_, i) => ({
    sequence: i * 7 + 3,
    turnId: String(i),
    kind: 'tool',
    reasoningSummary: text + i,
  }));
  const key = randomBytes(32);
  const identity = {
    protocolVersion: 1 as const,
    instanceId: 'test',
    dataDirHash: 'test',
    ownerEpoch: 1,
  };
  const server = new PipeAuthenticator(key, identity, async (_, raw) => {
    const { before, after, latest } = raw as { before?: number; after?: number; latest?: boolean };
    const messages = source.filter(
      (m) => m.sequence > (after ?? 0) && m.sequence < (before ?? Infinity),
    );
    const view = {
      messages,
      messagePage: {
        afterSequence: after ?? 0,
        atStart: !after,
        hasEarlier: !!after,
        latest: !!latest,
      },
      nextSequence: messages.at(-1)!.sequence,
      paperSearchTurnIds: messages.map((m) => m.turnId),
      hasMore: !!before,
      totalMessages: source.length,
    } as UserTaskView;
    return fitTaskMessagePage(view, before !== undefined);
  });
  const read = (cursor: object) =>
    authenticatedRequest<UserTaskView>(
      key,
      identity,
      async (input) => {
        const frame = await server.handle(input);
        expect(frame.byteLength).toBeLessThan(MAX_AUTHENTICATED_RESPONSE_BYTES);
        return frame;
      },
      'desktop.userTask',
      cursor,
    );
  const check = (view: UserTaskView) => {
    expect(view.totalMessages).toBe(source.length);
    expect(view.paperSearchTurnIds).toEqual(view.messages.map((m) => m.turnId));
    expect(view.nextSequence).toBe(view.messages.at(-1)!.sequence);
    expect(view.messages.length).toBeGreaterThan(0);
  };
  const latest = await read({ latest: true });
  check(latest);
  expect(latest.messagePage.hasEarlier).toBe(true);
  expect(latest.messagePage.afterSequence).toBe(latest.messages[0]!.sequence - 1);
  expect(latest.hasMore).toBe(false);
  const earlier = await read({ before: latest.messages[0]!.sequence });
  check(earlier);
  expect([...earlier.messages, ...latest.messages]).toEqual(source);
  const first = await read({ after: 0 });
  check(first);
  expect(first.hasMore).toBe(true);
  const forward = await read({ after: first.nextSequence });
  check(forward);
  expect([...first.messages, ...forward.messages]).toEqual(source);
});
