import { DOMParser } from '@xmldom/xmldom';
import { z } from 'zod';
import { HoraeError } from '../../contracts/src/index.js';
import { PaperSchema, type Paper } from '../../contracts/src/paper-search.js';

const atom = 'http://www.w3.org/2005/Atom';
const compact = (s: string, limit: number) => s.replace(/\s+/gu, ' ').trim().slice(0, limit);
const text = (entry: Element, tag: string, namespace = atom) =>
  entry.getElementsByTagNameNS(namespace, tag)[0]?.textContent ?? '';
export function arxivUrl(query: string, limit: number) {
  const words = (query.match(/"[^"]+"|[\p{L}\p{N}][\p{L}\p{N}._-]*/gu) ?? [])
    .slice(0, 18)
    .map((word) => word.replaceAll('"', ''))
    .filter(Boolean);
  if (!words.length) throw new HoraeError('PAPER_QUERY_EMPTY', '请输入论文主题或关键词。');
  const url = new URL('https://export.arxiv.org/api/query');
  url.search = new URLSearchParams({
    search_query: words.map((term) => '(ti:"' + term + '" OR abs:"' + term + '")').join(' AND '),
    sortBy: 'relevance',
    start: '0',
    max_results: String(limit),
  }).toString();
  return url.href;
}
export function parseArxiv(xml: string) {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('Unexpected arXiv XML declaration');
  const reject = () => {
    throw new Error('Invalid arXiv Atom response');
  };
  const doc = new DOMParser({
    errorHandler: { error: reject, fatalError: reject, warning: reject },
  }).parseFromString(xml, 'application/xml');
  const root = doc.documentElement;
  if (root.localName !== 'feed' || root.namespaceURI !== atom)
    throw new Error('Invalid arXiv feed');
  const papers: Paper[] = [];
  for (const entry of Array.from(root.getElementsByTagNameNS(atom, 'entry')).slice(0, 40)) {
    const id = text(entry, 'id')
      .trim()
      .match(
        /^https?:\/\/(?:export\.)?arxiv\.org\/abs\/((?:\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})(?:v\d+)?)$/i,
      )?.[1];
    if (!id) {
      if (text(entry, 'title').trim() === 'Error')
        throw new Error(compact(text(entry, 'summary'), 300));
      continue;
    }
    const year = Number(text(entry, 'published').slice(0, 4));
    const doi = compact(text(entry, 'doi', 'http://arxiv.org/schemas/atom'), 200);
    const paper = PaperSchema.parse({
      id: 'arxiv:' + id,
      title: compact(text(entry, 'title'), 768),
      authors: Array.from(entry.getElementsByTagNameNS(atom, 'author'))
        .slice(0, 16)
        .map((a) => compact(text(a, 'name'), 180))
        .filter(Boolean),
      year: year >= 1000 ? year : null,
      venue: compact(text(entry, 'journal_ref', 'http://arxiv.org/schemas/atom'), 256) || 'arXiv',
      abstract: compact(text(entry, 'summary'), 5000),
      doi: doi || null,
      url: 'https://arxiv.org/abs/' + id,
      pdf: 'https://arxiv.org/pdf/' + id,
      citations: null,
    });
    if (!papers.some((p) => p.id === paper.id)) papers.push(paper);
  }
  const count = text(root, 'totalResults', 'http://a9.com/-/spec/opensearch/1.1/');
  return { papers, total: /^\d+$/.test(count) ? Number(count) : null };
}

const obj = z.record(z.string(), z.unknown());
const record = (v: unknown) => obj.safeParse(v).data ?? {};
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const https = (v: unknown) => {
  const url = URL.parse(str(v));
  return url?.protocol === 'https:' && !url.username && !url.password ? url.href : null;
};
export function openAlexPapers(response: { content: unknown[]; structuredContent?: unknown }) {
  const bodies: unknown[] = [response.structuredContent];
  for (const block of response.content) {
    const s = str(record(block).text);
    try {
      bodies.push(JSON.parse(s));
    } catch {
      /* A budget note may follow the structured result. */
    }
  }
  for (const body of bodies) {
    const env = record(body);
    const rows = env.results ?? env.works ?? env.sample;
    if (!Array.isArray(rows)) continue;
    const papers: Paper[] = [];
    for (const row of rows.slice(0, 40)) {
      const r = record(row),
        id = str(r.id ?? r.openalex_id).match(/(?:^|\/)(W\d+)$/i)?.[1];
      if (!id) continue;
      const byline = r.authors ?? r.authorships;
      const authors = Array.isArray(byline)
        ? byline
            .map(
              (a) =>
                str(a) ||
                str(record(a).name) ||
                str(record(a).display_name) ||
                str(record(record(a).author).display_name),
            )
            .filter((a) => a && !/^\+\d+ more$/.test(a))
        : str(byline).split(/,\s*/u).filter(Boolean);
      const loc = record(r.primary_location),
        oa = record(r.best_oa_location);
      const doi = str(r.doi).replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '');
      const citation = r.cited_by_count ?? r.citations;
      const oaUrl = https(r.oa_url);
      const oaPdf = oaUrl && /(?:\.pdf(?:$|[?#])|\/pdf\/)/i.test(oaUrl) ? oaUrl : null;
      const parsed = PaperSchema.safeParse({
        id: 'openalex:' + id,
        title: compact(str(r.title ?? r.display_name), 768),
        year: r.year ?? r.publication_year ?? null,
        authors: authors.slice(0, 16).map((a) => compact(a, 180)),
        venue: compact(str(r.source ?? r.venue) || str(record(loc.source).display_name), 256),
        abstract: compact(str(r.abstract), 5000),
        doi: doi.slice(0, 200) || null,
        url: https(r.oa_url) ?? 'https://openalex.org/' + id,
        pdf: https(r.pdf_url ?? r.pdf ?? oa.pdf_url ?? loc.pdf_url) ?? oaPdf,
        citations: typeof citation === 'number' ? citation : null,
      });
      if (parsed.success && !papers.some((p) => p.id === parsed.data.id)) papers.push(parsed.data);
    }
    if (rows.length && !papers.length) continue;
    const count = env.total_results ?? env.total ?? env.count ?? record(env.meta).count;
    return {
      papers,
      total: typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : null,
    };
  }
  return null;
}
