import { z } from 'zod';
import {
  referencedArtifacts,
  retentionResult,
  type UserRetentionResult,
} from './retention-user-common.js';

const Hash = z.string().regex(/^[a-f0-9]{64}$/),
  Id = z.string().min(1);
const TaskReceipt = z.strictObject({
  key: Id,
  status: z.enum([
    'CONFLICT',
    'SOURCE_NOT_LOADED',
    'SOURCE_UNAVAILABLE',
    'PROCEDURE_REFERENCE_DENIED',
    'RETRIEVAL_UPDATED',
    'COMMITTED',
  ]),
  currentVersion: Hash.nullable(),
});
const ProcedureReceipt = z.strictObject({
  version: Hash,
  codeHash: Hash,
  state: z.enum(['CANDIDATE', 'PUBLISHED']),
});
const ExperienceReceipt = z.union([
  z.strictObject({ status: z.literal('PROPOSED'), proposalId: Id, proposalHash: Hash }),
  z.strictObject({
    status: z.enum(['ACTIVE', 'RETIRED', 'PROPOSED', 'REJECTED', 'CONFLICTED']),
    entryId: Id,
    version: Hash,
  }),
  z.strictObject({
    status: z.enum(['ACTIVE', 'RETIRED', 'PROPOSED', 'REJECTED', 'CONFLICTED']),
    version: Hash,
  }),
  z.strictObject({ status: z.literal('CONFLICTED'), currentVersion: Hash.nullable() }),
  z.strictObject({ status: z.literal('REJECTED'), proposalId: Id }),
  z.strictObject({ status: z.literal('REJECTED'), reason: z.string() }),
]);

/** Exact receipt arrays emitted by the three publication authorities. Digests are never inferred. */
export function userMemoryReceiptRetention(
  raw: unknown,
  family: 'task' | 'procedure' | 'experience',
): UserRetentionResult {
  if (family === 'task') {
    const values = z.array(TaskReceipt).parse(raw);
    return retentionResult(
      referencedArtifacts({ values }, [['values.*.currentVersion', 'task-memory-version']]),
    );
  }
  if (family === 'procedure') {
    const values = z.array(ProcedureReceipt).parse(raw);
    return retentionResult(
      referencedArtifacts({ values }, [
        ['values.*.version', 'procedure-definition'],
        ['values.*.codeHash', 'opaque'],
      ]),
    );
  }
  const values = z.array(ExperienceReceipt).parse(raw);
  return retentionResult(
    referencedArtifacts({ values }, [
      ['values.*.proposalHash', 'experience-memory'],
      ['values.*.version', 'experience-memory'],
      ['values.*.currentVersion', 'experience-memory'],
    ]),
  );
}
