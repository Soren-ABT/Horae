import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { bestEvidence, topicEvidence } from '../packages/control/src/paper-crosscheck.js';
import { callScholarlyMcp } from '../packages/control/src/scholarly-mcp.js';
import { PaperService } from '../packages/control/src/paper-service.js';
import { readMcpServer } from '../packages/kernel/src/mcp-registry.js';
import { PaperLibrary } from '../packages/kernel/src/paper-library.js';
import { branchFixture } from './helpers/backend-branches.js';
import type { PaperCheck, PaperSearch } from '../packages/contracts/src/paper-search.js';
const paper = {
  title: 'Deep Residual Learning for Image Recognition',
  authors: ['Kaiming He'],
  year: 2015,
  url: 'https://arxiv.org/abs/1512.03385v1',
  doi: null,
};
test('distinguishes a shared record, uncertain versions and bibliographic collisions', () => {
  const check = (
    other: Partial<Omit<typeof paper, 'year' | 'doi'>> & { doi?: string; year?: number | null },
  ) => bestEvidence(paper, 'Crossref', [{ ...paper, url: 'https://example.org/paper', ...other }]);
  expect(
    check({ url: 'https://doi.org/10.48550/arXiv.1512.03385', title: 'A retitled revision' })
      .status,
  ).toBe('same');
  expect(check({ title: paper.title.toUpperCase(), year: 2016 }).status).toBe('same');
  expect(check({ authors: ['Other Author'] }).status).toBe('possible');
  expect(check({ authors: ['Different He'] }).status).toBe('possible');
  expect(check({ authors: ['He, K.'] }).status).toBe('same');
  expect(check({ year: null }).status).toBe('possible');
  expect(check({ year: 2024 }).status).toBe('possible');
  expect(check({ title: 'Methods for telescope mirrors', authors: [] }).status).toBe('unmatched');
  expect(
    bestEvidence({ ...paper, doi: '10.1000/first' }, 'Crossref', [
      { ...paper, url: 'https://example.org/paper', doi: '10.1000/second' },
    ]).status,
  ).toBe('possible');
  expect(
    topicEvidence('residual learning experiment', {
      ...paper,
      abstract: 'The experiment evaluates deep networks.',
    }),
  ).toMatchObject({ inTitle: ['residual', 'learning'], inAbstract: ['experiment'] });
  expect(
    topicEvidence('循环网络分类', { title: '循环网络', abstract: '本文讨论分类方法' }).inAbstract,
  ).toContain('分类');
});
test.skipIf(process.env.HORAE_LIVE_PAPERS !== '1')(
  'checks a real arXiv result against DOI registries through the bundled MCP',
  async () => {
    const e = branchFixture(),
      taskId = e.taskId,
      searchId = randomUUID();
    const library = new PaperLibrary(e.store, e.artifacts, e.owner),
      server = readMcpServer(e.store, 'arxiv')!;
    const ports: Record<string, (raw: unknown) => unknown> = {
      'papers.cards': (x) => library.cards(x),
      'papers.recent': (x) => library.recent(x),
      'papers.check': (x) => library.check(x),
      'papers.record': (raw) => {
        const r = raw as PaperSearch;
        e.store.putRecord('paper-search', r.id, r);
        return r;
      },
    };
    const service = new PaperService(
      {
        request: async <T>(method: string, args: unknown) => ports[method]!(args) as T,
        changed() {},
      },
      e.directory,
      e.artifacts,
    );
    const scope = { taskId, requestId: searchId, turnId: randomUUID() },
      signal = AbortSignal.timeout(100000);
    const invoke = (tool: string, args: Record<string, unknown>) =>
      callScholarlyMcp(
        server.config,
        { tool, catalogHash: server.catalog!.catalogHash, arguments: args },
        signal,
        (name, values) => service.invoke(name, values, scope, signal, async () => {}),
      );
    try {
      const result = await invoke('search_papers', {
        query: '"Deep Residual Learning for Image Recognition"',
        limit: 6,
      });
      expect(result.status, result.text).toBe('SUCCEEDED');
      const record = library.cards({ taskId, searchId })[0]!;
      const ordinal = record.papers.findIndex((p) => p.url.includes('1512.03385')) + 1;
      expect(ordinal).toBeGreaterThan(0);
      const response = await invoke('check_paper', { searchId, ordinal });
      expect(response.status, response.text).toBe('SUCCEEDED');
      const check: PaperCheck = JSON.parse(response.text);
      console.log(
        'Live bibliographic evidence',
        record.papers[ordinal - 1]!.title,
        JSON.stringify(check.sources),
      );
      expect(check.sources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ source: 'Crossref', status: 'same' }),
          expect.objectContaining({ source: 'DataCite', status: 'same' }),
        ]),
      );
      expect(library.cards({ taskId, searchId })[0]?.checks?.[ordinal]).toEqual(check);
    } finally {
      service.stop();
      await service.drain();
      e.close();
    }
  },
  110000,
);
