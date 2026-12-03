import { z } from 'zod';

const Counter = z.number().int().nonnegative();
/** Exact task-commit envelope; direct authority events have their own payload schemas. */
export function retainedCommitDetail<T extends z.ZodType>(raw: unknown, detail: T): z.output<T> {
  const value = z
    .strictObject({
      revision: Counter,
      contractVersion: Counter,
      inputVersion: Counter,
      ownerEpoch: Counter,
      authorizationVersion: Counter,
      detail,
    })
    .parse(raw) as { detail: z.output<T> };
  return value.detail;
}
