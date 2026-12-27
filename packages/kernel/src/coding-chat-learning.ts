import { z } from 'zod';
import { canonicalJson } from '../../contracts/src/index.js';
import type { RuntimeContextView } from '../../contracts/src/context-runtime.js';
import {
  MemoryApplicationInputSchema,
  MemoryFeedbackInputSchema,
} from '../../contracts/src/memory-learning.js';
import { memoryIdentity } from './memory-lineage.js';
import { memoryPolicy, memoryPolicyWithoutApplications } from './context-memory-policy.js';

type Row = Record<string, unknown>;
type Sources = Pick<RuntimeContextView, 'sources'>;
const record = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);

// A retained exchange may disclose a memory under a non-memory kind. Check the
// actual source bindings, including any view of an earlier issue of this operation.
export function codingSourcesWithoutMemory(exchanges: readonly Sources[], prior?: Sources) {
  const clear = (view: Sources) =>
    Array.isArray(view?.sources) &&
    view.sources.every(
      (s) =>
        s !== null &&
        typeof s === 'object' &&
        !('memoryIdentity' in s) &&
        ['message', 'tool', 'object'].includes(s.kind) &&
        typeof s.id === 'string' &&
        !s.id.startsWith('experience-proposal-') &&
        !s.id.startsWith('personal-proposal-') &&
        typeof s.artifactHash === 'string' &&
        !memoryIdentity(s.kind, s.id, s.artifactHash),
    );
  // An exchange without a bound context view can present an empty source
  // list even when the original view is missing. Keep its declarations.
  return (
    (prior === undefined || clear(prior)) &&
    exchanges.every((view) => clear(view) && view.sources.length > 0)
  );
}

function emptyLists(value: unknown, lists: string[], extra: string[] = []): value is Row {
  return (
    record(value) &&
    Object.keys(value).length === lists.length + extra.length &&
    extra.every((key) => Object.hasOwn(value, key)) &&
    lists.every((key) => Array.isArray(value[key]) && !value[key].length)
  );
}

const schema = (type: z.ZodType) => canonicalJson(JSON.parse(JSON.stringify(z.toJSONSchema(type))));
let application: string | undefined;
let feedback: string | undefined;

// Model-facing item declarations only. The frozen proposal, parser, source
// authority and settlement checks remain intact. A valid application needs a
// current exposure. Feedback can also refer to an older or same-turn application.
export function codingLearningSchemas(base: Row, memorySourcesClear?: boolean): Row {
  const t = base.taskMemory;
  const p = base.projectMemory;
  if (
    memorySourcesClear !== true ||
    base.mode !== 'coding' ||
    base.version !== 1 ||
    typeof base.memoryPolicy !== 'string' ||
    [
      'managedContext',
      'sourceRecallPages',
      'localHistory',
      'loadedSources',
      'toolResults',
      'knowledgeSources',
      'dependencies',
      'recalledStages',
      'personalMemory',
    ].some((field) => field in base) ||
    !emptyLists(
      t,
      ['entries', 'directory', 'dependencyOmissions', 'procedures', 'receipts'],
      ['authority', 'feedback'],
    ) ||
    typeof t.authority !== 'string' ||
    !emptyLists(t.feedback, [
      'applications',
      'exposures',
      'comparisons',
      'comparisonExperiences',
    ]) ||
    !emptyLists(
      p,
      ['entries', 'proposals', 'omitted', 'receipts', 'sourceOriginals'],
      ['authority', 'newObservations', 'personal', 'projectId'],
    ) ||
    typeof p.authority !== 'string' ||
    typeof p.projectId !== 'string' ||
    p.newObservations !== 0 ||
    !emptyLists(p.personal, ['entries', 'proposals'])
  )
    return base;
  application ??= schema(MemoryApplicationInputSchema);
  feedback ??= schema(MemoryFeedbackInputSchema);
  if (
    JSON.stringify(base.availableMemoryApplicationSchema) !== application ||
    JSON.stringify(base.availableMemoryFeedbackSchema) !== feedback
  )
    return base;
  return {
    ...base,
    memoryPolicy: base.memoryPolicy === memoryPolicy ? memoryPolicyWithoutApplications : base.memoryPolicy,
    availableMemoryApplicationSchema: false,
    availableMemoryFeedbackSchema: false,
  };
}
