import type {
  DialogueAnswer,
  DialogueClaimCheck,
  DialogueFocus,
  DialogueIntent,
  DialogueReport,
} from '../../packages/contracts/src/reasoning-dialogue.js';

export const replayIntent = (purpose: DialogueIntent['purpose']): DialogueIntent => ({
  purpose,
  stageGoal: purpose === 'EXPLORE' ? 'OPTIONS' : 'DECISION',
  subject: '共享资源的约束',
  deliverable: '给出约束下的判断',
  requirements: ['给出适用条件'],
});
export const replayRouting = (purpose: DialogueIntent['purpose']) => ({
  intent: replayIntent(purpose),
  relation: 'START',
  affected: [],
});
export interface ReplayPacket {
  seat: 'A' | 'B';
  phase: string;
  purpose: DialogueIntent['purpose'];
  intent?: DialogueIntent;
  stageOffer?: { turnId: string };
  claims: Array<{ ref: string; seat?: 'A' | 'B'; kind: string; text: string }>;
  focus?: Pick<DialogueFocus, 'id' | 'pointRef' | 'method' | 'check'>;
  requiredReplies: string[];
  discussion: { number: number };
}
// Answer using the same public references and focus that a seat actually received.
export function checkPeerClaims(
  p: ReplayPacket,
  answer: DialogueAnswer,
  example: (claim: ReplayPacket['claims'][number]) => DialogueClaimCheck,
) {
  for (const claim of p.claims) {
    if (!claim.seat || claim.seat === p.seat || !['finding', 'route'].includes(claim.kind))
      continue;
    const check = example(claim);
    if (p.focus?.pointRef === claim.ref) {
      check.focusId = p.focus.id;
      check.probe = p.focus.check;
      check.method = p.focus.method!;
    }
    const reply = answer.replies.find((r) => r.target === claim.ref);
    if (reply) {
      if (reply.disposition === 'ACCEPT') reply.checks = [check];
    } else
      answer.replies.push({
        target: claim.ref,
        disposition: 'ACCEPT',
        reason: check.consequence,
        checks: [check],
      });
  }
}
export function capacityFollowUp(
  target: string,
  round: number,
): DialogueAnswer['followUps'][number] {
  const cases = [
    [
      'BOUNDARY',
      'One device has capacity for exactly one request.',
      'Check two simultaneous requests at capacity one.',
    ],
    [
      'SCENARIO',
      'A device can be partitioned into separate queues.',
      'Compare two requests assigned to different queues.',
    ],
    [
      'DERIVATION',
      'Each partition also consumes a shared time slot.',
      'Sum the occupied time slots over both partitions.',
    ],
  ] as const;
  const [method, clue, check] = cases[round - 1]!;
  return {
    target,
    method,
    requirement: 'q1',
    clue,
    check,
    impact: 'Changes when access can overlap.',
    ifConfirmed: 'Restrict overlapping access to independent capacity.',
    ifRefuted: 'Keep the stated access policy.',
    change: { ifConfirmed: 'NARROW', ifRefuted: 'KEEP' },
  };
}
export function replaySpeech(
  p: ReplayPacket,
  text: string,
  sources: string[] = [],
  resolveAt = 1,
): DialogueAnswer {
  const route = p.purpose === 'EXPLORE';
  const answer: DialogueAnswer = {
    proposal: {
      version: 1,
      kind: 'candidate',
      message: text,
      frontier: {
        summary: text,
        nextSteps: [],
        unresolved:
          p.discussion.number < resolveAt
            ? ['The shared-capacity boundary still needs checking.']
            : [],
      },
    },
    points: [
      {
        id: 'position',
        text,
        kind: route ? 'route' : 'finding',
        addresses: ['q1'],
        basis: sources.length ? '原件' : '推断',
        sources,
        conditions: [
          p.seat === 'A' ? 'Shared resource is exclusive' : 'Resources can be partitioned',
        ],
        ...(route
          ? {
              alternative: {
                mechanism: p.seat === 'A' ? 'Serialize access' : 'Partition access',
                tradeoff: 'Capacity depends on the resource constraints',
              },
            }
          : {}),
      },
    ],
    replies: p.requiredReplies.map((target) => ({
      target,
      disposition: 'ACCEPT',
      reason: 'The stated condition applies.',
    })),
    followUps: [],
    ...(p.phase === 'RESPOND'
      ? {
          discussion: {
            status: p.discussion.number >= resolveAt ? 'RESOLVED' : 'CONTINUE',
            agreedRefs: p.claims
              .filter((c) => ['finding', 'route'].includes(c.kind))
              .slice(0, 12)
              .map((c) => c.ref),
          },
        }
      : {}),
  };
  checkPeerClaims(p, answer, (claim) => ({
    requirement: 'q1',
    method: 'SCENARIO',
    probe: 'Two requests arrive for the same exclusive device.',
    observed: 'Only one request can occupy that device in the same time slot.',
    consequence:
      claim.seat === 'A'
        ? 'Serialization respects the exclusive capacity.'
        : 'Parallelism needs independent partitions.',
  }));
  if (p.intent?.stageGoal && p.phase === 'RESPOND') {
    if (p.seat === 'A') {
      const claims = p.claims.filter((claim) => claim.kind === (route ? 'route' : 'finding'));
      const selected = route
        ? [claims.find((c) => c.seat === 'A'), claims.find((c) => c.seat === 'B')]
        : [claims[0]];
      answer.stage = {
        kind: 'PROPOSE',
        actionKind: route ? 'COMPARE' : 'APPLY',
        nextStep: route
          ? 'Compare serialization with independent device partitions.'
          : 'Serialize requests to an exclusive device.',
        use: 'Check exclusive capacity and independent time slots before assigning concurrent requests.',
        items: [
          {
            requirement: 'q1',
            refs: selected.flatMap((c) => (c ? [c.ref] : [])),
            status: 'ANSWERED',
          },
        ],
        reservations: [],
      };
      if (route && selected[0] && selected[1])
        answer.stage.comparison = {
          requirement: 'q1',
          scenario: 'Two jobs arrive for separate independent partitions in the same slot.',
          routes: [
            {
              ref: selected[0].ref,
              implication: 'Serialization assigns one job now and one next slot.',
            },
            {
              ref: selected[1].ref,
              implication: 'Partitioned assignment can start both jobs in this slot.',
            },
          ],
        };
    } else {
      answer.stage = {
        kind: 'ASSESS',
        offerTurnId: p.stageOffer!.turnId,
        readiness: p.discussion.number < resolveAt ? 'BLOCKED' : 'READY',
        reason:
          p.discussion.number < resolveAt
            ? 'The next shared-capacity check can still change the assignment.'
            : 'The original use condition covers exclusive and independent capacity.',
        reservations: [],
      };
    }
  }
  if (p.phase === 'RESPOND' && p.seat === 'B' && p.discussion.number < resolveAt) {
    const target = p.claims.find((c) => c.seat === 'A' && ['route', 'finding'].includes(c.kind));
    if (target) answer.followUps.push(capacityFollowUp(target.ref, p.discussion.number));
  }
  return answer;
}
export type ReplayHandoff = {
  workUnitId: string;
  reportArtifactHash: string;
  report: DialogueReport;
};
export function replayUse({ workUnitId, reportArtifactHash, report }: ReplayHandoff) {
  const stage = report.stage;
  const reservations = stage
    ? [
        ...stage.proposal.reservations,
        ...(stage.review?.reservations ?? []),
        ...(stage.pendingReservations ?? []),
      ]
    : [];
  return {
    workUnitId,
    reportArtifactHash,
    decision:
      report.completion === 'LIMITED' || stage?.state === 'UNCONFIRMED' ? 'QUALIFIED' : 'USED',
    refs: stage
      ? [...new Set(stage.proposal.items.flatMap((item) => item.refs))]
      : (report.accepted ?? []),
    ...(stage
      ? {
          stageUse: {
            offerTurnId: stage.offerTurnId,
            scope: stage.state === 'UNCONFIRMED' ? 'UNRESOLVED' : 'ACTION',
            reservationRefs: [
              ...new Set(reservations.filter((r) => r.impact !== 'LATER').map((r) => r.ref)),
            ],
          },
        }
      : {}),
    reason: 'The original conditions determine which judgment applies.',
  };
}
