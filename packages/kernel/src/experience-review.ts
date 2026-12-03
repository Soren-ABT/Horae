import { HoraeError, type Task } from '../../contracts/src/index.js';
import {
  ExperienceReviewQuerySchema,
  type ExperienceReviewSource,
} from '../../contracts/src/reviews.js';
import type { ProjectExperience } from '../../contracts/src/runtime-learning.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { ProjectMemoryAuthority } from './project-memory.js';
import { reviewDiff } from './review-diff.js';

export class ExperienceReview {
  constructor(
    private readonly store: Store,
    private readonly artifacts: ArtifactStore,
    private readonly task: (id: string) => Task,
  ) {}

  read(raw: unknown) {
    const input = ExperienceReviewQuerySchema.parse(raw);
    const task = this.task(input.action === 'list' ? input.taskId : input.ref.taskId);
    const authority = new ProjectMemoryAuthority(this.store, this.artifacts);
    if (input.action === 'list') return authority.reviewCandidates(task, input.includeReviewed);
    const { target, candidateId } = input.ref;
    const match = authority
      .reviewCandidates(task, true)
      .find((entry) => entry.target === target && entry.candidate.proposalId === candidateId);
    if (!match)
      throw new HoraeError(
        'EXPERIENCE_PROPOSAL_NOT_FOUND',
        'The proposal is unavailable for this session',
      );
    const { candidate } = match;
    if (input.action === 'source') {
      const ref = candidate.sourceRefs[input.ref.sourceIndex];
      if (!ref || task.authorizationVersion !== candidate.sourceAuthorizationVersion)
        throw new HoraeError('EXPERIENCE_SOURCE_NOT_FOUND', 'The proposal source is unavailable');
      return this.source(ref, input.ref.offset);
    }
    const namespace = target === 'PROJECT' ? 'project-memory-version' : 'personal-memory-version';
    const base = candidate.expectedVersion
      ? this.store.getRecord<ProjectExperience>(namespace, candidate.expectedVersion)
      : null;
    if (
      candidate.expectedVersion &&
      (!base || base.id !== candidate.id || base.projectId !== candidate.projectId)
    )
      throw new HoraeError(
        'EXPERIENCE_BASE_NOT_FOUND',
        'The previous experience version is unavailable',
      );
    const previous = base?.content ?? '';
    return {
      target,
      candidate,
      previous,
      proposed: candidate.content,
      diff: reviewDiff(previous, candidate.content, 'experience.md'),
      taskRevision: task.revision,
    };
  }

  private source(
    ref: { id: string; artifactHash: string },
    offset: number,
  ): ExperienceReviewSource {
    const bytes = this.artifacts.read(ref.artifactHash);
    if (offset > bytes.length)
      throw new HoraeError('EXPERIENCE_SOURCE_OFFSET', 'The source offset exceeds the original');
    const limit = Math.min(bytes.length, offset + 8192);
    let end = limit;
    while (end > offset && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    if (end === offset) end = limit;
    const page = bytes.subarray(offset, end);
    const identity = { ...ref, offset, nextOffset: end < bytes.length ? end : null };
    try {
      return {
        ...identity,
        content: new TextDecoder('utf8', { fatal: true }).decode(page),
        encoding: 'utf8',
      };
    } catch {
      return { ...identity, content: page.toString('base64'), encoding: 'base64' };
    }
  }
}
