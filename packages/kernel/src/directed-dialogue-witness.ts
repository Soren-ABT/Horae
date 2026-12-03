import { HoraeError } from '../../contracts/src/index.js';
import type { DialogueHistoryProjection } from './reasoning-dialogue-context.js';
import type {
  BilateralDialogueState,
  DialogueAnswer,
  DialogueClaimCheck,
  DialogueSeat,
} from '../../contracts/src/reasoning-dialogue.js';
import {
  DialogueNumberSchema,
  type DialogueCalculation,
} from '../../contracts/src/reasoning-witness.js';

type Fraction = readonly [bigint, bigint];
function decimal(value: string): Fraction {
  const [mantissa, exponent = '0'] = value.toLowerCase().split('e');
  const [whole, digits = ''] = mantissa!.split('.');
  const power = Number(exponent) - digits.length;
  const n = BigInt(whole + digits);
  return power < 0 ? [n, 10n ** BigInt(-power)] : [n * 10n ** BigInt(power), 1n];
}
function fraction(value: string): Fraction | null {
  if (!DialogueNumberSchema.safeParse(value).success) return null;
  const [a, b = '1'] = value.split('/');
  const [n, d] = decimal(a!);
  const [divisor, scale] = decimal(b);
  return divisor === 0n ? null : [n * scale, d * divisor];
}
function equal(a: Fraction, b: Fraction) {
  return a[1] !== 0n && b[1] !== 0n && a[0] * b[1] === b[0] * a[1];
}
export function sameDialogueNumber(left: string, right: string) {
  const a = fraction(left),
    b = fraction(right);
  return !!a && !!b && equal(a, b);
}
export function validDialogueCalculation(calculation: DialogueCalculation) {
  const count = calculation.operands.length;
  const { operation } = calculation;
  if (!count || count > 16 || (['DIFFERENCE', 'QUOTIENT'].includes(operation) && count !== 2))
    return false;
  const expected = fraction(calculation.result);
  if (!expected) return false;
  const values = calculation.operands.map(fraction);
  const first = values[0];
  if (!first) return false;
  let [n, d] = first;
  for (const value of values.slice(1)) {
    if (!value) return false;
    const [x, y] = value;
    if (operation === 'PRODUCT') {
      n *= x;
      d *= y;
    } else if (operation === 'QUOTIENT') {
      n *= y;
      d *= x;
    } else {
      n = n * y + (operation === 'DIFFERENCE' ? -x : x) * d;
      d *= y;
    }
  }
  if (operation === 'MEAN') d *= BigInt(count);
  return equal([n, d], expected);
}

const magnitude =
  '(?:(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\\.[0-9]+)?|\\.[0-9]+)(?:[eE][+−-]?[0-9]+)?';
const signed = '[+−-]?' + magnitude;
const numericToken = new RegExp(signed + '(?:\\s*/\\s*' + signed + ')?', 'g');

/** Tokenize the entire answer so a receipt cannot quote the last digit of a different number. */
export function mentionsDialogueNumber(text: string, value: string, excerpt = text, unit?: string) {
  const tokens = Array.from(text.matchAll(numericToken));
  const numbers = tokens.filter(
    (match) =>
      !/[A-Za-z0-9_]/.test(text[match.index - 1] ?? '') &&
      match[0].replace(/[\s,]/g, '').replaceAll('−', '-') === value,
  );
  if (!numbers.length || !excerpt || (unit && !excerpt.includes(unit))) return false;
  let start = text.indexOf(excerpt),
    ordinal = 0;
  while (start !== -1) {
    const end = start + excerpt.length;
    while (ordinal < numbers.length && numbers[ordinal]!.index < start) ordinal++;
    if (!numbers[ordinal]) return false;
    for (let i = ordinal; i < numbers.length; i++) {
      const match = numbers[i]!;
      if (match.index + match[0].length > end) break;
      if (!unit || hasMeasurementUnit(text, unit, start, end, match, tokens)) return true;
    }
    start = text.indexOf(excerpt, start + 1);
  }
  return false;
}

function hasMeasurementUnit(
  text: string,
  unit: string,
  start: number,
  end: number,
  number: RegExpMatchArray & { index: number },
  tokens: Array<RegExpMatchArray & { index: number }>,
) {
  const numberEnd = number.index + number[0].length;
  let at = text.indexOf(unit, start);
  while (at !== -1 && at + unit.length <= end) {
    const before = text[at - 1] ?? '',
      after = text[at + unit.length] ?? '';
    if (
      !(/[A-Za-z]/.test(before) && /^[A-Za-z]/.test(unit)) &&
      !(/[A-Za-z]$/.test(unit) && /[A-Za-z0-9/^²³·]/.test(after))
    ) {
      // A nearby value in the same sentence or another table column can carry a different unit.
      if (at >= numberEnd && /^[\s*_]*(?:\|[ \t*_]*)?$/.test(text.slice(numberEnd, at)))
        return true;
      if (
        at < number.index &&
        /(?:单位|\bunits?)\s*[:：=(（]?\s*$/iu.test(text.slice(start, at)) &&
        !/[。；;\n]/u.test(text.slice(at + unit.length, number.index)) &&
        !/^\s*[A-Za-z%°℃‰]/u.test(text.slice(numberEnd)) &&
        tokens.every(
          (token) => token.index < start || token.index >= end || token.index === number.index,
        )
      )
        return true;
    }
    at = text.indexOf(unit, at + 1);
  }
  return false;
}
export function witnessSupportsValue(
  check: DialogueClaimCheck,
  result: { value: string; unit?: string | undefined },
) {
  const w = check.witness;
  return w?.kind === 'CALCULATION'
    ? sameDialogueNumber(w.result, result.value)
    : w?.kind === 'QUOTE' && mentionsDialogueNumber(w.text, result.value, w.text, result.unit);
}

function quotedInHistory(
  history: Pick<DialogueHistoryProjection, 'entries' | 'visibleSourceIds'> | undefined,
  id: string,
  quote: string,
  original: (hash: string) => Buffer,
) {
  if (!history?.visibleSourceIds.includes(id)) return false;
  const entry = history.entries.find((item) => item.id === id);
  const hash = entry?.artifactHash;
  if (!entry || !hash) return false;
  const passages =
    entry.content === undefined
      ? (entry.excerpts ?? [])
      : [{ offsetBytes: 0, content: entry.content }];
  return passages.some(({ offsetBytes, content }) => {
    if (!content.includes(quote)) return false;
    const shown = Buffer.from(content);
    return original(hash)
      .subarray(offsetBytes, offsetBytes + shown.length)
      .equals(shown);
  });
}

export function validateDialogueWitnesses(
  answer: DialogueAnswer,
  state: BilateralDialogueState,
  seat: DialogueSeat,
  readSource?: (hash: string) => Buffer,
  history?: Pick<DialogueHistoryProjection, 'entries' | 'visibleSourceIds'>,
) {
  const checks = [
    ...answer.points.flatMap((p) => (p.challenge ? [p.challenge] : [])),
    ...answer.replies.flatMap((r) => r.checks ?? []),
  ];
  let previous: { hash: string; bytes: Buffer } | undefined;
  const original = (hash: string) => {
    if (previous?.hash !== hash) previous = { hash, bytes: readSource!(hash) };
    return previous.bytes;
  };
  for (const check of checks) {
    const witness = check.witness;
    if (!witness) continue;
    if (witness.kind === 'CALCULATION') {
      if (check.method === 'SOURCE' || !validDialogueCalculation(witness))
        throw new HoraeError(
          'REASONING_CALCULATION_MISMATCH',
          '请独立复算 ' +
            witness.operation +
            '(' +
            witness.operands.join(', ') +
            ')。上次填写的结果是 ' +
            witness.result +
            '。',
        );
      continue;
    }
    if (check.method !== 'SOURCE' || !check.sources?.includes(witness.sourceId))
      throw new HoraeError(
        'REASONING_QUOTE_MISMATCH',
        'QUOTE 在同一条 checks[] 中需要 method:"SOURCE" 和 sources:[witness.sourceId]，使用本席已读原件的 ID。回应对方发言时将观点 ref 放在 replies[].target。',
      );
    const quote = Buffer.from(witness.text, 'utf8');
    const readings = state.deliveredReadings?.[seat] ?? [];
    const matched =
      !!readSource &&
      (readings.some((reading) => {
        if (reading.kind !== 'source' || reading.id !== witness.sourceId) return false;
        const bytes = original(reading.artifactHash);
        return reading.byteRanges.some(([start, end]) =>
          bytes.subarray(start, end).includes(quote),
        );
      }) ||
        quotedInHistory(history, witness.sourceId, witness.text, original));
    if (!matched)
      throw new HoraeError(
        'REASONING_QUOTE_MISMATCH',
        'QUOTE 的 sourceId 与 check.sources 对应。text 逐字抄本席已见原文中的一段连续文字，保留数字、空格和标点；需要未展示的原文时先回读。',
      );
  }
}
