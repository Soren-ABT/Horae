import { HoraeError } from '../../contracts/src/index.js';

/** Each dependency precedes its dependents. Shared edges are visited once. */
export function dependencyOrder<T extends { id: string; dependencies: readonly string[] }>(
  nodes: readonly T[],
): T[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  if (byId.size !== nodes.length)
    throw new HoraeError('DEPENDENCY_DUPLICATE', 'Node IDs must be unique');
  const state = new Map<string, 'visiting' | 'visited'>();
  const result: T[] = [];
  const visit = (id: string) => {
    const status = state.get(id);
    if (status === 'visited') return;
    if (status === 'visiting')
      throw new HoraeError('DEPENDENCY_CYCLE', 'Dependencies create a cycle');
    const node = byId.get(id);
    if (!node)
      throw new HoraeError('DEPENDENCY_MISSING', 'Dependency must reference an existing node');
    state.set(id, 'visiting');
    for (const dep of node.dependencies) visit(dep);
    state.set(id, 'visited');
    result.push(node);
  };
  for (const node of nodes) visit(node.id);
  return result;
}
