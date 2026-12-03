import { parseArgs } from 'node:util';

export const candidateReviewOptions = {
  server: { type: 'string' },
  session: { type: 'string' },
  target: { type: 'string' },
  all: { type: 'boolean' },
  reason: { type: 'string' },
  index: { type: 'string' },
  offset: { type: 'string' },
} as const;

const gitTargetOptions = {
  base: { type: 'string' },
  commit: { type: 'string' },
  uncommitted: { type: 'boolean' },
  'request-id': { type: 'string' },
  model: { type: 'string' },
} as const;
export const gitReviewOptions = { ...gitTargetOptions, server: { type: 'string' } } as const;

const candidateActions = new Set(['list', 'show', 'source', 'approve', 'reject']);
export function isCandidateReview(args: string[]) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    strict: false,
    options: { ...candidateReviewOptions, ...gitReviewOptions },
  });
  return (
    candidateActions.has(positionals[0] ?? '') &&
    !Object.keys(gitTargetOptions).some((key) => Object.hasOwn(values, key))
  );
}
