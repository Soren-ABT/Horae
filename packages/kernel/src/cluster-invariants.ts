import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import { type ClusterScope } from '../../contracts/src/cluster.js';

export const digest = (value: unknown) =>
  createHash('sha256').update(canonicalJson(value)).digest('hex');
export function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}
export const terminal = (scope: ClusterScope) =>
  ['CANDIDATE', 'FAILED', 'CANCELLED', 'CLOSED'].includes(scope.state);
