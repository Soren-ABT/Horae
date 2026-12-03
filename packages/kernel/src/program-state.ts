import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  canonicalJson,
  HoraeError,
  JsonValueSchema,
  type Task,
} from '../../contracts/src/index.js';
import {
  ProgramStateGetSchema,
  ProgramStatePutSchema,
} from '../../contracts/src/program-broker.js';
import type { Store } from '../../storage/src/index.js';

const entrySchema = z.strictObject({
  key: z.string(),
  revision: z.number().int().positive(),
  value: JsonValueSchema,
});
export const ProgramStateRecordSchema = z.strictObject({
  taskId: z.string(),
  owner: z.string(),
  namespace: z.string(),
  entries: z.array(entrySchema).max(32),
});
type ProgramStateRecord = z.infer<typeof ProgramStateRecordSchema>;
export function runProgramState(
  store: Pick<Store, 'getRecord' | 'putRecord' | 'listRecords'>,
  task: Task,
  scope: { scopeId: string; planId: string } | null,
  namespace: string,
  tool: 'program.state.get' | 'program.state.put',
  raw: unknown,
): unknown {
  const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
  const owner = hash({ taskId: task.id, authorizationVersion: task.authorizationVersion, scope });
  const id = hash({ owner, namespace });
  const prior = store.getRecord<ProgramStateRecord>('program-owner-state', id);
  const record = prior ?? { taskId: task.id, owner, namespace, entries: [] };
  if (tool === 'program.state.get') {
    const { key } = ProgramStateGetSchema.parse(raw);
    return { key, entry: record.entries.find((entry) => entry.key === key) ?? null };
  }
  const input = ProgramStatePutSchema.parse(raw);
  const current = record.entries.find(({ key }) => key === input.key);
  if ((current?.revision ?? null) !== input.expectedRevision)
    throw new HoraeError(
      'BROKER_STATE_CONFLICT',
      'Read the latest owner state before replacing it',
    );
  if (
    !prior &&
    store
      .listRecords<ProgramStateRecord>('program-owner-state')
      .filter((state) => state.owner === owner).length >= 16
  )
    throw new HoraeError('BROKER_STATE_LIMIT', 'Owner namespace limit reached');
  const entry = entrySchema.parse({
    key: input.key,
    revision: (current?.revision ?? 0) + 1,
    value: input.value,
  });
  if (Buffer.byteLength(canonicalJson(entry.value)) > 4096)
    throw new HoraeError('BROKER_STATE_LIMIT', 'State value exceeds 4 KiB');
  const entries = [...record.entries.filter(({ key }) => key !== input.key), entry];
  if (entries.length > 32 || Buffer.byteLength(canonicalJson(entries)) > 65_536)
    throw new HoraeError('BROKER_STATE_LIMIT', 'Owner namespace allowance exceeded');
  store.putRecord('program-owner-state', id, { ...record, entries });
  return { key: input.key, entry };
}
