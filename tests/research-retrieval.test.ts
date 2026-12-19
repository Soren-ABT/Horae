import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { PaperLibrary } from '../packages/kernel/src/paper-library.js';
import { knowledgeRanking } from '../packages/kernel/src/knowledge-state.js';
import { paperMetadata } from '../packages/knowledge/src/paper-document.js';
import {
  BLOCK_INDEX_VERSION,
  rankTextBlocks,
  splitTextBlocks,
} from '../packages/knowledge/src/text-blocks.js';
import { branchFixture } from './helpers/backend-branches.js';

it('preserves exact term boundaries, Unicode and large counts when warming research blocks', () => {
  const rows = [
    'prefix_alpha αβ 小模型 𝟚 🚀',
    'prefix_alpha alpha 模型 αβ 𝟚',
    'x '.repeat(2010),
  ].map((text, index) => {
    const path = 'note-' + index;
    return { ...splitTextBlocks(text, path)[0]!, text, path, title: path, documentId: path };
  });
  for (const query of ['alpha', 'prefix_alpha', 'αβ', '模型', '𝟚', 'x', 'alpha 模型']) {
    const fresh = rankTextBlocks(rows, query, BLOCK_INDEX_VERSION);
    for (const natural of [false, true])
      expect(
        rankTextBlocks(rows, query, BLOCK_INDEX_VERSION, false, {
          retainResearchTerms: true,
          naturalQueries: natural,
        }),
      ).toEqual(
        natural
          ? rankTextBlocks(rows, query, BLOCK_INDEX_VERSION, false, { naturalQueries: true })
          : fresh,
      );
  }
});

it('reserves research ranking for Metis even for internal task modes', () => {
  for (const mode of ['general', 'coding', 'reasoning'] as const)
    expect(knowledgeRanking(mode)).toBe('standard-v1');
  expect(knowledgeRanking('research')).toBe('research-v2');
});

it('uses the requesting mode for a shared paper library, including matches past the row cap', () => {
  const e = branchFixture();
  try {
    const papers = new PaperLibrary(e.store, e.artifacts, e.owner);
    const projectId = randomUUID();
    const research = randomUUID();
    e.engine.userCreate(research, { ...e.input, mode: 'research' });
    e.store.putRecord('navigation-project', projectId, { id: projectId, name: '实验' });
    for (const taskId of [research, e.taskId])
      e.store.putRecord('navigation-conversation', taskId, { projectId });
    const paper = {
      id: 'arxiv:2401.10001v1',
      title: 'Residual update',
      abstract: 'Background. '.repeat(32) + 'Residual update with LoopTransformer信号分类.',
      doi: '10.1234/abc',
      authors: ['A'],
      year: 2025,
      venue: 'arXiv',
      url: 'https://arxiv.org/abs/2401.10001v1',
      pdf: null,
      citations: null,
    };
    const { summary, documentId } = paperMetadata(
      e.artifacts,
      { id: randomUUID(), label: '实验' },
      paper,
    );
    const saved = {
      taskId: 'project-' + projectId,
      receipt: {
        label: '实验',
        metadata: { collectionId: summary.id, generationHash: summary.generationHash, documentId },
      },
      paper,
    };
    for (let i = 0; i < 12; i++)
      e.store.putRecord('paper-library-entry', 'decoy-' + i, {
        ...saved,
        paper: { ...paper, id: 'decoy-' + i, doi: null, title: 'An unrelated study' },
      });
    e.store.putRecord('paper-library-entry', 'target', saved);
    const query = 'residual update';
    const regular = papers.saved({ taskId: e.taskId, query });
    expect(regular).toHaveLength(12);
    expect(regular.map((p) => p.id)).not.toContain(paper.id);
    expect(regular[0]?.abstract).not.toContain(paper.title);
    const hits = papers.saved({ taskId: research, query });
    expect(hits[0]?.id).toBe(paper.id);
    expect(hits[0]?.abstract).toContain(paper.title);
    for (const link of ['https://doi.org/10.1234/ABC', 'https://arxiv.org/pdf/2401.10001v1.pdf']) {
      expect(papers.saved({ taskId: research, query: link })[0]?.id).toBe(paper.id);
      expect(papers.saved({ taskId: e.taskId, query: link })).toEqual([]);
    }
    const passage = { paperId: paper.id, query: 'LoopTransformer' };
    for (const taskId of [research, e.taskId, research])
      expect(papers.read({ taskId, ...passage }).payload).toMatchObject({
        totalMatches: taskId === research ? 1 : 0,
      });
  } finally {
    e.close();
  }
});
