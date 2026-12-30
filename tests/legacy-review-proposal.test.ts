import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readProposal } from '../apps/desktop/src/renderer/collaboration-history-proposal.js';
import type { CollaborationStage } from '../packages/contracts/src/collaboration.js';
import { legacyReviewDirectory } from './fixtures/legacy-review-history.js';
import { ArtifactStore, openStore } from '../packages/storage/src/index.js';

function artifact(content: string) {
  return {
    content,
    size: Buffer.byteLength(content),
    hash: createHash('sha256').update(content).digest('hex'),
  };
}

describe('public projection of retired review stages', () => {
  it.each([
    ['single', 1],
    ['paired', 3],
    ['seventeen', 17],
    ['generations', 4],
    ['unicode', 1],
    ['sequential', 0],
  ] as const)(
    'only requests the public proposal for each historical %s stage',
    async (sample, count) => {
      const history = legacyReviewDirectory(sample);
      try {
        const store = openStore(history.directory);
        const artifacts = new ArtifactStore(history.directory);
        try {
          const stages = store.recordsForTask<CollaborationStage>(
            'user-collaboration-stage',
            history.taskId,
          );
          expect(stages).toHaveLength(count);
          for (const stage of stages) {
            const calls: string[] = [];
            const publicData = await readProposal(
              { phase: stage.phase, artifactHash: stage.artifactHash },
              async (hash) => {
                if (hash !== stage.artifactHash || hash === stage.stageArtifactHash)
                  throw Error('NON_PUBLIC_ARTIFACT');
                calls.push(hash);
                const bytes = artifacts.read(hash);
                return { hash, content: bytes.toString('utf8'), size: bytes.length };
              },
            );
            expect(calls).toEqual([stage.artifactHash]);
            expect(Object.keys(publicData).sort()).toEqual(['comments', 'message']);
            expect(publicData.message.length).toBeGreaterThan(0);
            if (sample === 'unicode')
              expect(Buffer.byteLength(publicData.message)).toBeGreaterThan(
                publicData.message.length,
              );
            if (stage.phase === 'SOLVE') expect(publicData.comments).toEqual([]);
            else expect(publicData.comments.length).toBeGreaterThan(0);
            for (const item of publicData.comments)
              expect(Object.keys(item).sort()).toEqual(['id', 'label', 'text']);
          }
        } finally {
          artifacts.close();
          store.close();
        }
      } finally {
        history.close();
      }
    },
  );

  it('checks UTF-8 size, returned identity and actual content bytes independently', async () => {
    const valid = artifact(
      JSON.stringify({
        version: 1,
        kind: 'candidate',
        message: '公开提案',
        frontier: { summary: '合成样本', nextSteps: [], unresolved: [] },
      }),
    );
    const stage = { phase: 'SOLVE' as const, artifactHash: valid.hash };
    await expect(readProposal(stage, async () => valid)).resolves.toEqual({
      message: '公开提案',
      comments: [],
    });
    for (const altered of [
      { ...valid, size: valid.content.length },
      { ...valid, hash: '0'.repeat(64) },
      { ...valid, content: valid.content.replace('公开提案', '改动提案') },
    ])
      await expect(readProposal(stage, async () => altered)).rejects.toThrow(
        'HISTORY_ARTIFACT_MISMATCH',
      );
    for (const phase of ['REVISE', 'REVIEW'] as const)
      await expect(readProposal({ ...stage, phase }, async () => valid)).rejects.toThrow(
        'HISTORY_PHASE_MISMATCH',
      );
  });

  it('rejects an unreadable or unrelated artifact without forwarding raw parse errors', async () => {
    for (const content of [
      '{bad content',
      JSON.stringify({ modelBinding: { endpoint: 'sensitive-placeholder' } }),
    ]) {
      const invalid = artifact(content);
      await expect(
        readProposal({ phase: 'SOLVE', artifactHash: invalid.hash }, async () => invalid),
      ).rejects.toThrow(/^HISTORY_PROPOSAL_INVALID$/);
    }
  });
});
