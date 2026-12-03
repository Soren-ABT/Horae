import { reasoningSidebarFixture } from './reasoning-sidebar.js';

/** Two phases and two public speeches per phase, including multi-byte and astral text. */
export function longDiscussion() {
  const view = reasoningSidebarFixture('report');
  const dialogue = view.unit.dialogue!;
  const pair = dialogue.rounds.find((round) => round.replies.A && round.replies.B)!;
  dialogue.rounds = Array.from({ length: 100 }, (_, i) => {
    const round = structuredClone(pair);
    round.generation = i;
    round.round = Math.floor(i / 2) + 1;
    round.phase = i % 2 === 0 ? 'DRAFT' : 'RESPOND';
    for (const seat of ['A', 'B'] as const) {
      const receipt = round.replies[seat]!;
      receipt.turnId = 'turn-' + i + seat;
      receipt.answer.proposal.message = '取样结果及其适用范围。🌱'.repeat(768) + receipt.turnId;
    }
    return round;
  });
  return view;
}
