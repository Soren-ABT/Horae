import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import type { ReasoningWorkUnit } from '../../contracts/src/reasoning-assist.js';
import {
  DirectedDialogueVersion,
  type DialogueAnswer,
  type DialogueReport,
  type DialogueReadState,
} from '../../contracts/src/reasoning-dialogue.js';
import { mergeRanges } from './directed-dialogue-stage-window.js';

type Message = NonNullable<ReasoningWorkUnit['userMessages']>[number];
type Actor = 'MAIN' | 'A' | 'B';
type Request = Extract<DialogueReadState['discussion'], { kind: 'supplement' }>;
type Item = Pick<Message, 'id' | 'artifactHash'> & {
  text?: string;
  total: number;
  textIn?: 'userMessage';
};
type Page = Pick<Item, 'id' | 'artifactHash'> & {
  content: string;
  offset: number;
  total: number;
  nextOffset: number | null;
};
type View = { supplements: Item[]; supplementPage?: Page };
const bytes = (v: unknown) => Buffer.byteLength(canonicalJson(v));
const originals = (u: ReasoningWorkUnit) =>
  u.userMessages?.slice(u.dialogue?.directed?.inputStart ?? 0) ?? [];
const invalid = (message: string): never => {
  throw new HoraeError('REASONING_DIALOGUE_INVALID', message);
};
export const supplementInstruction =
  '补充的 id、artifactHash 指向本题用户原话。只有 supplements 的 text、注明 textIn:userMessage 的正文或 supplementPage.content 是已发出的原文。正文缺段用 {"readDiscussion":{"kind":"supplement","id":"补充id","artifactHash":"该原件哈希","offset":0}}，按页的 nextOffset 续读。缺段影响决定时先核对；仅依所见部分推进须用 PARTIAL 或 DEFER，说明适用范围。';

export function validateSupplementRead(u: ReasoningWorkUnit, request: Request) {
  const original = originals(u).find(
    (m) => m.id === request.id && m.artifactHash === request.artifactHash,
  );
  if (
    u.dialogue?.version !== DirectedDialogueVersion ||
    !original ||
    request.offset >= Array.from(original.text).length
  )
    return invalid('Choose an existing offset of a current, authorized user supplement');
}

export function projectDialogueSupplements(
  u: ReasoningWorkUnit,
  seat: 'A' | 'B',
  budget: number,
): View {
  const messages = originals(u);
  const rows = messages.map(
    ({ id, artifactHash, text }) => ({ id, artifactHash, total: Array.from(text).length }) as Item,
  );
  const view: View = { supplements: rows };
  if (!messages.length) return view;
  const request = u.dialogue?.reads?.[seat]?.discussion;
  const selected =
    request?.kind === 'supplement'
      ? messages.findIndex((m) => m.id === request.id && m.artifactHash === request.artifactHash)
      : messages.length - 1;
  const sequence = [
    selected,
    ...messages
      .map((_, i) => i)
      .reverse()
      .filter((i) => i !== selected),
  ].filter((i) => i >= 0);
  for (const i of sequence) {
    const m = messages[i]!,
      row = rows[i]!;
    if (!(i === selected && request?.kind === 'supplement')) {
      row.text = m.text;
      if (bytes(view) <= budget) continue;
      delete row.text;
    }
    if (i !== selected) continue;
    const chars = Array.from(m.text),
      offset = request?.kind === 'supplement' ? request.offset : 0;
    const page = (end: number): Page => ({
      id: m.id,
      artifactHash: m.artifactHash,
      offset,
      total: chars.length,
      nextOffset: end < chars.length ? end : null,
      content: chars.slice(offset, end).join(''),
    });
    let low = offset,
      high = Math.min(chars.length, offset + Math.max(0, budget));
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (bytes({ ...view, supplementPage: page(mid) }) <= budget) low = mid;
      else high = mid - 1;
    }
    if (low > offset) view.supplementPage = page(low);
  }
  return view;
}

export function recordSupplementExposure(
  u: ReasoningWorkUnit,
  actor: Actor,
  packet: View & { userMessage?: unknown },
) {
  const directed = u.dialogue?.directed;
  if (!directed || !packet.supplements?.length) return;
  for (const message of originals(u)) {
    const item = packet.supplements.find(
      (row) => row.id === message.id && row.artifactHash === message.artifactHash,
    );
    if (!item) continue;
    const full =
      item.text === message.text ||
      (item.textIn === 'userMessage' && packet.userMessage === message.text);
    const page = packet.supplementPage;
    if (!full && (!page || page.id !== message.id || page.artifactHash !== message.artifactHash))
      continue;
    const total = Array.from(message.text).length,
      start = full ? 0 : page!.offset,
      end = full ? total : (page!.nextOffset ?? total);
    const records = (directed.supplementExposure ??= []);
    let record = records.find(
      (r) => r.id === message.id && r.artifactHash === message.artifactHash && r.actor === actor,
    );
    if (!record) {
      record = { actor, id: message.id, artifactHash: message.artifactHash, ranges: [] };
      records.push(record);
    }
    record.ranges = mergeRanges(record.ranges, start, end);
  }
}

function seen(u: ReasoningWorkUnit, actor: Actor, m: Message) {
  return (
    u.dialogue?.directed?.supplementExposure
      ?.find((r) => r.actor === actor && r.id === m.id && r.artifactHash === m.artifactHash)
      ?.ranges.reduce((n, [a, b]) => n + b - a, 0) ?? 0
  );
}

export function validateSupplementReply(
  u: ReasoningWorkUnit,
  seat: 'A' | 'B',
  answer: DialogueAnswer,
) {
  for (const reply of answer.inputReplies ?? []) {
    const m = originals(u).find((row) => row.id === reply.supplementId);
    if (
      m &&
      (reply.disposition === 'ACCEPT' || reply.disposition === 'RETAIN') &&
      seen(u, seat, m) < Array.from(m.text).length
    )
      return invalid(
        'Read the complete user supplement before accepting it as a whole; PARTIAL or DEFER can explain a limited response',
      );
  }
}

export function validateQuestionReplacement(u: ReasoningWorkUnit) {
  if (u.dialogue?.version !== DirectedDialogueVersion) return;
  const m = originals(u).find((entry) => entry.id === u.dialogue?.directed?.routing?.supplementId);
  if (m && seen(u, 'MAIN', m) < Array.from(m.text).length)
    return invalid('Read the complete replacement before retiring the earlier question');
}

/** The event arrived before closure, but the grant cannot fund routing and four fresh speeches. */
export function unreviewedInputReport(unit: ReasoningWorkUnit): DialogueReport {
  const state = unit.dialogue!;
  const messages = originals(unit);
  const lastComplete = state.discussion!.results.at(-1)?.exchangeGeneration ?? -1;
  const completed = state.rounds.filter((round) => round.generation <= lastComplete);
  const unreviewedInputs = messages.flatMap((message, supplementIndex) => {
    const reviewed = (['A', 'B'] as const).every((seat) =>
      completed.some((round) =>
        round.replies[seat]?.answer.inputReplies?.some(
          (reply) =>
            reply.supplementId === message.id && ['ACCEPT', 'RETAIN'].includes(reply.disposition),
        ),
      ),
    );
    return reviewed
      ? []
      : [{ id: message.id, artifactHash: message.artifactHash, supplementIndex }];
  });
  return {
    version: state.version,
    purpose: state.purpose,
    question: unit.question,
    topicVersion: state.directed!.topicVersion,
    ...(state.directed!.intent ? { intent: state.directed!.intent } : {}),
    completion: 'LIMITED',
    limitReason: 'UNREVIEWED_INPUT',
    decisions: [],
    snapshots: [],
    points: [],
    replies: [],
    accepted: [],
    supplements: messages.map((m) => m.text),
    unreviewedInputs,
    unresolved: ['剩余额度不足以让双方复核最新补充。'],
    nextSteps: [],
  };
}

export function limitUnreadSupplements(u: ReasoningWorkUnit) {
  const outcome = u.dialogue?.outcome;
  if (u.dialogue?.version !== DirectedDialogueVersion || !outcome || !('report' in outcome)) return;
  if (outcome.report.limitReason === 'UNREVIEWED_INPUT') return;
  let qualified = true;
  const warnings = originals(u).flatMap((m) => {
    const total = Array.from(m.text).length;
    return (['MAIN', 'A', 'B'] as const).flatMap((actor) => {
      const sent = seen(u, actor, m);
      if (sent < total && actor !== 'MAIN') {
        // A partial action has to be explicitly scoped by the seat that saw only part of the user's input.
        qualified &&=
          sent > 0 &&
          u.dialogue!.rounds.some((r) =>
            r.replies[actor]?.answer.inputReplies?.some(
              (a) => a.supplementId === m.id && a.disposition === 'PARTIAL',
            ),
          );
      }
      return sent < total
        ? [
            `用户补充 ${m.id} 在${actor === 'MAIN' ? '主模型判题' : actor + ' 席'}仅送达 ${sent}/${total} 个码点，未读部分尚待核对。`,
          ]
        : [];
    });
  });
  if (!warnings.length) return;
  const report = outcome.report;
  report.completion = 'LIMITED';
  report.limitReason ??= 'NO_FURTHER_CHECK';
  if (report.stage && report.stage.state !== 'UNCONFIRMED')
    report.stage.state = qualified ? 'CONDITIONAL' : 'UNCONFIRMED';
  report.unresolved = [...new Set([...report.unresolved, ...warnings])];
  u.dialogue.outcome = { kind: 'LIMITED', report };
}
