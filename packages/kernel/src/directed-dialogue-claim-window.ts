import { canonicalJson } from '../../contracts/src/index.js';
import type { directedPacket } from './directed-dialogue.js';

type Claims = Pick<
  ReturnType<typeof directedPacket>,
  'claims' | 'claimPage' | 'pendingClaims' | 'accepted' | 'outstandingChecks'
>;
const bytes = (value: unknown) => Buffer.byteLength(canonicalJson(value));

/** Shorten only the display copy. The ledger, the required reply IDs and the original receipts survive intact. */
export function projectClaimWindow(fields: Claims, budget: number): Claims {
  function page(count: number, width = Infinity) {
    const preview = (text: string) => {
      if (text.length <= width) return text;
      const chars = Array.from(text);
      return chars.length <= width ? text : chars.slice(0, width).join('') + '…';
    };
    const claims = fields.claims.slice(0, count).map((p) => ({
      ...p,
      text: preview(p.text),
      conditions: p.conditions.map(preview),
      ...(p.alternative
        ? {
            alternative: {
              mechanism: preview(p.alternative.mechanism),
              tradeoff: preview(p.alternative.tradeoff),
            },
          }
        : {}),
    }));
    const visible = new Set(claims.map((p) => p.ref));
    const end = fields.claimPage.offset + count;
    return {
      claims,
      claimPage: { ...fields.claimPage, nextOffset: end < fields.claimPage.total ? end : null },
      accepted: fields.accepted.filter((ref) => visible.has(ref)),
      // Replies to an assigned check must be able to cite its exact probe.
      outstandingChecks: fields.outstandingChecks.filter((c) => visible.has(c.pointRef)),
      pendingClaims: fields.pendingClaims.map((p) => ({
        ...p,
        text: preview(p.text),
        ...(p.challenge
          ? {
              challenge: {
                ...p.challenge,
                probe: preview(p.challenge.probe),
                observed: preview(p.challenge.observed),
                consequence: preview(p.challenge.consequence),
              },
            }
          : {}),
      })),
    };
  }
  const minimum = Math.min(1, fields.claims.length);
  for (let count = fields.claims.length; count >= minimum; count--) {
    const candidate = page(count);
    if (bytes(candidate) <= budget) return candidate;
  }
  // One oversized claim must still advance the cursor. Every required counterexample keeps its reference.
  let low = 0,
    high = 360;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (bytes(page(minimum, mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  return page(minimum, low);
}
