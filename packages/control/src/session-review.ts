import { ReviewCommandSchema, type ReviewReply } from '../../contracts/src/reviews.js';
import type { RuntimeLearningView } from '../../contracts/src/runtime-learning.js';
import type { SessionControl } from './session-commands.js';

export async function sessionReview(control: SessionControl, raw: unknown): Promise<ReviewReply> {
  const input = ReviewCommandSchema.parse(raw);
  if (input.action === 'list') {
    const [skills, experience] = await Promise.all([
      control.request<Extract<ReviewReply, { skills: unknown }>['skills']>('desktop.manageSkills', {
        action: 'candidates',
        includeReviewed: input.includeReviewed,
      }),
      input.taskId
        ? control.request<Extract<ReviewReply, { experience: unknown }>['experience']>(
            'desktop.readExperienceReview',
            input,
          )
        : [],
    ]);
    return { skills, experience };
  }
  if (input.action === 'source') return control.request('desktop.readExperienceReview', input);
  if (input.action === 'inspect')
    return input.ref.kind === 'skill'
      ? control.request('desktop.manageSkills', {
          action: 'candidate',
          candidateId: input.ref.candidateId,
        })
      : control.request('desktop.readExperienceReview', input);
  const { ref, decision } = input;
  if (ref.kind === 'skill')
    return control.request('desktop.manageSkills', {
      action: 'decide',
      decision,
      candidateId: ref.candidateId,
      artifactHash: ref.artifactHash,
    });
  const reviewed = await control.request<RuntimeLearningView>('desktop.reviewExperience', {
    taskId: ref.taskId,
    expectedRevision: ref.expectedRevision,
    action: {
      action: decision === 'approve' ? 'ACCEPT' : 'REJECT',
      target: ref.target,
      proposalId: ref.candidateId,
      proposalHash: ref.proposalHash,
      ...(decision === 'reject' ? { reason: ref.reason ?? 'Rejected by user' } : {}),
    },
  });
  return { revision: reviewed.revision };
}
