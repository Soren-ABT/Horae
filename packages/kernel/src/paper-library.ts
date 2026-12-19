import { z } from 'zod';
import {
  HoraeError,
  IdentifierSchema,
  canonicalJson,
  type Task,
} from '../../contracts/src/index.js';
import {
  PaperCardsQuery,
  PaperHeadersQuery,
  type PaperCardHeader,
  PaperReviewSchema,
  PaperCheckSchema,
  PaperSearchSchema,
  PaperSelectionSchema,
  SavePaperSchema,
  type Paper,
  type PaperCard,
  type PaperReceipt,
  type PaperSearch,
  type PaperLibraryRef,
} from '../../contracts/src/paper-search.js';
import type { ConversationRecord, NavigationProject } from '../../contracts/src/navigation.js';
import type { UserToolRequest } from '../../contracts/src/user-task.js';
import { KnowledgeSummarySchema } from '../../contracts/src/knowledge.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { expectedKnowledgeCatalog } from '../../knowledge/src/catalog.js';
import { paperHash, paperMetadata } from '../../knowledge/src/paper-document.js';
import { KnowledgeCorpus } from '../../knowledge/src/corpus.js';
import { KnowledgeAuthority, knowledgeRanking } from './knowledge-state.js';
import { scholarlyTools } from '../../contracts/src/mcp-presets.js';

const SEARCH = 'paper-search',
  SAVED = 'paper-library-entry',
  REVIEW = 'paper-search-review';
type Original = { originalHash: string; originalSize: number };
type Saved = {
  taskId: string;
  paper: Paper;
  receipt: PaperReceipt;
  original?: Original;
  downloadEpoch?: number;
};
const unavailable = () => new HoraeError('PAPER_UNAVAILABLE', '当前会话中找不到这篇论文。');

function researchQuery(query: string) {
  return query
    .replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)(?=10\.\d+\/)/, '')
    .replace(
      /^(?:https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/|arxiv:\s*)(\d{4}\.\d{4,5}(?:v\d+)?)(?:\.pdf)?$/,
      '$1',
    );
}

function abstractWindow(text: string, phrase: string) {
  if (!phrase || text.length <= 240) return text.slice(0, 240);
  const lower = text.toLowerCase();
  const exact = lower.indexOf(phrase);
  const start =
    exact >= 0
      ? exact
      : Math.min(
          ...phrase
            .split(/\s+/)
            .map((term) => lower.indexOf(term))
            .filter((i) => i >= 0),
        );
  if (!Number.isFinite(start)) return text.slice(0, 240);
  let offset = Math.min(text.length - 240, Math.max(0, start - 60));
  if (offset && /[\uDC00-\uDFFF]/.test(text[offset]!)) offset--;
  return text.slice(offset, offset + 240).replace(/[\uD800-\uDBFF]$/, '');
}

export class PaperLibrary {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private owner: { id: string; epoch: number },
  ) {}
  private write<T>(work: () => T) {
    return this.store.transaction(() => {
      this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now());
      return work();
    });
  }
  private scope(taskId: string) {
    const task = this.store.getRecord<Task>('task', taskId);
    if (!task) throw unavailable();
    const ranking = knowledgeRanking(task.mode);
    const chat = this.store.getRecord<ConversationRecord>('navigation-conversation', taskId);
    const project = chat?.projectId
      ? this.store.getRecord<NavigationProject>('navigation-project', chat.projectId)
      : null;
    return project && !project.deletedAt
      ? { id: 'project-' + project.id, label: project.name, ranking }
      : { id: 'chat-' + taskId, label: chat?.title || '当前对话', ranking };
  }
  private key(scope: string, paper: Pick<Paper, 'id' | 'doi'>) {
    return paperHash(canonicalJson([scope, paper.doi?.toLowerCase() || paper.id]));
  }
  private getSearch(taskId: string, id: string) {
    const report = this.store.getRecord<PaperSearch>(SEARCH, id);
    if (!report || report.taskId !== taskId) throw unavailable();
    return report;
  }
  private selected(raw: unknown) {
    const input = SavePaperSchema.parse(raw);
    const scope = this.scope(input.taskId);
    const search = this.getSearch(input.taskId, input.searchId);
    const paper = search.papers[input.ordinal - 1];
    if (!paper) throw unavailable();
    const key = this.key(scope.id, paper);
    return { input, scope, paper, key, saved: this.store.getRecord<Saved>(SAVED, key) };
  }
  record(raw: unknown) {
    const report = PaperSearchSchema.parse(raw);
    return this.write(() => {
      const call = this.store.getRecord<UserToolRequest>('user-tool-request', report.id);
      if (
        call?.taskId !== report.taskId ||
        call.sourceTurnId !== report.turnId ||
        call.state !== 'DISPATCHED' ||
        call.call.name !== 'mcp.call' ||
        call.call.arguments.tool !== (report.source === 'arXiv' ? 'search_papers' : 'search_works')
      )
        throw unavailable();
      const previous = this.store.getRecord<PaperSearch>(SEARCH, report.id);
      if (previous) return previous;
      this.store.putRecord(SEARCH, report.id, report);
      this.store.appendEvent({
        taskId: report.taskId,
        type: 'PaperSearchCompleted',
        payload: { searchId: report.id, turnId: report.turnId, count: report.papers.length },
      });
      return report;
    });
  }
  cards(raw: unknown): PaperCard[] {
    const { taskId, searchId, turnIds } = PaperCardsQuery.parse(raw);
    const scope = this.scope(taskId);
    const searches = searchId
      ? [this.getSearch(taskId, searchId)]
      : this.store.db
          .prepare<[string, string | null, string], { json: string }>(
            "SELECT json FROM records WHERE kind='paper-search' AND json_extract(json,'$.taskId')=? AND (? IS NULL OR json_extract(json,'$.turnId') IN (SELECT value FROM json_each(?))) ORDER BY json_extract(json,'$.createdAt') DESC LIMIT 160",
          )
          .all(taskId, turnIds ? 'filter' : null, JSON.stringify(turnIds ?? []))
          .map((row) => PaperSearchSchema.parse(JSON.parse(row.json)));
    return searches
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((search) => ({
        ...search,
        review: this.store.getRecord<PaperCard['review']>(REVIEW, search.id) ?? null,
        receipts: Object.fromEntries(
          search.papers.flatMap((paper) => {
            const saved = this.store.getRecord<Saved>(SAVED, this.key(scope.id, paper));
            return saved ? [[paper.id, this.receipt(saved)]] : [];
          }),
        ),
      }));
  }
  headers(raw: unknown): PaperCardHeader[] {
    const { taskId, turnIds } = PaperHeadersQuery.parse(raw);
    const scope = this.scope(taskId);
    const rows = this.store.db
      .prepare<
        [string, string],
        Omit<PaperCardHeader, 'collections' | 'taskId'> & { identities: string }
      >(
        `
      SELECT id, json_extract(json,'$.turnId') AS turnId, json_extract(json,'$.query') AS query,
        json_extract(json,'$.source') AS source,
        (SELECT json_group_array(json_object('id',json_extract(value,'$.id'),'doi',json_extract(value,'$.doi')))
           FROM json_each(records.json,'$.papers')) AS identities
      FROM records WHERE kind='paper-search' AND json_extract(json,'$.taskId')=?
        AND json_extract(json,'$.turnId') IN (SELECT value FROM json_each(?))
      ORDER BY json_extract(json,'$.createdAt') DESC`,
      )
      .all(taskId, JSON.stringify(turnIds));
    const receipt = this.store.db.prepare<[string], { label: string }>(
      "SELECT json_extract(json,'$.receipt.label') AS label FROM records WHERE kind='paper-library-entry' AND id=?",
    );
    return rows.map(({ identities, ...header }) => {
      const groups = new Map<string, number>();
      for (const paper of JSON.parse(identities) as Pick<Paper, 'id' | 'doi'>[]) {
        const item = receipt.get(this.key(scope.id, paper));
        if (item) groups.set(item.label, (groups.get(item.label) ?? 0) + 1);
      }
      return { ...header, taskId, collections: [...groups] };
    });
  }
  private receipt(saved: Saved): PaperReceipt {
    return saved.receipt.pdfState === 'importing' && saved.downloadEpoch !== this.owner.epoch
      ? { ...saved.receipt, pdfState: 'failed' }
      : saved.receipt;
  }
  recent(raw: unknown) {
    const {
      taskId,
      query = '',
      offset = 0,
    } = scholarlyTools.recall_papers.schema
      .omit({ searchId: true })
      .extend({ taskId: IdentifierSchema })
      .parse(raw);
    this.scope(taskId);
    const rows = this.store.db
      .prepare<
        [string, string, string, string, number],
        { id: string; query: string; createdAt: string; count: number }
      >(
        `
      SELECT id,json_extract(json,'$.query') AS query,json_extract(json,'$.createdAt') AS createdAt,json_array_length(json,'$.papers') AS count
      FROM records WHERE kind='paper-search' AND json_extract(json,'$.taskId')=?
      AND (?='' OR instr(lower(json_extract(json,'$.goal') || ' ' || json_extract(json,'$.query')),?)>0
        OR EXISTS(SELECT 1 FROM json_each(records.json,'$.papers') WHERE instr(lower(json_extract(value,'$.title')),?)>0))
      ORDER BY createdAt DESC,id LIMIT 9 OFFSET ?`,
      )
      .all(taskId, query, query.toLowerCase(), query.toLowerCase(), offset);
    return {
      searches: rows.slice(0, 8).map(({ id, ...summary }) => ({ searchId: id, ...summary })),
      nextOffset: rows.length > 8 ? offset + 8 : null,
    };
  }
  review(raw: unknown) {
    const { taskId, searchId, ...review } = PaperReviewSchema.extend({
      taskId: IdentifierSchema,
      searchId: IdentifierSchema,
    }).parse(raw);
    return this.write(() => {
      const search = this.getSearch(taskId, searchId);
      if (
        review.assessments.some((item) => item.ordinal > search.papers.length) ||
        new Set(review.assessments.map((item) => item.ordinal)).size !== review.assessments.length
      )
        throw unavailable();
      this.store.putRecord(REVIEW, search.id, review);
      this.store.appendEvent({ taskId, type: 'PaperSearchReviewed', payload: { searchId } });
      return { searchId, reviewed: review.assessments.length };
    });
  }
  check(raw: unknown) {
    const { taskId, searchId, ordinal, check } = PaperSelectionSchema.extend({
      check: PaperCheckSchema,
    }).parse(raw);
    return this.write(() => {
      const report = this.getSearch(taskId, searchId);
      if (!report.papers[ordinal - 1]) throw unavailable();
      this.store.putRecord(SEARCH, searchId, {
        ...report,
        checks: { ...report.checks, [ordinal]: check },
      });
      return { searchId, ordinal };
    });
  }
  save(raw: unknown) {
    return this.write(() => {
      const { input, scope, paper, key, saved } = this.selected(raw);
      if (saved)
        return {
          paper,
          receipt: this.receipt(saved),
          ...(saved.original ? { original: saved.original } : {}),
        };
      const stage = input.stage ?? '参考文献';
      const label = scope.label.slice(0, 180) + ' / ' + stage;
      const id =
        'papers-' +
        paperHash(canonicalJson([scope.id, stage])).slice(0, 20) +
        '-' +
        key.slice(0, 24);
      const { summary, documentId } = paperMetadata(this.artifacts, { id, label }, paper);
      new KnowledgeAuthority(this.store, this.artifacts).register({
        summary,
        catalog: expectedKnowledgeCatalog(),
      });
      const receipt: PaperReceipt = {
        label,
        metadata: { collectionId: id, generationHash: summary.generationHash, documentId },
        pdf: null,
        pdfState: paper.pdf ? 'available' : 'missing',
        pdfRequestId: id + '-pdf',
      };
      this.store.putRecord(SAVED, key, { taskId: scope.id, paper, receipt });
      this.store.appendEvent({
        taskId: input.taskId,
        type: 'PaperSavedToLibrary',
        payload: { searchId: input.searchId, ordinal: input.ordinal, collectionId: id },
      });
      return { paper, receipt };
    });
  }
  download(raw: unknown) {
    const { selection, original, failed } = z
      .strictObject({
        selection: PaperSelectionSchema,
        original: z
          .strictObject({
            originalHash: z.string().regex(/^[0-9a-f]{64}$/),
            originalSize: z
              .number()
              .int()
              .positive()
              .max(16 * 1024 * 1024),
          })
          .optional(),
        failed: z.boolean().optional(),
      })
      .parse(raw);
    return this.write(() => {
      const { key, saved } = this.selected(selection);
      if (!saved) throw unavailable();
      if (saved.receipt.pdf) return saved.receipt;
      if (original) saved.original = original;
      saved.downloadEpoch = this.owner.epoch;
      saved.receipt.pdfState = failed ? 'failed' : 'importing';
      this.store.putRecord(SAVED, key, saved);
      return saved.receipt;
    });
  }
  pdf(raw: unknown) {
    const { selection, summary, documentId } = z
      .strictObject({
        selection: PaperSelectionSchema,
        summary: KnowledgeSummarySchema,
        documentId: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .parse(raw);
    return this.write(() => {
      const { saved, key } = this.selected(selection);
      if (
        !saved ||
        saved.receipt.pdfRequestId !== summary.id ||
        saved.receipt.label !== summary.label
      )
        throw unavailable();
      if (saved.receipt.pdf) return saved.receipt;
      const authority = new KnowledgeAuthority(this.store, this.artifacts);
      const binding = {
        collectionId: summary.id,
        generationHash: summary.generationHash,
        documentId,
      };
      if (
        !authority
          .load(binding)
          .documents.some((doc) => doc.id === documentId && doc.mediaType === 'application/pdf')
      )
        throw unavailable();
      authority.register({ summary, catalog: expectedKnowledgeCatalog() });
      saved.receipt = { ...saved.receipt, pdf: binding, pdfState: 'saved' };
      this.store.putRecord(SAVED, key, saved);
      this.store.appendEvent({
        taskId: selection.taskId,
        type: 'PaperPdfSaved',
        payload: { searchId: selection.searchId, ordinal: selection.ordinal },
      });
      return saved.receipt;
    });
  }
  saved(raw: unknown) {
    const { taskId, query } = scholarlyTools.search_library.schema
      .extend({ taskId: IdentifierSchema })
      .parse(raw);
    const scope = this.scope(taskId);
    const normalized = query.toLowerCase().trim();
    const phrase = scope.ranking === 'research-v2' ? researchQuery(normalized) : '';
    const terms = (phrase || normalized).split(/\s+/u).filter(Boolean);
    // json_each has its own hidden json column. Always qualify the outer paper's JSON.
    const matches = `WHERE kind='paper-library-entry' AND json_extract(json,'$.taskId')=?
      AND NOT EXISTS (SELECT 1 FROM json_each(?) AS term WHERE instr(lower(
        json_extract(records.json,'$.paper.title') || ' ' || json_extract(records.json,'$.paper.abstract') || ' ' ||
        coalesce(json_extract(records.json,'$.paper.doi'),'') || ' ' || json_extract(records.json,'$.paper.id')),term.value)=0)`;
    // Rank before the limit. A matching title may be beyond the first twelve record IDs.
    const rows = phrase
      ? this.store.db
          .prepare<[string, string, string], { json: string }>(
            `SELECT json FROM records CROSS JOIN (SELECT ? AS phrase) ${matches}
      ORDER BY CASE
        WHEN lower(json_extract(json,'$.paper.doi'))=phrase
          OR lower(json_extract(json,'$.paper.id')) IN (phrase, 'arxiv:' || phrase) THEN 0
        WHEN lower(json_extract(json,'$.paper.title'))=phrase THEN 1
        WHEN instr(lower(json_extract(json,'$.paper.title')),phrase)>0 THEN 2
        WHEN instr(lower(json_extract(json,'$.paper.abstract')),phrase)>0 THEN 3
        ELSE 4 END, id LIMIT 12`,
          )
          .all(phrase, scope.id, JSON.stringify(terms))
      : this.store.db
          .prepare<[string, string], { json: string }>(
            `SELECT json FROM records ${matches} ORDER BY id LIMIT 12`,
          )
          .all(scope.id, JSON.stringify(terms));
    return rows
      .map((row) => JSON.parse(row.json) as Saved)
      .map(({ paper, receipt }) => ({
        id: paper.id,
        title: paper.title,
        abstract: abstractWindow(paper.abstract, phrase),
        label: receipt.label,
        pdf: !!receipt.pdf,
      }));
  }
  read(raw: unknown) {
    const { taskId, paperId, query, offsetBytes } = scholarlyTools.read_paper.schema
      .extend({ taskId: IdentifierSchema })
      .parse(raw);
    const scope = this.scope(taskId);
    const row = this.store.db
      .prepare<[string, string], { json: string }>(
        "SELECT json FROM records WHERE kind='paper-library-entry' AND json_extract(json,'$.taskId')=? AND json_extract(json,'$.paper.id')=? LIMIT 1",
      )
      .get(scope.id, paperId);
    const saved = row ? (JSON.parse(row.json) as Saved) : undefined;
    if (!saved) throw unavailable();
    const ref: PaperLibraryRef = saved.receipt.pdf ?? saved.receipt.metadata;
    const corpus = new KnowledgeCorpus(
      this.artifacts.directory,
      ref.generationHash,
      [ref.documentId],
      scope.ranking,
    );
    return {
      source: saved.receipt.pdf ? 'PDF' : 'metadata',
      ...corpus.execute(
        query
          ? { name: 'knowledge.search', arguments: { query, limit: 3, cursor: 0 } }
          : {
              name: 'knowledge.read',
              arguments: {
                documentId: ref.documentId,
                offsetBytes: offsetBytes ?? 0,
                maxBytes: 2500,
              },
            },
      ),
    };
  }
}
