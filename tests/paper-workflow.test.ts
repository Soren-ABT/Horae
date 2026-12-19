import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { branchFixture, proposal } from './helpers/backend-branches.js';
import { makePdf } from './helpers/pdf-fixtures.js';
import { McpTaskGrants } from '../packages/kernel/src/mcp-task-grants.js';
import { readMcpServer } from '../packages/kernel/src/mcp-registry.js';
import { PaperLibrary } from '../packages/kernel/src/paper-library.js';
import { SkillAuthority } from '../packages/kernel/src/skills.js';
import { PaperService } from '../packages/control/src/paper-service.js';
import { callScholarlyMcp } from '../packages/control/src/scholarly-mcp.js';
import { executeReleasedMcpTool } from '../packages/kernel/src/mcp-tool-runner.js';
import type { KernelClient } from '../packages/kernel/src/index.js';
import { openAlexPapers, parseArxiv } from '../packages/control/src/paper-sources.js';
import { KnowledgeAuthority } from '../packages/kernel/src/knowledge-state.js';
import { openStore, ArtifactStore } from '../packages/storage/src/index.js';
import {
  eventRetentionPolicy,
  recordRetentionPolicy,
} from '../packages/kernel/src/artifact-retention-policy.js';
import { paperFolderId } from '../packages/contracts/src/knowledge-library.js';
import type { UserToolRequest } from '../packages/contracts/src/user-task.js';
import { ieeeSkillSources, readIeeeResources } from '../packages/knowledge/src/ieee-pack.js';

const atom =
  '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:o="http://a9.com/-/spec/opensearch/1.1/"><o:totalResults>17</o:totalResults>' +
  ['First study', 'Second study']
    .map(
      (title, i) =>
        '<entry><id>https://arxiv.org/abs/2401.1000' +
        i +
        'v1</id><title>' +
        title +
        '</title><published>2024-01-02</published><summary>Experimental findings for ' +
        title +
        '</summary><author><name>Alex Lin</name></author></entry>',
    )
    .join('') +
  '</feed>';

test('connects a released MCP search, its original ordinals, review, PDF retry and project library', async () => {
  const e = branchFixture();
  const taskId = e.taskId;
  try {
    const projectId = randomUUID();
    e.store.putRecord('navigation-project', projectId, { id: projectId, name: '研究项目' });
    e.store.putRecord('navigation-conversation', taskId, { projectId, title: '选题' });
    const grants = new McpTaskGrants(e.store, e.owner, (id) => e.engine.view(id).task);
    const server = readMcpServer(e.store, 'arxiv')!;
    grants.change({
      action: 'grant',
      taskId,
      serverId: 'arxiv',
      serverRevision: server.revision,
      expectedGrantRevision: null,
      catalogHash: server.catalog!.catalogHash,
      allowedTools: server.config.permittedTools,
    });
    const papers = new PaperLibrary(e.store, e.artifacts, e.owner);
    const skills = new SkillAuthority(
      e.store,
      e.artifacts,
      e.owner,
      (id) => e.engine.view(id).task,
    );
    const handlers: Record<string, (raw: unknown) => unknown> = {
      'papers.record': (raw) => papers.record(raw),
      'papers.cards': (raw) => papers.cards(raw),
      'papers.review': (raw) => papers.review(raw),
      'papers.check': (raw) => papers.check(raw),
      'papers.save': (raw) => papers.save(raw),
      'papers.download': (raw) => papers.download(raw),
      'papers.pdf': (raw) => papers.pdf(raw),
      'papers.recent': (raw) => papers.recent(raw),
      'papers.saved': (raw) => papers.saved(raw),
      'papers.read': (raw) => papers.read(raw),
      'skills.manage': (raw) => skills.manage(raw),
    };
    let pdfRequests = 0,
      notifications = 0;
    const file = makePdf([{ text: 'Recovered source evidence in this paper.' }]);
    const service = new PaperService(
      {
        request: async <T>(method: string, input: unknown) => handlers[method]!(input) as T,
        changed: () => {
          notifications++;
        },
      },
      e.directory,
      e.artifacts,
      {
        resolve: async () => ['1.1.1.1'],
        fetch: async (address) => {
          if (new URL(address).pathname === '/api/query') return new Response(atom);
          if (new URL(address).hostname === 'api.crossref.org')
            return Response.json({
              message: {
                items: [
                  {
                    DOI: '10.1234/example',
                    title: ['Second study'],
                    author: [{ given: 'Alex', family: 'Lin' }],
                    issued: { 'date-parts': [[2024]] },
                  },
                ],
              },
            });
          if (new URL(address).hostname === 'api.datacite.org')
            return new Response('', { status: 503 });
          pdfRequests++;
          if (pdfRequests === 1) return new Response('offline', { status: 503 });
          if (pdfRequests === 2) return new Response('%PDF-1.7\nTruncated test document.');
          return new Response(new Uint8Array(file));
        },
      },
    );
    expect(e.current().paperSearchTurnIds).toBeUndefined();
    e.start();
    e.settle(e.issue(), {
      ...proposal('tool'),
      tool: {
        name: 'mcp.call',
        arguments: {
          serverId: 'arxiv',
          tool: 'search_papers',
          arguments: { query: 'machine learning', goal: '寻找实验依据', limit: 6 },
        },
      },
    });
    const issued = e.release(),
      descriptor = issued.descriptor;
    expect(descriptor).toHaveProperty('mcp');
    if (!descriptor || !('mcp' in descriptor)) throw Error('expected a released MCP request');
    const request = issued.request!;
    const scope = { taskId, requestId: request.id, turnId: request.sourceTurnId };
    const client = {
      request: async (method: string, input: unknown) =>
        method === 'mcp.toolLease' ? grants.lease(input) : e.engine.userToolResult(input),
      putArtifact: async (text: string) => e.artifacts.put(text),
    } as unknown as KernelClient;
    await executeReleasedMcpTool(client, issued, descriptor, {
      mcp: {
        call: (s, call, signal, check, actual) => {
          expect(actual).toEqual(scope);
          return callScholarlyMcp(
            s.config,
            call,
            signal ?? new AbortController().signal,
            (tool, args) =>
              service.invoke(tool, args, actual!, new AbortController().signal, check),
          );
        },
      },
    });
    expect(e.store.getRecord<UserToolRequest>('user-tool-request', request.id)?.state).toBe(
      'SUCCEEDED',
    );
    expect(e.current().messages.some((m) => m.kind === 'tool' && m.turnId === scope.turnId)).toBe(
      true,
    );
    expect(e.current().paperSearchTurnIds).toEqual([scope.turnId]);
    const searchId = request.id,
      select = { taskId, searchId, ordinal: 2 };
    expect(
      papers.cards({ taskId, turnIds: [scope.turnId] })[0]?.papers.map((p) => p.title),
    ).toEqual(['First study', 'Second study']);
    const noSignal = new AbortController().signal;
    const checkResult = await callScholarlyMcp(
      server.config,
      {
        tool: 'check_paper',
        catalogHash: server.catalog!.catalogHash,
        arguments: { searchId, ordinal: 2 },
      },
      noSignal,
      (tool, args) => service.invoke(tool, args, scope, noSignal, async () => {}),
    );
    expect(checkResult.status).toBe('SUCCEEDED');
    expect(JSON.parse(checkResult.text).sources).toMatchObject([
      { source: 'arXiv', status: 'original' },
      { source: 'Crossref', status: 'same' },
      { source: 'DataCite', status: 'unavailable' },
    ]);
    const available = (await service.invoke('read_skill', {}, scope, noSignal, async () => {})) as {
      skills: { name: string }[];
    };
    expect(available.skills).toHaveLength(10);
    const skill = (await service.invoke(
      'read_skill',
      {
        skill: 'ieee-writing',
        paths: ['manifest.yaml', '../_shared/references/ieee-engineering-logic.md'],
      },
      scope,
      noSignal,
      async () => {},
    )) as { files: { path: string }[] };
    expect(skill.files.map((file) => file.path)).toEqual([
      'manifest.yaml',
      '../_shared/references/ieee-engineering-logic.md',
    ]);
    await service.invoke(
      'review_papers',
      {
        searchId,
        summary: 'Consider [2].',
        assessments: [{ ordinal: 2, score: 92, reason: 'Relevant experimental comparison' }],
      },
      scope,
      noSignal,
      async () => {},
    );
    const saved = await service.invoke(
      'save_paper',
      { searchId, ordinal: 2, stage: '文献综述' },
      scope,
      noSignal,
      async () => {},
    );
    expect(saved).toMatchObject({ label: '研究项目 / 文献综述', pdfState: 'failed', pdf: null });
    expect(papers.read({ taskId, paperId: 'arxiv:2401.10001v1' }).source).toBe('metadata');
    expect((await service.save(select)).pdfState).toBe('failed');
    const [one, two] = await Promise.all([service.save(select), service.save(select)]);
    expect(one).toEqual(two);
    expect(one.pdfState).toBe('saved');
    expect(pdfRequests).toBe(3);
    expect(notifications).toBeGreaterThan(1);
    const fresh = new PaperLibrary(e.store, e.artifacts, e.owner);
    const card = fresh.cards({ taskId, searchId })[0]!;
    expect(card.review?.assessments[0]).toMatchObject({ ordinal: 2, score: 92 });
    expect(card.checks?.[2]?.sources[1]?.status).toBe('same');
    expect(card.checks?.[1]).toBeUndefined();
    expect(Object.keys(card.receipts)).toEqual(['arxiv:2401.10001v1']);
    expect(fresh.recent({ taskId, query: 'Second study' }).searches[0]).toMatchObject({
      searchId,
      count: 2,
    });
    expect(fresh.headers({ taskId, turnIds: [scope.turnId] })).toEqual([
      {
        id: searchId,
        taskId,
        turnId: scope.turnId,
        source: 'arXiv',
        query: 'machine learning',
        collections: [['研究项目 / 文献综述', 1]],
      },
    ]);
    const next = randomUUID();
    e.engine.userCreate(next, e.input);
    e.store.putRecord('navigation-conversation', next, { projectId, title: '写作' });
    expect(fresh.saved({ taskId: next, query: 'SECOND findings' })).toMatchObject([
      { id: 'arxiv:2401.10001v1', pdf: true },
    ]);
    expect(JSON.stringify(fresh.read({ taskId: next, paperId: 'arxiv:2401.10001v1' }))).toContain(
      'Recovered source evidence',
    );
    const other = randomUUID();
    e.engine.userCreate(other, e.input);
    expect(fresh.saved({ taskId: other, query: '' })).toHaveLength(0);
    expect(() => fresh.cards({ taskId: other, searchId })).toThrow();
    const library = new KnowledgeAuthority(e.store, e.artifacts);
    const folder = paperFolderId(one.metadata.collectionId)!;
    const entries = library.library({ folder }).items;
    expect(entries.map((d) => d.path).sort()).toEqual(
      expect.arrayContaining([expect.stringMatching(/\.md$/), expect.stringMatching(/\.pdf$/)]),
    );
    expect(entries).toHaveLength(2);
    const disk = openStore(e.directory);
    try {
      const recovered = new PaperLibrary(disk, new ArtifactStore(e.directory), e.owner);
      expect(recovered.cards({ taskId, searchId })[0]!.receipts['arxiv:2401.10001v1']).toEqual(one);
      for (const event of disk.events(taskId).filter((row) => row.type.startsWith('Paper')))
        expect(eventRetentionPolicy(event.type, event.payload).blockers).toEqual([]);
      const row = disk.db
        .prepare<[], { id: string; json: string }>(
          "SELECT id,json FROM records WHERE kind='paper-library-entry'",
        )
        .get()!;
      expect(
        recordRetentionPolicy('paper-library-entry', row.id, JSON.parse(row.json)).blockers,
      ).toEqual([]);
    } finally {
      disk.close();
    }
    service.stop();
    await service.drain();
  } finally {
    e.close();
  }
}, 45000);

test('reads every bundled IEEE skill and its routed resources without an external install', () => {
  const sources = ieeeSkillSources();
  expect(sources).toHaveLength(10);
  for (const item of sources) {
    const name = item.path.split('/')[0]!;
    const files = readIeeeResources(name, ['SKILL.md', 'manifest.yaml']);
    expect(files[0]!.content).toBe(item.content);
    expect(files[1]!.content.length).toBeGreaterThan(50);
  }
  expect(() => readIeeeResources('ieee-writing', ['../ieee-latex/SKILL.md'])).toThrow();
  expect(
    readIeeeResources('ieee-writing', ['../_shared/references/ieee-engineering-logic.md'])[0]!
      .content.length,
  ).toBeGreaterThan(100);
});

test('reads OpenAlex MCP pagination and author fields, leaves unavailable PDF metrics empty', () => {
  const result = openAlexPapers({
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          total_results: 210,
          results: [
            {
              id: 'W12345',
              title: 'Evidence',
              year: 2020,
              authors: [{ name: 'First Author' }],
              cited_by_count: 0,
              oa_url: 'https://example.org/article',
            },
          ],
        }),
      },
    ],
  });
  expect(result).toMatchObject({
    total: 210,
    papers: [{ title: 'Evidence', authors: ['First Author'], citations: 0, pdf: null }],
  });
  expect(() => parseArxiv('<html></html>')).toThrow();
});
