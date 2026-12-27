import { expect, it } from 'vitest';
import {
  fitNativeHistory,
  replayNativeUser,
  withRetiredHistory,
} from '../packages/kernel/src/native-history-budget.js';
import { projectNativeSources } from '../packages/kernel/src/native-source-projection.js';
import { chatFormat } from '../packages/kernel/src/coding-chat-receipts.js';
import type { ContextSourceRef } from '../packages/contracts/src/context-runtime.js';

it('bounds retired history by the permission floor and only replays the original user bytes', () => {
  const turns = Array.from({ length: 13 }, (_, i) => ({
    operationId: 'op' + i,
    turnId: 'turn' + i,
    promptHash: 'p' + i,
    completionHash: 'c' + i,
    advertisedTools: ['never copy'],
  }));
  const seen: string[] = [];
  const lookup = (operationId: string) => {
    seen.push(operationId);
    if (operationId === 'op10') return;
    return {
      sourceArtifactHash: 'hash',
      frontier: { summary: operationId, nextSteps: [], unresolved: [] },
    };
  };
  const user = '  {"user":"保留原文 😀"}\n';
  expect(withRetiredHistory(user, turns, 8, 8, lookup)).toBe(user);
  expect(seen).toEqual([]);
  const message = withRetiredHistory(user, turns, 1, 12, lookup);
  expect(replayNativeUser(message)).toBe(user);
  expect(message).not.toContain('never copy');
  const { retiredHistory } = JSON.parse(message);
  expect(retiredHistory.retiredCount).toBe(11);
  expect(retiredHistory.recallable).toHaveLength(8);
  expect(retiredHistory.recallable[0].operationId).toBe('op4');
  expect(retiredHistory.notes).toHaveLength(3);
  expect(seen).toEqual(['op8', 'op9', 'op10', 'op11']);
  seen.length = 0;
  const bounded = JSON.parse(withRetiredHistory(user, turns, 10, 12, lookup));
  expect(bounded.retiredHistory.recallable).toHaveLength(2);
  expect(seen).toEqual(['op10', 'op11']);
});

it('keeps literal retained reads distinct from references and protects original source records', () => {
  const original: ContextSourceRef = {
    kind: 'tool',
    id: 'r',
    artifactHash: 'h',
    contentHash: 'h',
    exposure: 'CONTENT',
    offsetBytes: 0,
    lengthBytes: 10,
  };
  const current = [original];
  projectNativeSources(
    current,
    [original, original],
    new Set([JSON.stringify(['read', 'r', 'h'])]),
  );
  expect(current.map((s) => s.exposure)).toEqual(['REFERENCE', 'CONTENT']);
  const ref = JSON.stringify([chatFormat, 'tool', 'r', 'h']);
  const receipt = [original];
  projectNativeSources(receipt, [original, { ...original, contentHash: 'other' }], new Set([ref]));
  expect(receipt.map((s) => s.exposure)).toEqual(['REFERENCE', 'CONTENT']);
  expect(original.exposure).toBe('CONTENT');
});

it('spends compression savings only after retention, notes and pruning are frozen', () => {
  const project = (index: number) => ({
    user: String(index).repeat(60),
    results: [],
    completion: { version: 1 as const, provider: 'openai' as const, items: [], calls: [] },
  });
  const build = (_start: number, rows: Array<{ user: string }>, notes: boolean) => ({
    prompt: rows.map((r) => r.user).join('') + 'M'.repeat(50) + (notes ? 'notes' : ''),
    maxOutputTokens: 10,
  });
  let count = 0;
  const baseline = fitNativeHistory(0, 3, 185, project, build);
  const selected = fitNativeHistory(0, 3, 185, project, build, (request) => {
    count++;
    return { ...request, prompt: request.prompt.slice(65) };
  });
  expect(count).toBe(1);
  expect(baseline).toMatchObject({ start: 1, notes: true, estimated: 185 });
  expect(selected).toMatchObject({
    start: 1,
    notes: true,
    estimated: 120,
    pruning: baseline.pruning,
  });
  expect(
    fitNativeHistory(0, 3, 185, project, build, (r) => ({ ...r, prompt: r.prompt + 'x' })),
  ).toEqual(baseline);
  expect(
    fitNativeHistory(0, 3, 185, project, build, (r) => ({ ...r, maxOutputTokens: 1 })),
  ).toEqual(baseline);
  expect(
    fitNativeHistory(3, 3, 35, project, build, (r) => ({ ...r, prompt: r.prompt.slice(25) })),
  ).toMatchObject({ start: 3, notes: false, estimated: 35 });
});

it('fits a suffix of paired exchanges once each and does not let the cut notice displace input', () => {
  const seen = new Set<number>();
  let probes = 0;
  const fit = fitNativeHistory(
    6,
    1006,
    400,
    (index) => {
      if (seen.has(index)) throw new Error('Duplicate projection');
      seen.add(index);
      return {
        user: 'X'.repeat(8),
        completion: { provider: 'openai', version: 1, calls: [], items: [] },
        results: [],
      };
    },
    (_start, exchanges, notes) => {
      probes++;
      return {
        prompt: 'USER' + exchanges.map((e) => e.user).join('') + (notes ? 'optional notes' : ''),
        maxOutputTokens: 100,
      };
    },
  );
  expect(fit.estimated).toBe(400);
  expect(fit.start).toBe(969);
  expect(fit.notes).toBe(false);
  expect(fit.request.prompt).toBe('USER' + 'X'.repeat(296));
  expect(probes).toBeLessThanOrEqual(14);
  expect(seen.size).toBe(1000);
});

it('never reintroduces exchanges at or before the cleared boundary to fill unused capacity', () => {
  const fit = fitNativeHistory(
    113,
    113,
    100,
    () => {
      throw new Error('Cleared turn');
    },
    (_, exchanges, notes) => ({
      prompt: JSON.stringify({ exchanges, notes }),
      maxOutputTokens: 10,
    }),
  );
  expect(fit.start).toBe(113);
  expect(fit.notes).toBe(false);
});

it('tries smaller projections only for the nearest excluded pair and keeps the fitted suffix intact', () => {
  const projected: number[] = [];
  const fit = fitNativeHistory(
    7,
    10,
    4600,
    (index, _records, limits) => {
      projected.push(index);
      const id = String(index);
      return {
        user: id,
        completion: {
          provider: 'openai',
          version: 1,
          calls: [{ id, providerId: id, name: 'read', arguments: {} }],
          items: [],
        },
        results: [
          {
            callId: id,
            failed: false,
            content: id.repeat(
              limits ? limits.headBytes + limits.tailBytes : index === 9 ? 3000 : 24000,
            ),
          },
        ],
      };
    },
    (_start, exchanges, notes) => ({
      prompt: exchanges.map((e) => e.results[0]!.content).join('') + (notes ? 'notes' : ''),
      maxOutputTokens: 100,
    }),
  );
  expect(projected).toEqual([7, 8, 9, 8, 8]);
  expect(fit.start).toBe(8);
  expect(fit.request.prompt).toBe('8'.repeat(1024) + '9'.repeat(3000) + 'notes');
  expect(fit.estimated).toBeLessThanOrEqual(4600);
});
