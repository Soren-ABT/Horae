import type { KernelClient } from './index.js';

const leases = new WeakMap<KernelClient, Set<string>>();
export const scopeExecutionKey = (taskId: string, planId: string, scopeId: string, epoch: number) =>
  JSON.stringify([taskId, planId, scopeId, epoch]);
export function claimLocalExecution(client: KernelClient, key: string): () => void {
  let entries = leases.get(client);
  if (!entries) {
    entries = new Set();
    leases.set(client, entries);
  }
  entries.add(key);
  return () => entries!.delete(key);
}
/** Host liveness only. Persisted ownership and release authorization stay in the actor. */
export function isLocalExecutionRunning(client: KernelClient, key: string): boolean {
  return leases.get(client)?.has(key) ?? false;
}
