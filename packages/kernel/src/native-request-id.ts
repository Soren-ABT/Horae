import { createHash } from 'node:crypto';
import { canonicalJson } from '../../contracts/src/index.js';

// Receipt lookup must not initialize the native tool planner. The planner
// loads the context schemas, which themselves depend on file checkpoints.
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export const rootRequestId = (operationId: string, index: number) =>
  'tool-' + hash(operationId + ':' + index);
export const scopedRequestId = (turnId: string, callIndex: number) =>
  'cluster-tool-' + hash(canonicalJson(callIndex === 0 ? { turnId } : { turnId, callIndex }));
