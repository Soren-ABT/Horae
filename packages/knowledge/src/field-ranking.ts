import type { SearchBlockInput } from './text-blocks.js';

type Evidence = { row: SearchBlockInput; tf: number[]; length: number };
type DocumentStats = { body: number[]; heading: number[]; length: number; score: number };
const saturate = (tf: number) => (tf * 2.2) / (tf + 1.2);

export function exactIdentifier(text: string, identifier: string) {
  for (let at = text.indexOf(identifier); at >= 0; at = text.indexOf(identifier, at + 1)) {
    const end = at + identifier.length;
    // Dots in a version, or separators within a path, extend an identifier.
    // Trailing sentence punctuation does not.
    const word = (i: number) => /[a-z0-9_]/.test(text[i] ?? '');
    const link = (i: number) => /[.:/-]/.test(text[i] ?? '');
    if (
      !word(at - 1) &&
      !word(end) &&
      !(link(at - 1) && word(at - 2)) &&
      !(link(end) && word(end + 1))
    )
      return at;
  }
  return -1;
}

// A title occurrence contributes to the document as a separate, short field.
// Never synthesize a passage from a title, path, translation or generated answer.
export function fieldRanking(
  rows: Evidence[],
  lengths: Map<string, number>,
  totalLength: number,
  query: string,
  terms: string[],
  factors?: number[],
) {
  const docs = new Map<string, DocumentStats>();
  const df = new Uint32Array(terms.length);
  for (const { row, tf } of rows) {
    let doc = docs.get(row.documentId);
    if (!doc) {
      doc = {
        body: new Array(terms.length).fill(0),
        heading: new Array(terms.length).fill(0),
        length: lengths.get(row.documentId)!,
        score: 0,
      };
      docs.set(row.documentId, doc);
    }
    const field = row.blockType === 'heading' ? doc.heading : doc.body;
    for (let i = 0; i < tf.length; i++) {
      if (!tf[i]) continue;
      if (!doc.heading[i] && !doc.body[i]) df[i]!++;
      field[i]! += tf[i]!;
    }
  }
  const average = Math.max(1, totalLength / Math.max(1, lengths.size));
  const weights = Array.from(
    df,
    (count, i) => Math.log(1 + (lengths.size - count + 0.5) / (count + 0.5)) * (factors?.[i] ?? 1),
  );
  for (const doc of docs.values()) {
    const norm = 0.32 + (0.68 * doc.length) / average;
    for (let i = 0; i < terms.length; i++) {
      const tf = doc.body[i]! / norm + Math.min(2, doc.heading[i]!) * 1.8;
      doc.score += weights[i]! * saturate(tf);
    }
  }
  const normalized = query.toLowerCase().trim();
  const identifiers = [
    ...new Set(normalized.match(/[a-z0-9]+(?:[._:/-][a-z0-9]+)+|[a-z]+\d+[a-z0-9]*|\d+[a-z]+/g)),
  ];
  return {
    weights,
    score(row: SearchBlockInput, tf: number[], length: number) {
      const doc = docs.get(row.documentId)!;
      const lower = row.text.toLowerCase();
      const section = row.sectionPath.join('\n').toLowerCase();
      const norm = 0.5 + (0.5 * length) / Math.min(average, 220);
      let passage = 0,
        parent = 0,
        matched = 0;
      for (let i = 0; i < terms.length; i++) {
        const term = terms[i]!;
        if (tf[i]) {
          passage += weights[i]! * saturate(tf[i]! / norm);
          matched++;
        } else if (doc.heading[i] && section.includes(term)) parent += weights[i]!;
      }
      // Local support limits the benefit of sharing a file with a strong but distant passage.
      const local = passage + Math.min(passage, parent * 0.65);
      let score = 0.62 * Math.min(doc.score, 3 * local) + 0.38 * local;
      if (row.blockType === 'heading' && doc.body.some(Boolean)) score *= 0.76;
      const literal =
        terms.length > 1
          ? identifiers.length
            ? exactIdentifier(lower, normalized)
            : lower.indexOf(normalized)
          : -1;
      if (literal >= 0 && matched > 1 && normalized.length > 2) score *= 1.3;
      let anchor = -1,
        found = 0;
      for (const identifier of identifiers) {
        const at = exactIdentifier(lower, identifier);
        if (at !== -1) {
          if (anchor === -1) anchor = at;
          found++;
        }
      }
      if (found) score *= 1 + (1.5 * found) / identifiers.length;
      return { score, exact: literal >= 0 ? literal : anchor };
    },
  };
}
