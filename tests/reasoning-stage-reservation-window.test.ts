import { expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type {
  BilateralDialogueState,
  DialogueStageReport,
} from '../packages/contracts/src/reasoning-dialogue.js';
import {
  projectStageWindow,
  recordStageExposure,
  recordStageNote,
  unreadReservationIds,
  validateStageRead,
} from '../packages/kernel/src/directed-dialogue-stage-window.js';

function reservations() {
  return Array.from({ length: 23 }, (_, i) => ({
    ref: 'claim#cost',
    id: 'review-' + i + '#reservation-1',
    reviewTurnId: 'review-' + i,
    impact: 'LIMITS_CONCLUSION' as const,
    reason: '引号“成本”与换行\n及非BMP符号🧪的不同解释。'.repeat(8) + i,
  }));
}
function offer(turnId: string) {
  const proposal: DialogueStageReport['proposal'] = {
    kind: 'PROPOSE',
    actionKind: 'REVIEW',
    nextStep: '复核统计口径。',
    use: '公开评价。',
    items: [{ requirement: 'q1', refs: ['claim#cost'], status: 'ANSWERED' }],
    reservations: [
      {
        ref: 'claim#cost',
        impact: 'LIMITS_CONCLUSION',
        reason: '预处理成本对两种方法的影响不同。'.repeat(50),
      },
    ],
  };
  return { turnId, proposal, reservationIds: [turnId + '#reservation-1'] };
}

it('reads every reservation including #17 by immutable Unicode offsets and credits only complete records to each seat', () => {
  const pending = reservations();
  const fields = { pendingStageReservations: pending };
  const state: Pick<BilateralDialogueState, 'phase' | 'rounds' | 'reads'> = {
    phase: 'DRAFT',
    rounds: [],
  };
  const id = pending[16]!.id;
  const addressed = new Set([id]);
  let packet = projectStageWindow(fields, undefined, 1400);
  const first = packet.pendingStageReservationsPage!;
  recordStageExposure(state, 'A', packet);
  expect(unreadReservationIds(state, 'A', pending, addressed)).toEqual([id]);
  let text = first.content;
  let page = first;
  while (page.nextOffset !== null) {
    const request = {
      kind: 'stage_reservations' as const,
      version: first.version,
      offset: page.nextOffset,
    };
    validateStageRead(fields, request);
    packet = projectStageWindow(fields, request, 1400);
    page = packet.pendingStageReservationsPage!;
    expect(Buffer.byteLength(canonicalJson(packet))).toBeLessThanOrEqual(1400);
    recordStageExposure(state, 'A', packet);
    text += page.content;
  }
  expect(text).toBe(canonicalJson(pending));
  expect(unreadReservationIds(state, 'A', pending, addressed)).toEqual([]);
  expect(unreadReservationIds(state, 'B', pending, addressed)).toEqual([id]);
  expect(() =>
    validateStageRead(
      { pendingStageReservations: pending.slice(1) },
      { kind: 'stage_reservations', version: first.version, offset: 0 },
    ),
  ).toThrow();
});

it('keeps a cumulative reading note in one seat and current version, independently of page coverage', () => {
  const fields = { stageOffer: offer('offer-first'), pendingStageReservations: [] };
  const state: Pick<BilateralDialogueState, 'reads'> = {};
  const first = projectStageWindow(fields, undefined, 650);
  const source = first.stageOfferPage!;
  const request = {
    kind: 'stage_offer' as const,
    turnId: source.turnId,
    offset: source.nextOffset!,
    note: '①成本定义还需核对',
  };
  recordStageNote(state, 'B', request, first);
  const b = projectStageWindow(fields, request, 700, state.reads?.B?.stageNote);
  expect(b.stageReadingNote).toMatchObject({
    version: source.turnId,
    summary: request.note,
    offset: 0,
    end: request.offset,
  });
  expect(state.reads?.B?.stageRead).toBeUndefined();
  expect(
    projectStageWindow(fields, request, 700, state.reads?.A?.stageNote).stageReadingNote,
  ).toBeUndefined();
  expect(
    projectStageWindow(
      { ...fields, stageOffer: offer('offer-revised') },
      undefined,
      700,
      state.reads?.B?.stageNote,
    ).stageReadingNote,
  ).toBeUndefined();
  const next = b.stageOfferPage!;
  recordStageNote(
    state,
    'B',
    { ...request, offset: next.nextOffset!, note: '①成本口径；②新材料限制外推。' },
    b,
  );
  expect(state.reads?.B?.stageNote).toMatchObject({
    summary: '①成本口径；②新材料限制外推。',
    offset: next.offset,
  });
});
