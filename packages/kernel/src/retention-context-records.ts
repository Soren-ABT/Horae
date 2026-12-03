import {
  contextCoreRecordRetention,
  CONTEXT_CORE_RECORD_KINDS,
} from './retention-context-records-core.js';
import { contextJobRetention, contextJobEventRetention } from './retention-context-jobs.js';
import {
  contextReadingRecordRetention,
  CONTEXT_READING_RECORD_KINDS,
} from './retention-context-reading.js';
import {
  contextRetrievalRecordRetention,
  CONTEXT_RETRIEVAL_RECORD_KINDS,
} from './retention-context-retrieval.js';
import {
  compactionRecordRetention,
  compactionEventRetention,
  COMPACTION_RECORD_KINDS,
} from './retention-context-compaction.js';
export { contextReceiptValueRetentionPolicy } from './retention-context-jobs.js';

export const CONTEXT_RECORD_KINDS = Object.freeze([
  'context-job',
  ...CONTEXT_CORE_RECORD_KINDS,
  ...CONTEXT_READING_RECORD_KINDS,
  ...CONTEXT_RETRIEVAL_RECORD_KINDS,
  ...COMPACTION_RECORD_KINDS,
]);
export function contextRecordRetentionPolicy(kind: string, id: string, raw: unknown) {
  return (
    (kind === 'context-job' ? contextJobRetention(raw) : undefined) ??
    contextCoreRecordRetention(kind, id, raw) ??
    contextReadingRecordRetention(kind, id, raw) ??
    contextRetrievalRecordRetention(kind, id, raw) ??
    compactionRecordRetention(kind, id, raw)
  );
}
export function contextEventRetentionPolicy(type: string, raw: unknown) {
  return contextJobEventRetention(type, raw) ?? compactionEventRetention(type, raw);
}
