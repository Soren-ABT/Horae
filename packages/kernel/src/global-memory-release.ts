import { canonicalJson, type Task } from '../../contracts/src/index.js';
import { GLOBAL_MEMORY_USAGE } from '../../contracts/src/global-memory.js';
import type { Store } from '../../storage/src/index.js';
import { contextParts } from './context-candidates.js';
import { selectGlobalMemory } from './global-memory.js';

// Both native and text executions retain the canonical task packet in request.prompt.
// A quoted key in user prose is escaped by canonicalJson.
const field = '"personalMemory":';

export function mayCarryGlobalMemory(prompt: string) {
  return prompt.includes(field) && prompt.includes('BEGIN_TASK_PACKET\n');
}

/** Recheck inside the release transaction, after any wait for account capacity. */
export function globalMemoryCurrent(store: Store, task: Task, prompt: string) {
  const current = selectGlobalMemory(store, task.id, task.mode);
  const expected = current && canonicalJson({ ...current, usage: GLOBAL_MEMORY_USAGE });
  // Usually the same small projection is still authorized. Only mismatches or
  // ambiguous keys in embedded tool data require parsing the whole context.
  const offset = prompt.indexOf(field);
  if (
    expected &&
    prompt.startsWith(expected, offset + field.length) &&
    !prompt.includes(field, offset + field.length)
  )
    return true;
  const issued = contextParts({ prompt }).packet.personalMemory;
  return issued === undefined || (expected !== undefined && canonicalJson(issued) === expected);
}
