import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReasoningDetails } from '../apps/desktop/src/renderer/reasoning-ui.js';
import type { UserReasoningView } from '../packages/contracts/src/reasoning-assist.js';

afterEach(() => vi.unstubAllGlobals());
function view(origin: 'AUTO' | 'MANUAL', consumed = false): UserReasoningView {
  const hash = 'a'.repeat(64);
  const modelBinding = {
    provider: 'openai',
    model: 'offline-only',
    revision: 1,
    connectionId: 'offline',
    connectionRevision: 1,
    endpoint: 'https://api.openai.com/v1',
    adapterProfile: 'text-single-standard-no-tools-v1',
    priceProfileId: 'historical-price',
    priceProfileRevision: 1,
    priceProfileHash: hash,
  };
  return {
    unit: {
      taskId: 'task',
      workUnitId: 'unit',
      origin,
      revision: 4,
      epoch: 1,
      question: 'Check the supplied intermediate claim.',
      state: 'RETURNED',
      waitReason: null,
      reason: null,
      configArtifactHash: hash,
      maxCalls: 1,
      callsAllocated: 1,
      slot: { modelBinding },
      frontier: null,
      candidate: { turnId: 'candidate', artifactHash: hash, reportArtifactHash: hash },
      checks: [
        {
          id: 'check',
          status: 'PASS',
          reason: 'Historical human judgment only.',
          artifactHash: hash,
        },
      ],
      userMessages: [],
    },
    view: { task: { budgetUnit: 'microUSD', modelBinding } },
    run: null,
    stages: [],
    usage: { spent: 10, reserved: 0, unknown: 0 },
    activeOperations: [],
    allowedActions: {
      answer: false,
      pause: false,
      resume: false,
      cancel: !consumed,
      check: !consumed,
      handoff: !consumed,
      adopt: !consumed,
    },
    autoAdvisory:
      origin === 'AUTO'
        ? {
            triggerId: 'trigger',
            workUnitId: 'unit',
            status: 'DISPOSITIONED',
            assurance: 'UNVERIFIED_ADVISORY',
            checkCoverage: 'NONE',
            disposition: {
              decision: 'USE_AS_HYPOTHESIS',
              reason: 'This remains a hypothesis, not a verified fact.',
              artifactHash: hash,
            },
          }
        : null,
    handoffs: [{ id: 'handoff', freshness: 'CURRENT', artifactHash: hash }],
    adoptions: consumed
      ? [
          {
            id: 'adoption',
            handoffId: 'handoff',
            decision: 'INCLUDE',
            reason: 'Consume only within the stated scope.',
            freshness: 'CURRENT',
            artifactHash: hash,
          },
        ]
      : [],
  } as unknown as UserReasoningView;
}
const render = (data: UserReasoningView) => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  return renderToStaticMarkup(
    createElement(ReasoningDetails, {
      data,
      busy: false,
      onMutate: () => {},
      onArtifact: () => {},
    }),
  );
};
describe('reasoning assurance and consumed UI projection', () => {
  it('keeps an automatic advisory unverified even if contradictory manual capabilities or check records are supplied', () => {
    const html = render(view('AUTO'));
    expect(html).toContain('自动诊断建议 · 未独立验证 · 无检查覆盖');
    expect(html).toContain('作为待验证假设使用');
    expect(html).toContain('This remains a hypothesis, not a verified fact.');
    for (const forbidden of [
      '人工检查结论',
      '保存人工检查',
      '交回当前任务',
      '记录结论处置',
      '检查通过',
    ])
      expect(html).not.toContain(forbidden);
  });
  it('retains consumed manual receipts while removing further check, handoff and adoption forms', () => {
    const html = render(view('MANUAL', true));
    expect(html).toContain('Historical human judgment only.');
    expect(html).toContain('Consume only within the stated scope.');
    expect(html).toContain('人工判断，非自动证明');
    for (const forbidden of ['保存人工检查', '交回当前任务', '记录结论处置'])
      expect(html).not.toContain(forbidden);
  });
});
