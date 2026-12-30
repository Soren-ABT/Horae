import { exactIdentifier } from './field-ranking.js';

/** A physical input contributes at most one vote per lane, irrespective of
 * document aliases. Compute margins on distinct blocks after authorization. */
export const FUSION_VERSION = 'relative-score-rrf-v3';
type Candidate = { blockId: string; score: number; exactIdentifier?: boolean };

function lane(rows: Candidate[]) {
  const scores = new Map<string, number>();
  let prior = Infinity,
    rank = 0,
    top = 0,
    base = 0;
  for (const { blockId, score } of rows) {
    if (!(score > 0) || !Number.isFinite(score) || scores.has(blockId)) continue;
    scores.set(blockId, score);
    if (scores.size === 1) top = score;
    if (scores.size === 64) base = score;
  }
  const range = top - base;
  let i = 0;
  for (const [id, value] of scores) {
    i++;
    if (value !== prior) rank = i;
    prior = value;
    // The short rank tail keeps lower-scoring evidence available for reopening.
    // Tied scores share rank and a flat top carries no relative preference.
    const margin = range > 1e-8 ? Math.max(0, (value - base) / range) : 0;
    scores.set(id, 0.95 * margin + (0.05 * 61) / (60 + rank));
  }
  return scores;
}

/** Only an entire identifier used as the query receives exact-match priority.
 * A number embedded in a longer question is just one of its constraints. */
export function identifierFor(query: string) {
  return /^(?:[a-z0-9]+(?:[._:/-][a-z0-9]+)+|[a-z]+\d+[a-z0-9]*|\d+[a-z]+)$/i.test(query)
    ? query.toLowerCase()
    : null;
}
export function lexicalVote(
  row: { blockId: string; text: string },
  score: number,
  identifier: string | null,
): Candidate {
  return {
    blockId: row.blockId,
    score,
    ...(identifier && exactIdentifier(row.text.toLowerCase(), identifier) >= 0
      ? { exactIdentifier: true }
      : {}),
  };
}

/** Inputs are ranked by the caller. Scores from the independent encoders
 * are normalized separately. A single positive cosine gives weak evidence. */
export function fusePassages(lexical: Candidate[], semantic: Candidate[]) {
  const scores = lane(lexical),
    dense = lane(semantic);
  const weight = dense.size < 2 ? 0.95 : 2;
  for (const [key, score] of dense) scores.set(key, (scores.get(key) ?? 0) + weight * score);
  const exact = new Set(
    lexical.filter((h) => h.exactIdentifier && scores.has(h.blockId)).map((h) => h.blockId),
  );
  for (const key of exact) scores.set(key, scores.get(key)! + 1 + weight);
  return scores;
}
