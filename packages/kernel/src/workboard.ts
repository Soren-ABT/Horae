import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import {
  WorkboardCommandSchema,
  type WorkboardCard,
  type WorkboardCardView,
  type WorkboardChangedSchema,
  type WorkboardDelivery,
  type WorkboardReview,
} from '../../contracts/src/workboard.js';
import type { ClusterPlan, ClusterScope } from '../../contracts/src/cluster.js';
import type { UserMessageRecord } from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import type { z } from 'zod';
import { dependencyOrder } from './dependency-order.js';
import { readOrchestrationSession } from './orchestration-session.js';
import { readSessionRunResult } from './session-read.js';

type Command = z.output<typeof WorkboardCommandSchema>;
type Change = z.output<typeof WorkboardChangedSchema>['change'];
const digest = (input: unknown) => createHash('sha256').update(canonicalJson(input)).digest('hex');
function fail(code: string): never {
  throw new HoraeError(code, code);
}

export class WorkboardAuthority {
  constructor(
    private readonly store: Store,
    private readonly artifacts: ArtifactStore,
    private readonly write: <T>(action: () => T) => T,
  ) {}

  private all() {
    return new Map(
      this.store.listRecords<WorkboardCard>('workboard-card').map((card) => [card.id, card]),
    );
  }

  private required(cardId: string): WorkboardCard {
    return (
      this.store.getRecord<WorkboardCard>('workboard-card', cardId) ??
      fail('WORKBOARD_CARD_NOT_FOUND')
    );
  }

  private present(card: WorkboardCard, all: Map<string, WorkboardCard>): WorkboardCardView {
    return { ...card, blockedBy: card.dependencies.filter((id) => all.get(id)?.state !== 'DONE') };
  }

  private save(card: WorkboardCard, change: Change): void {
    card.revision++;
    card.updatedAt = Date.now();
    this.store.putRecord('workboard-card', card.id, card);
    this.store.appendEvent({
      taskId: card.team?.taskId ?? card.assignedTaskId,
      type: 'WorkboardChanged',
      payload: {
        cardId: card.id,
        revision: card.revision,
        state: card.state,
        attempt: card.attempt,
        change,
      },
    });
  }

  private team(taskId: string, planId: string, scopeId: string | null): ClusterScope | null {
    const pointer = this.store.getRecord<{ planId: string }>('cluster-current', taskId);
    const plan = this.store.getRecord<ClusterPlan>('cluster-plan', planId);
    if (
      pointer?.planId !== planId ||
      plan?.taskId !== taskId ||
      !['ACTIVE', 'PAUSED'].includes(plan.state)
    )
      fail('WORKBOARD_TEAM_UNAVAILABLE');
    if (!scopeId) return null;
    const scope = this.store.getRecord<ClusterScope>('cluster-scope', scopeId);
    if (
      scope?.taskId !== taskId ||
      scope.planId !== planId ||
      ['CANCELLED', 'CLOSED', 'FAILED'].includes(scope.state)
    )
      fail('WORKBOARD_WORKER_UNAVAILABLE');
    return scope;
  }

  private currentWorker(taskId: string, scopeId: string | null) {
    const { task } = readOrchestrationSession(this.store, taskId);
    if (['CANCELLED', 'ACCEPTED'].includes(task.status)) fail('WORKBOARD_WORKER_UNAVAILABLE');
    const pointer = scopeId
      ? this.store.getRecord<{ planId: string }>('cluster-current', taskId)
      : null;
    if (scopeId && !pointer) fail('WORKBOARD_WORKER_UNAVAILABLE');
    const scope = pointer ? this.team(taskId, pointer.planId, scopeId) : null;
    return {
      ownerEpoch: task.ownerEpoch,
      scopeEpoch: scope?.epoch ?? null,
      planId: scope?.planId ?? null,
      scope,
    };
  }

  private expire(card: WorkboardCard, now: number): void {
    if (card.state !== 'LEASED' || !card.lease) return;
    const { workerScopeId, workerTaskId, expiresAt, ownerEpoch, scopeEpoch } = card.lease;
    const live = (() => {
      if (now >= expiresAt) return false;
      try {
        const worker = this.currentWorker(workerTaskId, workerScopeId);
        return worker.ownerEpoch === ownerEpoch && worker.scopeEpoch === scopeEpoch;
      } catch (error) {
        if (!(error instanceof HoraeError)) throw error;
        return false;
      }
    })();
    if (live) return;
    card.state = 'OPEN';
    card.lease = null;
    this.save(card, 'EXPIRED');
  }

  manage(raw: unknown): unknown {
    const input = WorkboardCommandSchema.parse(raw);
    if (input.action === 'source') {
      const delivery = this.store.getRecord<WorkboardDelivery>(
        'workboard-delivery',
        input.deliveryHash,
      );
      if (delivery?.cardId !== input.cardId) fail('WORKBOARD_DELIVERY_NOT_FOUND');
      const bytes = this.artifacts.read(delivery.artifactHash);
      const truncated = bytes.length > 64 * 1024;
      return {
        artifactHash: delivery.artifactHash,
        truncated,
        text: new TextDecoder().decode(bytes.subarray(0, 64 * 1024), { stream: truncated }),
      };
    }
    if (input.action === 'history') {
      this.required(input.cardId);
      return {
        deliveries: this.store
          .listRecords<WorkboardDelivery>('workboard-delivery')
          .filter((entry) => entry.cardId === input.cardId)
          .sort((a, b) => a.attempt - b.attempt),
        reviews: this.store
          .listRecords<WorkboardReview>('workboard-review')
          .filter((entry) => entry.cardId === input.cardId)
          .sort((a, b) => a.reviewedAt - b.reviewedAt),
      };
    }
    return this.write(() => this.manageCurrent(input));
  }

  private manageCurrent(input: Exclude<Command, { action: 'history' | 'source' }>) {
    const all = this.all();
    const now = Date.now();
    for (const card of all.values()) this.expire(card, now);
    if (input.action === 'list')
      return [...all.values()]
        .filter(
          (card) =>
            (!input.taskId ||
              card.assignedTaskId === input.taskId ||
              card.team?.taskId === input.taskId ||
              card.lease?.workerTaskId === input.taskId) &&
            (!input.planId || card.team?.planId === input.planId),
        )
        .sort((a, b) => b.priority - a.priority || a.createdAt - b.createdAt)
        .map((card) => this.present(card, all));
    if (input.action === 'claim') return this.claim(input, all, now);
    if (input.action === 'save') return this.define(input, all, now);
    const card = all.get(input.cardId) ?? fail('WORKBOARD_CARD_NOT_FOUND');
    if (input.action === 'get') return this.present(card, all);
    if (card.revision !== input.expectedRevision) fail('WORKBOARD_REVISION_CONFLICT');
    if (input.action === 'review') this.review(card, input, now);
    else if (input.action === 'cancel') {
      if (card.state !== 'OPEN') fail('WORKBOARD_STATE_CONFLICT');
      card.state = 'CANCELLED';
      this.save(card, 'CANCELLED');
    } else this.dispatchLeaseAction(card, input, now);
    return this.present(card, all);
  }

  private define(
    input: Extract<Command, { action: 'save' }>,
    all: Map<string, WorkboardCard>,
    now: number,
  ) {
    const { action: _action, cardId, expectedRevision, ...definition } = input;
    const prior = all.get(cardId);
    if ((prior?.revision ?? null) !== expectedRevision) fail('WORKBOARD_REVISION_CONFLICT');
    if ((prior && prior.state !== 'OPEN') || (!prior && all.size >= 512))
      fail('WORKBOARD_STATE_CONFLICT');
    if (definition.assignedTaskId) readOrchestrationSession(this.store, definition.assignedTaskId);
    if (definition.team) {
      const { taskId, planId, scopeId } = definition.team;
      this.team(taskId, planId, scopeId);
      if (definition.assignedTaskId && definition.assignedTaskId !== taskId)
        fail('WORKBOARD_TEAM_CONFLICT');
    }
    const card: WorkboardCard = {
      id: cardId,
      revision: 0,
      state: 'OPEN',
      attempt: 0,
      createdAt: now,
      updatedAt: now,
      lease: null,
      delivery: null,
      review: null,
      ...prior,
      ...definition,
    };
    all.set(card.id, card);
    dependencyOrder([...all.values()]);
    this.save(card, 'SAVED');
    return this.present(card, all);
  }

  private claim(
    input: Extract<Command, { action: 'claim' }>,
    all: Map<string, WorkboardCard>,
    now: number,
  ) {
    const { target, workerTaskId, workerScopeId } = input;
    const worker = this.currentWorker(workerTaskId, workerScopeId);
    let candidates = [...all.values()];
    if (target) {
      const card = all.get(target.cardId) ?? fail('WORKBOARD_CARD_NOT_FOUND');
      if (card.revision !== target.expectedRevision) fail('WORKBOARD_REVISION_CONFLICT');
      candidates = [card];
    }
    const card = candidates
      .filter(
        (card) =>
          card.state === 'OPEN' &&
          (!card.assignedTaskId || card.assignedTaskId === workerTaskId) &&
          (!card.team ||
            (card.team.taskId === workerTaskId &&
              card.team.planId === worker.planId &&
              (!card.team.scopeId || card.team.scopeId === workerScopeId))) &&
          card.dependencies.every((dep) => all.get(dep)?.state === 'DONE'),
      )
      .sort(
        (a, b) => b.priority - a.priority || a.createdAt - b.createdAt || a.id.localeCompare(b.id),
      )[0];
    if (!card) return null;
    card.state = 'LEASED';
    card.attempt++;
    card.lease = {
      id: randomUUID(),
      workerTaskId,
      workerScopeId,
      ownerEpoch: worker.ownerEpoch,
      scopeEpoch: worker.scopeEpoch,
      expiresAt: now + input.leaseMs,
    };
    this.save(card, 'CLAIMED');
    return this.present(card, all);
  }

  private dispatchLeaseAction(
    card: WorkboardCard,
    input: Extract<Command, { action: 'release' | 'heartbeat' | 'submit' }>,
    now: number,
  ) {
    const lease = card.lease;
    if (
      !lease ||
      lease.id !== input.leaseId ||
      lease.workerTaskId !== input.workerTaskId ||
      lease.workerScopeId !== input.workerScopeId ||
      lease.expiresAt <= now
    )
      fail('WORKBOARD_LEASE_LOST');
    if (input.action === 'heartbeat') {
      lease.expiresAt = now + input.leaseMs;
      this.save(card, 'HEARTBEAT');
    } else if (input.action === 'release') {
      card.lease = null;
      card.state = 'OPEN';
      this.save(card, 'RELEASED');
    } else this.submit(card, input, now);
  }

  private deliverySource(input: Extract<Command, { action: 'submit' }>) {
    const { source, workerTaskId, workerScopeId } = input;
    if (source.kind === 'inline')
      return {
        artifactHash: this.artifacts.put(source.content).hash,
        messageId: null,
        sessionRunId: null,
      };
    if (source.kind === 'member') {
      const scope = this.currentWorker(workerTaskId, workerScopeId).scope;
      if (
        scope?.candidate?.artifactHash !== source.candidateArtifactHash ||
        scope.candidate.scopeEpoch !== scope.epoch
      )
        fail('WORKBOARD_DELIVERY_SOURCE_CHANGED');
      this.artifacts.read(source.candidateArtifactHash);
      return { artifactHash: source.candidateArtifactHash, messageId: null, sessionRunId: null };
    }
    if (workerScopeId) fail('WORKBOARD_DELIVERY_SOURCE_CHANGED');
    const result = readSessionRunResult(this.store, this.artifacts, {
      taskId: workerTaskId,
      runId: source.runId,
    });
    if (result.run.outcome !== 'DELIVERED' || !result.lastMessage)
      fail('WORKBOARD_DELIVERY_SOURCE_UNSETTLED');
    const record = this.store.getRecord<UserMessageRecord>('user-message', result.lastMessage.id)!;
    return { artifactHash: record.artifactHash, messageId: record.id, sessionRunId: source.runId };
  }

  private submit(card: WorkboardCard, input: Extract<Command, { action: 'submit' }>, now: number) {
    const source = this.deliverySource(input);
    const record = {
      ...source,
      cardId: card.id,
      attempt: card.attempt,
      workerTaskId: input.workerTaskId,
      workerScopeId: input.workerScopeId,
      summary: input.summary,
      submittedAt: now,
    };
    card.delivery = { ...record, hash: digest(record) };
    card.lease = null;
    card.review = null;
    card.state = 'REVIEW';
    this.store.putRecord('workboard-delivery', card.delivery.hash, card.delivery);
    this.save(card, 'SUBMITTED');
  }

  private review(card: WorkboardCard, input: Extract<Command, { action: 'review' }>, now: number) {
    if (card.state !== 'REVIEW' || card.delivery?.hash !== input.deliveryHash)
      fail('WORKBOARD_DELIVERY_CHANGED');
    this.artifacts.read(card.delivery.artifactHash);
    card.review = {
      cardId: card.id,
      deliveryHash: input.deliveryHash,
      decision: input.decision,
      reason: input.reason,
      reviewedAt: now,
    };
    card.state = input.decision === 'ACCEPT' ? 'DONE' : 'OPEN';
    this.store.putRecord('workboard-review', input.deliveryHash, card.review);
    this.save(card, 'REVIEWED');
  }
}
