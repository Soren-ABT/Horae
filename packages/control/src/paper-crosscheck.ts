import { z } from 'zod';
import type {
  Paper,
  PaperCheck,
  PaperSearch,
  SourceEvidence,
} from '../../contracts/src/paper-search.js';
type Candidate = Pick<Paper, 'title' | 'authors' | 'doi' | 'year' | 'url'>;
type EvidenceSource = SourceEvidence['source'];
const normalized = (s: string) =>
  s
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const doi = (s: string | null) =>
  s
    ?.trim()
    .replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, '')
    .toLowerCase();
export function arxivIdentity(value: string | null) {
  return value
    ?.toLowerCase()
    .match(
      /(?:arxiv:|arxiv\.org\/(?:abs|pdf)\/|10\.48550\/arxiv\.)([a-z.-]+\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?(?:$|[?#])/i,
    )?.[1];
}
function compare(paper: Candidate, other: Candidate): Pick<SourceEvidence, 'status' | 'reason'> {
  const left = doi(paper.doi),
    right = doi(other.doi),
    a = normalized(paper.title),
    b = normalized(other.title);
  if (left && right && left === right)
    return { status: 'same', reason: a && b && a !== b ? 'DOI 一致，来源标题有差异' : 'DOI 一致' };
  const arxiv = arxivIdentity(paper.url) || arxivIdentity(paper.doi);
  if (arxiv && arxiv === (arxivIdentity(other.url) || arxivIdentity(other.doi)))
    return { status: 'same', reason: 'arXiv 编号一致' };
  const shared = paper.authors.some((author) =>
    other.authors.some((candidate) => matchingAuthor(author, candidate)),
  );
  if (a && a === b && shared) {
    if (left && right && left !== right)
      return { status: 'possible', reason: '标题和作者相符，DOI 不同，可能是不同版本' };
    if (!paper.year || !other.year)
      return { status: 'possible', reason: '标题和作者相符，缺少发表年份' };
    if (Math.abs(paper.year - other.year) > 2)
      return { status: 'possible', reason: '标题和作者相符，发表年份有差异' };
    return { status: 'same', reason: '完整标题和作者相符' };
  }
  const terms = new Set(a.split(' ')),
    words = new Set(b.split(' '));
  const overlap =
    [...terms].filter((x) => words.has(x)).length / new Set([...terms, ...words]).size;
  if (a === b || (shared && terms.size >= 4 && overlap >= 0.65))
    return {
      status: 'possible',
      reason: a === b ? '标题相同，作者信息不足或有差异' : '标题相近，部分作者相符',
    };
  return { status: 'unmatched', reason: '未找到可对应的题录' };
}
function matchingAuthor(a: string, b: string) {
  const parts = (name: string) => {
    const [family, given] = name.split(',').map((text) => text.trim());
    return normalized(given ? given + ' ' + family : name).split(' ');
  };
  const left = parts(a),
    right = parts(b);
  if (left.join(' ') === right.join(' ') && left[0]) return true;
  if (left.length < 2 || right.length < 2 || left.at(-1) !== right.at(-1)) return false;
  const first = left[0]!,
    other = right[0]!;
  return first === other || ((first.length === 1 || other.length === 1) && first[0] === other[0]);
}
const rank: Record<SourceEvidence['status'], number> = {
  same: 3,
  possible: 2,
  unmatched: 1,
  unavailable: 0,
  original: 4,
};
export function bestEvidence(
  paper: Candidate,
  source: EvidenceSource,
  candidates: Candidate[],
): SourceEvidence {
  let best: SourceEvidence = { source, status: 'unmatched', reason: '未找到可对应的题录' };
  for (const c of candidates) {
    const evidence = compare(paper, c);
    if (rank[evidence.status] > rank[best.status])
      best = { source, ...evidence, title: c.title.slice(0, 768), url: c.url };
  }
  return best;
}
const stop = new Set(
  'the of and or for to in a an on with by from study using as is are this how what do does about based papers find search work research paper studies'.split(
    ' ',
  ),
);
export function topicEvidence(
  query: string,
  paper: Pick<Paper, 'title' | 'abstract'>,
): Pick<PaperCheck, 'terms' | 'inTitle' | 'inAbstract'> {
  const words = new Intl.Segmenter('zh', { granularity: 'word' });
  const tokens = (s: string) =>
    normalized(s)
      .split(' ')
      .flatMap((s) =>
        /\p{Script=Han}/u.test(s)
          ? [...words.segment(s)].filter((part) => part.isWordLike).map((part) => part.segment)
          : s,
      )
      .filter(Boolean);
  const terms = [
    ...new Set(tokens(query).filter((w) => w.length >= 2 && w.length <= 80 && !stop.has(w))),
  ].slice(0, 12);
  const fields = [paper.title, paper.abstract].map((s) => new Set(tokens(s)));
  const matches = (t: string, set: Set<string>) =>
    set.has(t) || (/^\p{Script=Han}+$/u.test(t) && [...set].some((w) => w.includes(t)));
  return {
    terms,
    inTitle: terms.filter((t) => matches(t, fields[0]!)),
    inAbstract: terms.filter((t) => matches(t, fields[1]!)),
  };
}
type FetchText = (url: string) => Promise<string>;
const crossrefWork = z.object({
  DOI: z.string().min(1),
  title: z.array(z.string()).optional(),
  author: z
    .array(z.object({ given: z.string().optional(), family: z.string().optional() }))
    .optional(),
  issued: z.object({ 'date-parts': z.array(z.array(z.number())) }).optional(),
});
async function registryRecords(
  source: 'Crossref' | 'DataCite',
  paper: Paper,
  fetchText: FetchText,
): Promise<Candidate[]> {
  const arxiv = arxivIdentity(paper.url) || arxivIdentity(paper.doi);
  if (source === 'DataCite') {
    const id = '10.48550/arXiv.' + arxiv;
    const json = JSON.parse(
      await fetchText('https://api.datacite.org/dois/' + encodeURIComponent(id)),
    );
    const attr = z
      .object({
        doi: z.string(),
        titles: z.array(z.object({ title: z.string() })),
        creators: z.array(
          z.object({
            name: z.string().optional(),
            givenName: z.string().optional(),
            familyName: z.string().optional(),
          }),
        ),
        publicationYear: z.number().nullable().optional(),
      })
      .parse(json.data.attributes);
    return [
      {
        doi: attr.doi,
        title: attr.titles[0]?.title ?? '',
        year: attr.publicationYear ?? null,
        url: 'https://doi.org/' + attr.doi,
        authors: attr.creators.map((x) =>
          x.familyName ? [x.givenName, x.familyName].filter(Boolean).join(' ') : (x.name ?? ''),
        ),
      },
    ];
  }
  const id = doi(paper.doi),
    exact = id && !arxivIdentity(id);
  const url = exact
    ? 'https://api.crossref.org/works/' + encodeURIComponent(id)
    : 'https://api.crossref.org/works?' +
      new URLSearchParams({
        'query.bibliographic': paper.title.slice(0, 320),
        rows: '4',
        select: 'DOI,title,author,issued',
      });
  const { message } = JSON.parse(await fetchText(url));
  return (exact ? [message] : z.array(z.unknown()).parse(message.items)).flatMap((raw) => {
    const r = crossrefWork.safeParse(raw);
    if (!r.success) return [];
    const w = r.data;
    return [
      {
        title: w.title?.[0] ?? '',
        authors: (w.author ?? []).map((a) => [a.given, a.family].filter(Boolean).join(' ')),
        year: w.issued?.['date-parts']?.[0]?.[0] ?? null,
        doi: w.DOI,
        url: 'https://doi.org/' + w.DOI,
      },
    ];
  });
}
export async function crosscheckPaper(
  paper: Paper,
  search: PaperSearch,
  fetchText: FetchText,
  fromArxiv: () => Promise<Paper[]>,
  stored: PaperSearch[],
) {
  const check = async (
    source: EvidenceSource,
    lookup: () => Promise<Candidate[]>,
  ): Promise<SourceEvidence> => {
    try {
      return bestEvidence(paper, source, await lookup());
    } catch (e) {
      const missing = e instanceof Error && /\b404\b/.test(e.message);
      return {
        source,
        status: missing ? 'unmatched' : 'unavailable',
        reason: missing ? '该来源没有这项记录' : '暂时无法访问此来源',
      };
    }
  };
  const lookups = [check('Crossref', () => registryRecords('Crossref', paper, fetchText))];
  if (arxivIdentity(paper.url) || arxivIdentity(paper.doi))
    lookups.push(check('DataCite', () => registryRecords('DataCite', paper, fetchText)));
  if (search.source !== 'arXiv') lookups.push(check('arXiv', fromArxiv));
  const reports = await Promise.all(lookups);
  for (const source of ['OpenAlex', 'arXiv'] as const) {
    if (source === search.source) continue;
    const candidates = stored.filter((s) => s.source === source).flatMap((s) => s.papers);
    if (!candidates.length) continue;
    const other = bestEvidence(paper, source, candidates),
      i = reports.findIndex((s) => s.source === source);
    if (i < 0) reports.push(other);
    else if (rank[other.status] > rank[reports[i]!.status]) reports[i] = other;
  }
  return {
    checkedAt: new Date().toISOString(),
    ...topicEvidence(search.query, paper),
    sources: [
      {
        source: search.source,
        status: 'original' as const,
        reason: '原始检索记录',
        url: paper.url,
        title: paper.title,
      },
      ...reports,
    ],
  } satisfies PaperCheck;
}
