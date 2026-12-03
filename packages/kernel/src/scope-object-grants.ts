import { z } from 'zod';
import type { Task } from '../../contracts/src/index.js';
import type { ClusterScope } from '../../contracts/src/cluster.js';
import { ObjectRefSchema, type ObjectRef } from '../../contracts/src/objects.js';
import { Sha256HexSchema, WireIdentifierSchema } from '../../contracts/src/protocol-primitives.js';
import type { Store } from '../../storage/src/index.js';

const grant = z.strictObject({
  taskId: WireIdentifierSchema,
  producerScopeId: WireIdentifierSchema,
  consumerScopeId: WireIdentifierSchema,
  authorizationVersion: z.number().int().nonnegative(),
  object: ObjectRefSchema,
});
const current = grant.extend({
  scopeEpoch: z.number().int().nonnegative(),
  planId: WireIdentifierSchema,
  candidateHash: Sha256HexSchema.optional(),
});
// Original dependency receipts carried the candidate identity before epoch and plan were recorded.
export const ScopeObjectGrantSchema = z.union([
  current,
  grant.extend({ candidateHash: Sha256HexSchema }),
]);

export function putScopeObjectGrant(store: Store, value: z.infer<typeof current>): void {
  store.putRecord('scope-object-grant', value.consumerScopeId + ':' + value.object.id, value);
}

export function hasScopeObjectGrant(
  store: Store,
  task: Task,
  scopeId: string,
  object: ObjectRef,
): boolean {
  const receipt = store.getRecord<z.infer<typeof ScopeObjectGrantSchema>>(
    'scope-object-grant',
    scopeId + ':' + object.id,
  );
  if (
    !receipt ||
    receipt.taskId !== task.id ||
    receipt.consumerScopeId !== scopeId ||
    receipt.authorizationVersion !== task.authorizationVersion ||
    receipt.object?.id !== object.id ||
    receipt.object.version !== object.version
  )
    return false;
  const scope = store.getRecord<ClusterScope>('cluster-scope', scopeId);
  if (!scope || scope.taskId !== task.id) return false;
  if (
    'scopeEpoch' in receipt &&
    (receipt.scopeEpoch !== scope.epoch || receipt.planId !== scope.planId)
  )
    return false;
  if (!receipt.candidateHash) return 'scopeEpoch' in receipt;
  if (!scope.dependencies.includes(receipt.producerScopeId)) return false;
  const selected = scope.dependencyEdges?.find(
    (edge) => edge.producerScopeId === receipt.producerScopeId,
  )?.selectedObject;
  if (selected) return selected.artifactHash === receipt.candidateHash;
  const producer = store.getRecord<ClusterScope>('cluster-scope', receipt.producerScopeId);
  return (
    producer?.taskId === task.id &&
    producer.planId === scope.planId &&
    producer.candidate?.artifactHash === receipt.candidateHash
  );
}
