import { lookup } from 'node:dns/promises';
import type { SkillCard } from '../../contracts/src/skills.js';
import { setTimeout as delay } from 'node:timers/promises';
import { PDF_LIMITS } from '../../contracts/src/pdf.js';
import {
  SavePaperSchema,
  type Paper,
  type PaperCard,
  type PaperSearch,
  type PaperReceipt,
  type SavePaper,
} from '../../contracts/src/paper-search.js';
import { scholarlyTools, type ScholarlyTool } from '../../contracts/src/mcp-presets.js';
import { capturePdfOriginal } from '../../documents/src/capture.js';
import { extractFrozenPdf } from '../../documents/src/broker.js';
import { createPdfKnowledgeGeneration } from '../../knowledge/src/pdf-generation.js';
import { paperFilename, paperHash } from '../../knowledge/src/paper-document.js';
import { readNetworkBody, type NetFetchDeps } from '../../kernel/src/net-fetch.js';
import { assertFetchTarget, assertResolvedAddresses } from '../../kernel/src/net-policy.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import { fetchAuthorizedHttps } from './network-transport.js';
import { arxivUrl, parseArxiv } from './paper-sources.js';
import { crosscheckPaper } from './paper-crosscheck.js';
import { PaperSelectionSchema, type PaperSelection } from '../../contracts/src/paper-search.js';

type Ports = { request<T>(method: string, input: unknown): Promise<T>; changed(): void };
export type PaperScope = { taskId: string; requestId: string; turnId: string };
type Original = { originalHash: string; originalSize: number };
export function paperDigest(search: PaperSearch, offset = 0) {
  return {
    searchId: search.id,
    query: search.query,
    total: search.total,
    count: search.papers.length,
    papers: search.papers.slice(offset, offset + 6).map((p, i) => ({
      ordinal: offset + i + 1,
      id: p.id,
      title: p.title,
      year: p.year,
      abstract: p.abstract.slice(0, 450),
    })),
    nextOffset: offset + 6 < search.papers.length ? offset + 6 : null,
  };
}
export class PaperService {
  private readonly jobs = new Map<string, Promise<PaperReceipt>>();
  private readonly stopping = new AbortController();
  private arxivTail = Promise.resolve();
  private nextArxiv = 0;
  constructor(
    private ports: Ports,
    private dataDir: string,
    private artifacts: ArtifactStore,
    private net: Partial<Pick<NetFetchDeps, 'fetch' | 'resolve'>> = {},
  ) {}
  stop() {
    this.stopping.abort();
  }
  async drain() {
    await Promise.allSettled([...this.jobs.values(), this.arxivTail]);
  }
  private async bytes(address: string, max: number, signal: AbortSignal) {
    let url = new URL(address);
    for (let hop = 0; hop < 4; hop++) {
      assertFetchTarget(url.href, [url.hostname]);
      const addresses = await (this.net.resolve?.(url.hostname) ??
        lookup(url.hostname, { all: true }).then((rows) => rows.map((row) => row.address)));
      assertResolvedAddresses(url.hostname, addresses);
      signal.throwIfAborted();
      const response = await (this.net.fetch ?? fetchAuthorizedHttps)(url.href, {
        redirect: 'manual',
        signal,
        addresses,
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        void response.body?.cancel().catch(() => {});
        const location = response.headers.get('location');
        if (!location) break;
        url = new URL(location, url);
        continue;
      }
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => {});
        throw new Error('论文来源返回 HTTP ' + response.status);
      }
      const bytes = await readNetworkBody(response, max, signal);
      if (bytes.length > max) throw new Error('论文文件超出大小限制。');
      return bytes;
    }
    throw new Error('论文链接的重定向未完成。');
  }
  async record(
    scope: PaperScope,
    source: PaperSearch['source'],
    query: string,
    goal: string,
    results: Pick<PaperSearch, 'total' | 'papers'>,
  ) {
    const report = await this.ports.request<PaperSearch>('papers.record', {
      id: scope.requestId,
      taskId: scope.taskId,
      turnId: scope.turnId,
      query,
      goal,
      source,
      createdAt: new Date().toISOString(),
      ...results,
    });
    this.ports.changed();
    return paperDigest(report);
  }
  private arxiv(query: string, limit: number, signal: AbortSignal, authorize: () => Promise<void>) {
    const work = this.arxivTail.then(async () => {
      await delay(Math.max(0, this.nextArxiv - Date.now()), undefined, { signal });
      await authorize();
      this.nextArxiv = Date.now() + 3100;
      return parseArxiv(
        (await this.bytes(arxivUrl(query, limit), 2 * 1024 * 1024, signal)).toString('utf8'),
      );
    });
    this.arxivTail = work.then(
      () => {},
      () => {},
    );
    return work;
  }
  async check(input: PaperSelection, signal: AbortSignal, authorize: () => Promise<void>) {
    await authorize();
    const { taskId, searchId, ordinal } = input;
    const [search] = await this.ports.request<PaperCard[]>('papers.cards', { taskId, searchId });
    const paper = search?.papers[ordinal - 1];
    if (!search || !paper) throw new Error('当前会话中找不到这篇论文。');
    const related = await this.ports.request<{ searches: { searchId: string }[] }>(
      'papers.recent',
      { taskId, query: paper.title.slice(0, 150), offset: 0 },
    );
    const others = await Promise.all(
      related.searches
        .filter((s) => s.searchId !== searchId)
        .map((s) =>
          this.ports.request<PaperSearch[]>('papers.cards', { taskId, searchId: s.searchId }),
        ),
    );
    const fetchText = async (url: string) => {
      await authorize();
      return (await this.bytes(url, 2 * 1024 * 1024, signal)).toString('utf8');
    };
    const check = await crosscheckPaper(
      paper,
      search,
      fetchText,
      async () => (await this.arxiv(paper.title.slice(0, 440), 4, signal, authorize)).papers,
      others.flat(),
    );
    signal.throwIfAborted();
    await authorize();
    await this.ports.request('papers.check', { ...input, check });
    this.ports.changed();
    return check;
  }
  async invoke(
    tool: ScholarlyTool,
    args: Record<string, unknown>,
    scope: PaperScope,
    signal: AbortSignal,
    authorize: () => Promise<void>,
  ) {
    const { taskId } = scope;
    await authorize();
    switch (tool) {
      case 'search_papers': {
        const { query, goal, limit } = scholarlyTools.search_papers.schema.parse(args);
        const results = await this.arxiv(query, limit ?? 12, signal, authorize);
        await authorize();
        return this.record(scope, 'arXiv', query, goal ?? query, results);
      }
      case 'recall_papers': {
        const { searchId, offset, query } = scholarlyTools.recall_papers.schema.parse(args);
        if (!searchId)
          return this.ports.request('papers.recent', {
            taskId,
            offset: offset ?? 0,
            query: query ?? '',
          });
        const cards = await this.ports.request<PaperCard[]>('papers.cards', { taskId, searchId });
        return cards.map((card) => ({
          ...paperDigest(card, offset),
          saved: card.papers.flatMap((p, i) => (card.receipts[p.id] ? [i + 1] : [])),
        }));
      }
      case 'review_papers': {
        const result = await this.ports.request('papers.review', { ...args, taskId });
        this.ports.changed();
        return result;
      }
      case 'check_paper':
        return this.check(PaperSelectionSchema.parse({ ...args, taskId }), signal, authorize);
      case 'save_paper':
        return this.save(SavePaperSchema.parse({ ...args, taskId }), undefined, signal, authorize);
      case 'search_library':
        return this.ports.request('papers.saved', { ...args, taskId });
      case 'read_paper':
        return this.ports.request('papers.read', { ...args, taskId });
      case 'read_skill': {
        const { skill, paths } = scholarlyTools.read_skill.schema.parse(args);
        if (!skill) {
          const { catalog } = await this.ports.request<{ catalog: SkillCard[] }>('skills.manage', {
            action: 'catalog',
            taskId,
          });
          return {
            skills: catalog
              .filter((card) => card.owner === 'BUILTIN' && card.name.startsWith('ieee-'))
              .map(({ name, description }) => ({ name, description })),
          };
        }
        return this.ports.request('skills.manage', {
          action: 'resources',
          taskId,
          name: skill,
          paths: paths ?? ['SKILL.md', 'manifest.yaml'],
        });
      }
    }
  }
  async save(
    input: SavePaper,
    path?: string,
    signal?: AbortSignal,
    authorize = async () => {},
  ): Promise<PaperReceipt> {
    const selection = { taskId: input.taskId, searchId: input.searchId, ordinal: input.ordinal };
    await authorize();
    const { paper, receipt, original } = await this.ports.request<{
      paper: Paper;
      receipt: PaperReceipt;
      original?: Original;
    }>('papers.save', input);
    this.ports.changed();
    if (receipt.pdf || (!path && !paper.pdf && !original)) return receipt;
    const pending = this.jobs.get(receipt.pdfRequestId);
    if (pending) {
      if (!path) return pending;
      const previous = await pending.catch(() => null);
      return previous?.pdf ? previous : this.save(input, path, signal, authorize);
    }
    const deadline = AbortSignal.any([
      this.stopping.signal,
      AbortSignal.timeout(55000),
      ...(signal ? [signal] : []),
    ]);
    const work = (async () => {
      try {
        await authorize();
        await this.ports.request('papers.download', { selection });
        let captured = original;
        if (path) captured = await capturePdfOriginal(this.dataDir, path, { signal: deadline });
        else if (paper.pdf && (!captured || receipt.pdfState === 'failed')) {
          try {
            const bytes = await this.bytes(paper.pdf, PDF_LIMITS.originalBytes, deadline);
            if (!bytes.subarray(0, 1024).includes(Buffer.from('%PDF-')))
              throw new Error('下载的文件不是 PDF。');
            const file = this.artifacts.put(bytes);
            captured = { originalHash: file.hash, originalSize: file.size };
          } catch (error) {
            if (!captured || deadline.aborted) throw error;
          }
        }
        if (!captured) throw new Error('没有可导入的 PDF。');
        await authorize();
        const frozen = { originalHash: captured.originalHash, originalSize: captured.originalSize };
        await this.ports.request('papers.download', { selection, original: frozen });
        const parsed = await extractFrozenPdf(
          this.dataDir,
          frozen.originalHash,
          frozen.originalSize,
          { signal: deadline },
        );
        deadline.throwIfAborted();
        await authorize();
        const documentPath = paperFilename(paper) + '.pdf';
        const { summary } = createPdfKnowledgeGeneration(
          this.dataDir,
          [{ ...frozen, documentPath, title: paper.title.slice(0, 256), parsed }],
          { id: receipt.pdfRequestId, label: receipt.label },
        );
        return await this.ports.request<PaperReceipt>('papers.pdf', {
          selection,
          summary,
          documentId: paperHash(documentPath),
        });
      } catch (error) {
        const latest = await this.ports.request<PaperReceipt>('papers.download', {
          selection,
          failed: true,
        });
        if (signal?.aborted) throw error;
        return latest;
      } finally {
        this.jobs.delete(receipt.pdfRequestId);
        this.ports.changed();
      }
    })();
    this.jobs.set(receipt.pdfRequestId, work);
    return work;
  }
}
