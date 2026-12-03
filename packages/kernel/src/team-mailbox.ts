import { z } from 'zod';
import { HoraeError, IdentifierSchema } from '../../contracts/src/index.js';
import type { ClusterMessage, ClusterPlan, ClusterScope } from '../../contracts/src/cluster.js';
import { TeamInboxInputSchema, type TeamInboxPage } from '../../contracts/src/team.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import {
  pauseForRestart,
  readOrchestrationSession,
  type OrchestrationTasks,
} from './orchestration-session.js';

export class TeamMailbox {
  constructor(
    private readonly store: Store,
    private readonly artifacts: ArtifactStore,
    private readonly write: <T>(action: () => T) => T,
    private readonly tasks: Pick<OrchestrationTasks, 'userPause'>,
  ) {}

  read(raw: unknown): TeamInboxPage {
    const input = TeamInboxInputSchema.parse(raw);
    const { taskId, planId, scopeId, direction } = input;
    const plan = this.store.getRecord<ClusterPlan>('cluster-plan', planId);
    if (plan?.taskId !== taskId)
      throw new HoraeError('CLUSTER_PLAN_NOT_FOUND', 'Team is unavailable in this session');
    if (scopeId !== 'root') {
      const scope = this.store.getRecord<ClusterScope>('cluster-scope', scopeId);
      if (scope?.planId !== planId || scope.taskId !== taskId)
        throw new HoraeError('CLUSTER_SCOPE_NOT_FOUND', 'Member is unavailable in this team');
    }
    const page = this.store
      .recordsForTask<ClusterMessage>('cluster-message', taskId)
      .filter(
        (m) =>
          m.planId === planId &&
          m.sequence > input.afterSequence &&
          ((direction !== 'outbound' && m.to === scopeId) ||
            (direction !== 'inbound' && m.from === scopeId)),
      )
      .sort((a, b) => a.sequence - b.sequence);
    let remaining = 192 * 1024;
    const messages: TeamInboxPage['messages'] = [];
    for (const entry of page.slice(0, input.limit)) {
      if (remaining < 8192) break;
      const original = this.artifacts.read(entry.artifactHash);
      const truncated = original.length > 8192;
      const message = new TextDecoder().decode(original.subarray(0, 8192), { stream: truncated });
      remaining -= Buffer.byteLength(message) + 512;
      messages.push({ ...entry, message, truncated });
    }
    return {
      planId,
      scopeId,
      messages,
      nextAfterSequence: page.length > messages.length ? messages.at(-1)!.sequence : null,
    };
  }

  track(raw: unknown): void {
    const { taskId } = z.strictObject({ taskId: IdentifierSchema }).parse(raw);
    this.write(() => this.store.putRecord('team-managed-session', taskId, { taskId }));
  }

  suspendForShutdown(): string[] {
    return this.write(() =>
      this.store.listRecords<{ taskId: string }>('team-managed-session').map(({ taskId }) => {
        const { task, run } = readOrchestrationSession(this.store, taskId);
        pauseForRestart(this.store, this.tasks, task, run, false);
        return taskId;
      }),
    );
  }
}
