import { HoraeError } from '../../contracts/src/index.js';
import { witnessSupportsValue } from './directed-dialogue-witness.js';
import type {
  BilateralDialogueState,
  DialogueAnswer,
  DialogueClaimCheck,
  DialogueFocus,
  DialogueReceipt,
  DialogueRouteComparison,
  DialogueSeat,
} from '../../contracts/src/reasoning-dialogue.js';

type Point = DialogueAnswer['points'][number];
type Claim = Point & { ref: string; seat: DialogueSeat };

export function isDeliverable(point: Point) {
  return point.kind === 'finding' || point.kind === 'route';
}

function replyCheckCorrection(target: Claim | undefined, allowQualifiedChecks: boolean) {
  if (!target) return 'replies[].target 请复制对方当前观点的完整 ref，可从本轮 claims 中查找。';
  if (isDeliverable(target)) {
    const dispositions = allowQualifiedChecks ? 'ACCEPT、PARTIAL 或 DEFER' : 'ACCEPT';
    return `${target.ref} 是 ${target.kind}。对它附 checks 时，按实际核查结果选 ${dispositions}。`;
  }
  if (target.kind === 'objection' && target.challenge)
    return `${target.ref} 是带 challenge 的 objection。核查后仍维持原判断可用 RETAIN 和 checks，其他立场用 disposition 与 reason 回应，省略 checks。`;
  const guidance = `${target.ref} 是 ${target.kind}。用 disposition 和 reason 回应它，省略 checks。要核查这项要求，请选 addresses 包含它的对方 finding 或 route。`;
  return allowQualifiedChecks
    ? guidance + '阶段提案缺少相应依据时填 DEFERRED、refs:[] 和具体 reason。'
    : guidance;
}

export function changesDeliverable(check: DialogueAnswer['followUps'][number]) {
  if (
    !check.method ||
    !check.change ||
    new Set([check.clue, check.check, check.impact].map(checkText)).size !== 3
  )
    return false;
  const { ifConfirmed, ifRefuted, confirmedRef, refutedRef } = check.change;
  return (
    ifConfirmed !== ifRefuted ||
    (['REVISE', 'NARROW'].includes(ifConfirmed) &&
      !!confirmedRef &&
      !!refutedRef &&
      confirmedRef !== refutedRef)
  );
}

export function checkStillApplies(focus: DialogueFocus, active: ReadonlySet<string>) {
  return (
    active.has(focus.pointRef) &&
    [focus.change?.confirmedRef, focus.change?.refutedRef].every((ref) => !ref || active.has(ref))
  );
}

// Keep mathematical signs and decimal points when comparing cases.
export const checkText = (value: string) => value.normalize('NFC').trim().replace(/\s+/gu, ' ');

export function representativeRoutes<T extends Point & { ref?: string }>(
  points: T[],
  comparison?: DialogueRouteComparison,
): T[] {
  if (comparison) {
    const [left, right] = comparison.routes;
    const outcomes = [comparison.scenario, left.implication, right.implication].map(checkText);
    if (left.ref === right.ref || new Set(outcomes).size !== outcomes.length) return [];
    const route = (ref: string) =>
      points.find(
        (p) =>
          p.ref === ref &&
          p.kind === 'route' &&
          p.alternative &&
          p.addresses?.includes(comparison.requirement),
      );
    const a = route(left.ref),
      b = route(right.ref);
    if (!a || !b) return [];
    const specification = (p: T) =>
      JSON.stringify(
        [
          p.text,
          p.alternative!.mechanism,
          p.alternative!.tradeoff,
          ...p.conditions.map(checkText).sort(),
        ].map(checkText),
      );
    return specification(a) === specification(b) ? [] : [a, b];
  }
  // Older frozen discussions compared mechanism and applicability from the claim records alone.
  const key = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
  const routes = points
    .filter((p) => p.kind === 'route' && p.alternative)
    .map((point) => ({
      point,
      mechanism: key(point.alternative!.mechanism),
      conditions: JSON.stringify([...new Set(point.conditions.map(key))].sort()),
    }));
  const first = routes[0];
  if (!first) return [];
  const other = routes.find(
    (r) => r.mechanism !== first.mechanism && r.conditions !== first.conditions,
  );
  if (other) return [first.point, other.point];
  const method = routes.find((r) => r.mechanism !== first.mechanism);
  const scope = routes.find((r) => r.conditions !== first.conditions);
  return method && scope ? [method.point, scope.point] : [];
}

export function alreadyTested(
  planned: DialogueAnswer['followUps'][number],
  target: string,
  receipts: DialogueReceipt[],
) {
  if (planned.missingDirection || planned.condition || planned.change?.confirmedRef) return false;
  return receipts.some(({ answer }) =>
    answer.replies.some(
      (r) =>
        r.target === target &&
        (r.disposition === 'ACCEPT' || r.disposition === 'PARTIAL' || r.disposition === 'DEFER') &&
        r.checks?.some(
          (c) =>
            c.requirement === planned.requirement &&
            c.method === planned.method &&
            [planned.clue, planned.check].some((v) => checkText(v) === checkText(c.probe)) &&
            (planned.sources ?? []).every((s) => c.sources?.includes(s)),
        ),
    ),
  );
}

export function assignedChecks(
  state: BilateralDialogueState,
  receipts: DialogueReceipt[],
  active: ReadonlySet<string>,
) {
  const issued = new Map<string, DialogueFocus>();
  for (const focus of [...state.rounds.map((r) => r.focus), state.focus])
    if (focus && checkStillApplies(focus, active)) issued.set(focus.id, focus);
  const performed = new Set<string>();
  for (const { answer } of receipts) {
    for (const p of answer.points) if (p.challenge?.focusId) performed.add(p.challenge.focusId);
    for (const r of answer.replies)
      for (const c of r.checks ?? []) if (c.focusId) performed.add(c.focusId);
  }
  return { issued, outstanding: [...issued.values()].filter((f) => !performed.has(f.id)) };
}

function validateCheck(
  check: DialogueClaimCheck,
  target: Claim,
  issued: ReadonlyMap<string, DialogueFocus>,
  sources: ReadonlySet<string>,
) {
  const parts = [check.probe, check.observed, check.consequence].map(checkText);
  if (check.forResult && (!check.witness || !target.result))
    throw new HoraeError(
      'REASONING_RESULT_WITNESS_MISMATCH',
      '只在目标 finding 有明确 result 且本项 witness 核对该数值时填写 forResult:true。',
    );
  const focus = check.focusId ? issued.get(check.focusId) : undefined;
  if (!target.addresses?.includes(check.requirement))
    throw new HoraeError(
      'REASONING_DIALOGUE_INVALID',
      `${target.ref} 的 addresses 为 ${target.addresses?.join('、') || '空'}。checks[].requirement 填本次核查实际涉及的其中一项。若本项核查的是其他要求，请选择覆盖它的对方观点或保留待核实。`,
    );
  if (
    new Set(parts).size !== parts.length ||
    parts[0] === checkText(target.text) ||
    (check.method !== 'SOURCE' && parts[1] === checkText(target.text))
  )
    throw new HoraeError(
      'REASONING_DIALOGUE_INVALID',
      `核查 ${target.ref} 时，probe 写你实际检验的情况，observed 写观测，consequence 写由此能支持的判断。三项需各有内容。`,
    );
  if (
    (check.method === 'SOURCE' && !check.sources?.length) ||
    check.sources?.some((s) => !sources.has(s))
  )
    throw new HoraeError(
      'REASONING_DIALOGUE_INVALID',
      'SOURCE 核查在同一条 checks[] 里填 sources:[原件 ID]，逐字引用时该 ID 也填入 witness.sourceId。比较两席发言可在回复对方观点的 reason 中说明；独立复算时用 DERIVATION。',
    );
  if (
    check.focusId !== undefined &&
    (focus?.id !== check.focusId ||
      focus.pointRef !== target.ref ||
      focus.requirement !== check.requirement ||
      focus.method !== check.method ||
      ![focus.check, focus.clue].some((v) => checkText(v) === parts[0]) ||
      (check.method === 'SOURCE' && focus.sources?.some((s) => !check.sources?.includes(s))))
  )
    throw new HoraeError(
      'REASONING_DIALOGUE_INVALID',
      '承接既有核查时按同一 focus 填目标、requirement、method 和来源，probe 复制其 check 或 clue。自己的独立核查可省略 focusId。',
    );
}

export function validateClaimChecks(
  answer: DialogueAnswer,
  seat: DialogueSeat,
  current: Map<string, Claim>,
  issued: ReadonlyMap<string, DialogueFocus>,
  sources: ReadonlySet<string>,
  allowQualifiedChecks = false,
) {
  for (const p of answer.points) {
    if (!p.challenge) continue;
    const ref = p.kind === 'objection' ? p.target : isDeliverable(p) ? p.supersedes : undefined;
    const target = ref && current.get(ref);
    if (!target || !isDeliverable(target) || !p.addresses?.includes(p.challenge.requirement))
      throw new HoraeError(
        'REASONING_DIALOGUE_INVALID',
        'A counterexample must target a current answer to the same requirement',
      );
    validateCheck(p.challenge, target, issued, sources);
  }
  for (const reply of answer.replies) {
    if (!reply.checks) continue;
    const target = current.get(reply.target);
    if (target?.seat === seat)
      throw new HoraeError(
        'REASONING_DIALOGUE_INVALID',
        `${target.ref} 是你自己的观点。replies 里只核查对方的观点。你是 ${seat} 席，请从 claims 里选择另一席的 ref。`,
      );
    if (
      !target ||
      !(
        (isDeliverable(target) &&
          (reply.disposition === 'ACCEPT' ||
            (allowQualifiedChecks &&
              (reply.disposition === 'PARTIAL' || reply.disposition === 'DEFER')))) ||
        (target.kind === 'objection' && target.challenge && reply.disposition === 'RETAIN')
      )
    )
      throw new HoraeError(
        'REASONING_DIALOGUE_INVALID',
        replyCheckCorrection(target, allowQualifiedChecks),
      );
    for (const check of reply.checks) {
      if (
        check.forResult &&
        reply.disposition === 'ACCEPT' &&
        target.result &&
        !witnessSupportsValue(check, target.result)
      )
        throw new HoraeError(
          'REASONING_RESULT_WITNESS_MISMATCH',
          'forResult:true 标记核对该观点最终数值的检查。引用输入数据的 SOURCE 检查可保留并省略 forResult；独立复算最终结果时，用 DERIVATION 和 CALCULATION 记录算式。',
        );
      if (
        target.kind === 'objection' &&
        target.challenge &&
        check.requirement !== target.challenge.requirement
      )
        throw new HoraeError(
          'REASONING_DIALOGUE_INVALID',
          'Answer the criterion challenged by the counterexample',
        );
      validateCheck(check, target, issued, sources);
    }
  }
}
