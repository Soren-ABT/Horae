import { z } from 'zod';
import type { RetentionPolicyResult } from './artifact-retention-policy.js';

/** The outer checkpoint is owned by evaluation; these are its immutable embedded records. */
export function checkpointArtifactRetentionPolicy(
  format: string,
  raw: unknown,
): RetentionPolicyResult | undefined {
  if (format === 'checkpoint-material') {
    const values = z
      .array(
        z.strictObject({
          kind: z.string().min(1),
          id: z.string().min(1),
          value: z.unknown(),
        }),
      )
      .parse(raw);
    return { edges: [], blockers: [], snapshots: values };
  }
  if (format !== 'checkpoint-state') return undefined;
  const value = z
    .strictObject({
      task: z.unknown(),
      state: z.unknown(),
      run: z.unknown(),
      workspace: z.unknown(),
      resources: z.unknown(),
      runtime: z.unknown(),
      scopes: z.array(z.unknown()),
    })
    .parse(raw);
  const values: Array<[string, unknown]> = [
    ['task', value.task],
    ['user-state', value.state],
    ['user-run', value.run],
    ['user-workspace', value.workspace],
    ['task-resources', value.resources],
    ['task-runtime', value.runtime],
    ...value.scopes.map((scope): [string, unknown] => ['cluster-scope', scope]),
  ];
  return {
    edges: [],
    blockers: [],
    snapshots: values
      .filter(([, child]) => child != null)
      .map(([kind, child], index) => {
        const row = child as Record<string, unknown>;
        const id =
          typeof row.id === 'string'
            ? row.id
            : typeof row.taskId === 'string'
              ? row.taskId
              : 'checkpoint';
        return { kind, id, value: child, path: `${kind}[${index}]` };
      }),
  };
}
