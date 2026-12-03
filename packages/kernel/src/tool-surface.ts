import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import { toolSurfacePolicy } from '../../contracts/src/runtime-learning.js';
import type { ToolSurface } from '../../contracts/src/tool-surface.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { HarnessPolicyAuthority } from './harness-policy.js';
import { RuntimeAuthority } from './runtime-state.js';
import { userToolContextSchema } from './user-context.js';
import { toolSchemaHash, toolSurfaceDigest } from './tool-registry.js';
import { contextParts } from './context-candidates.js';

const digest = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
/** Presentation is derived from grants. Expansion only affects future issued requests. */
export class ToolSurfaceAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  private key(task: Task, scopeId: string | null, granted: readonly string[]) {
    const runtime = new RuntimeAuthority(this.store, this.artifacts).binding(task.id);
    return digest([
      task.id,
      scopeId,
      this.store.getRecord<{ runId: string }>('user-state', task.id)?.runId ?? null,
      task.authorizationVersion,
      runtime?.generation ?? 0,
      scopeId
        ? (this.store.getRecord<{ epoch: number }>('cluster-scope', scopeId)?.epoch ?? 0)
        : task.ownerEpoch,
      new HarnessPolicyAuthority(this.store, this.artifacts).current(task.id).hash,
      // An expansion was granted against one schema; editing that schema must
      // require a fresh discover instead of silently reusing the old decision.
      toolSchemaHash(granted),
    ]);
  }
  prepare(task: Task, scopeId: string | null, granted: readonly string[]): ToolSurface | undefined {
    const policy = toolSurfacePolicy(
      new HarnessPolicyAuthority(this.store, this.artifacts).current(task.id).manifest,
    );
    if (!policy) return undefined;
    const grantedTools = [...new Set(granted)].sort();
    const expanded =
      this.store.getRecord<{ names: string[] }>(
        'tool-surface-expansion',
        this.key(task, scopeId, grantedTools),
      )?.names ?? [];
    const advertisedTools = grantedTools.filter((name) => {
      if (policy.toolSurface.mode === 'DIRECT') return true;
      if (policy.toolSurface.mode === 'PROGRAM')
        return !['objects.list', 'objects.read', 'objects.assess'].includes(name);
      return (
        ['tools.discover', 'context.inspect'].includes(name) ||
        policy.toolSurface.coreTools.includes(name) ||
        expanded.includes(name)
      );
    });
    return {
      version: 1,
      mode: policy.toolSurface.mode,
      grantedTools,
      advertisedTools,
      capabilityHash: toolSchemaHash(grantedTools),
      surfaceHash: toolSurfaceDigest(
        policy.toolSurface.mode,
        userToolContextSchema(advertisedTools),
        advertisedTools,
      ),
    };
  }
  expand(task: Task, scopeId: string | null, granted: readonly string[], names: readonly string[]) {
    const selected = [...new Set(names)].filter((n) => granted.includes(n)).sort();
    if (
      !toolSurfacePolicy(
        new HarnessPolicyAuthority(this.store, this.artifacts).current(task.id).manifest,
      )
    )
      return selected;
    const key = this.key(task, scopeId, granted);
    const old =
      this.store.getRecord<{ names: string[] }>('tool-surface-expansion', key)?.names ?? [];
    this.store.putRecord('tool-surface-expansion', key, {
      names: [...new Set([...old, ...selected])].sort(),
    });
    return selected;
  }
  assertIssued(operationId: string, name: string) {
    const execution = this.store.getRecord<{ contextArtifactHash?: string }>(
      'model-execution',
      operationId,
    );
    if (!execution?.contextArtifactHash) return;
    const { packet } = contextParts(
      JSON.parse(this.artifacts.read(execution.contextArtifactHash).toString('utf8')),
    );
    if (packet.toolSurface && !packet.toolSurface.advertisedTools.includes(name))
      throw new HoraeError('TOOL_SURFACE_NOT_EXPANDED', 'Discover this tool before proposing it');
  }
}
