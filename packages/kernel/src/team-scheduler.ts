import type { ClusterScope } from '../../contracts/src/cluster.js';
export interface WorkPriority {
  scopeId: string;
  criticalPath: number;
  unblocks: number;
  readySequence: number;
}
/** Deterministic ordering from the persisted graph. Model importance scores are not authority. */
export function orderReadyWork(
  scopes: ClusterScope[],
  eligible: (scope: ClusterScope) => boolean,
  policy: { mode: 'CRITICAL_PATH' | 'FIFO' | 'CONDITIONAL'; availableTurns: number } = {
    mode: 'CRITICAL_PATH',
    availableTurns: Infinity,
  },
): WorkPriority[] {
  const downstream = (id: string) =>
    scopes.filter(
      (s) =>
        s.dependencies.includes(id) &&
        !['CANCELLED', 'CLOSED', 'CANDIDATE', 'FAILED'].includes(s.state),
    );
  const path = (id: string, seen = new Set<string>()): number => {
    if (seen.has(id)) throw new Error('CLUSTER_CYCLE');
    const next = new Set(seen).add(id),
      scope = scopes.find((s) => s.id === id)!;
    return (
      (scope.estimatedRemainingTurns ?? 1) +
      Math.max(0, ...downstream(id).map((s) => path(s.id, next)))
    );
  };
  return scopes
    .filter(eligible)
    .map((s) => ({
      scopeId: s.id,
      criticalPath: path(s.id),
      unblocks: downstream(s.id).length,
      readySequence: s.readySequence ?? 0,
    }))
    .sort((a, b) => {
      if (policy.mode === 'FIFO')
        return a.readySequence - b.readySequence || a.scopeId.localeCompare(b.scopeId);
      // At a short budget tail, prefer paths that can finish within the estimate.
      // This affects order only; the normal ledger and scope admission still decide issuance.
      if (policy.mode === 'CONDITIONAL') {
        const fit =
          Number(b.criticalPath <= policy.availableTurns) -
          Number(a.criticalPath <= policy.availableTurns);
        if (fit) return fit;
      }
      return (
        b.criticalPath - a.criticalPath ||
        b.unblocks - a.unblocks ||
        a.readySequence - b.readySequence ||
        a.scopeId.localeCompare(b.scopeId)
      );
    });
}
