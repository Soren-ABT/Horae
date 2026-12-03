import type { Store } from '../../storage/src/index.js';
export function memoryRetrievalState(
  store: Store,
  entry: { id: string; retrievalState?: 'DEFAULT' | 'ARCHIVED' },
) {
  return (
    store.getRecord<{ state: 'DEFAULT' | 'ARCHIVED' }>('memory-retrieval-state', entry.id)?.state ??
    entry.retrievalState ??
    'DEFAULT'
  );
}
