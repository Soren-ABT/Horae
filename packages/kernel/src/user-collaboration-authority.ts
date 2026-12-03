import { randomUUID } from 'node:crypto';

import { ReasoningAuthority } from './reasoning-state.js';

import { canonicalJson, type Task } from '../../contracts/src/index.js';

import { estimateReservation } from '../../providers/src/billing.js';
import { ArtifactStore, type Store } from '../../storage/src/index.js';

import {
  GetUserCollaborationStagesInputSchema,
  CollaborationPlanSchema,
  CollaborationStageSchema,
  type CollaborationPlan,
  type CollaborationSlot,
  type CollaborationTurn,
  type UserCollaborationView,
  type UserCollaborationStagesPage,
} from '../../contracts/src/collaboration.js';
import {
  WorkProposalSchema,
  type UserTaskRoot,
  type UserTaskState,
  type UserTurnRecord,
} from '../../contracts/src/user-task.js';

export interface UserCollaborationPort {
  userState(taskId: string): UserTaskState;
  userTurns(taskId: string): UserTurnRecord[];
  task(taskId: string): Task;
  userRoot(taskId: string): UserTaskRoot;
  reasonings(): Pick<ReasoningAuthority, 'slot' | 'validate' | 'auto'>;
  reasoningConsumer(taskId: string, scopeId: string): { slot: CollaborationSlot } | null;
  fail(code: string, message: string): never;
}
/** Owns collaboration stages, protected tail, frozen role markers and chain verification. */
export class UserCollaborationAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private host: UserCollaborationPort,
  ) {}
  collaboration(taskId: string, verifyArtifact = true): CollaborationPlan | null {
    const id = this.host.userState(taskId).collaborationId;
    if (!id) return null;
    const plan = CollaborationPlanSchema.parse(this.store.getRecord('user-collaboration', id));
    if (plan.taskId !== taskId)
      this.host.fail('COLLABORATION_CONFLICT', 'Collaboration belongs to another task');
    if (verifyArtifact) this.artifacts.read(plan.configArtifactHash);
    return plan;
  }
  collaborationView(taskId: string): UserCollaborationView | null {
    const plan = this.collaboration(taskId);
    if (!plan) return null;
    const requiredBudgetMicroUsd = this.collaborationRequiredBudget(this.host.task(taskId));
    return {
      ...plan,
      requiredBudgetMicroUsd,
      protectedTailMicroUsd: Math.max(
        0,
        requiredBudgetMicroUsd -
          estimateReservation(
            (plan.state.phase === 'REVIEW' ? plan.reviewer : plan.primary).priceProfile,
          ).reserveMicroUsd,
      ),
      recentStages: (
        this.store.db
          .prepare(
            `SELECT s.json FROM records s LEFT JOIN records t
        ON t.kind='user-turn' AND t.id=json_extract(s.json,'$.turnId')
          AND json_extract(t.json,'$.taskId')=?
        WHERE s.kind='user-collaboration-stage' AND json_extract(s.json,'$.taskId')=?
          AND json_extract(s.json,'$.planId')=?
        ORDER BY COALESCE(json_extract(t.json,'$.ordinal'),0) DESC,s.id DESC LIMIT 16`,
          )
          .all(taskId, taskId, plan.id) as { json: string }[]
      )
        .reverse()
        .map(
          (row) =>
            JSON.parse(
              row.json,
            ) as import('../../contracts/src/collaboration.js').CollaborationStage,
        ),
    };
  }
  userCollaborationStages(raw: unknown): UserCollaborationStagesPage {
    const input = GetUserCollaborationStagesInputSchema.parse(raw);
    this.host.task(input.taskId);
    this.host.userRoot(input.taskId);
    if (input.planId) {
      const stored = this.store.getRecord<CollaborationPlan>('user-collaboration', input.planId);
      if (!stored)
        this.host.fail('COLLABORATION_REQUIRED', 'No registered collaboration plan exists');
      if (CollaborationPlanSchema.parse(stored).taskId !== input.taskId)
        this.host.fail('COLLABORATION_CONFLICT', 'Plan belongs to another task');
    }
    const plans = new Map(
      this.store
        .recordsForTask<CollaborationPlan>('user-collaboration', input.taskId)
        .filter((plan) => !input.planId || plan.id === input.planId)
        .map((record) => {
          const plan = CollaborationPlanSchema.parse(record);
          return [plan.id, plan] as const;
        }),
    );
    const turns = new Map(this.host.userTurns(input.taskId).map((turn) => [turn.id, turn]));
    const all = this.store
      .listRecords<import('../../contracts/src/collaboration.js').CollaborationStage>(
        'user-collaboration-stage',
      )
      .filter(
        (stage) =>
          plans.has(stage.planId) &&
          stage.taskId === input.taskId &&
          (input.generation === undefined || stage.generation === input.generation),
      )
      .map((value) => {
        const stage = CollaborationStageSchema.parse(value),
          turn = turns.get(stage.turnId);
        const marker: CollaborationTurn = {
          planId: stage.planId,
          revision: stage.revision,
          generation: stage.generation,
          phase: stage.phase,
          round: stage.round,
          inputVersion: stage.inputVersion,
          contractVersion: stage.contractVersion,
          authorizationVersion: stage.authorizationVersion,
        };
        if (
          !turn ||
          turn.responseArtifactHash !== stage.artifactHash ||
          canonicalJson(turn.collaboration) !== canonicalJson(marker) ||
          stage.revision !== plans.get(stage.planId)!.revision
        )
          this.host.fail(
            'COLLABORATION_STAGE_CONFLICT',
            'Stage metadata does not match an issued task turn',
          );
        return { ...stage, ordinal: turn.ordinal };
      })
      .sort((a, b) => a.ordinal - b.ordinal);
    if (new Set(all.map((stage) => stage.ordinal)).size !== all.length)
      this.host.fail('COLLABORATION_STAGE_CONFLICT', 'Stage ordinals are duplicated');
    const remaining = all.filter((stage) => stage.ordinal > input.afterOrdinal),
      stages = remaining.slice(0, input.limit),
      hasMore = remaining.length > stages.length;
    return {
      stages,
      total: all.length,
      hasMore,
      nextAfterOrdinal: hasMore ? stages.at(-1)!.ordinal : null,
    };
  }
  freshCollaborationState(task: Task, generation: number): CollaborationPlan['state'] {
    return {
      generation,
      phase: 'SOLVE',
      round: 1,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      authorizationVersion: task.authorizationVersion,
      candidate: null,
      review: null,
    };
  }
  resetCollaboration(task: Task): void {
    // Cancellation must remain possible when optional collaboration metadata or its artifact is corrupt.
    if (task.status === 'CANCELLED') return;
    const plan = this.store.getRecord<UserTaskState>('user-state', task.id)?.collaborationId
      ? this.collaboration(task.id, false)
      : null;
    if (
      !plan ||
      (plan.state.inputVersion === task.inputVersion &&
        plan.state.contractVersion === task.contractVersion &&
        plan.state.authorizationVersion === task.authorizationVersion)
    )
      return;
    plan.state = this.freshCollaborationState(task, plan.state.generation + 1);
    this.store.putRecord('user-collaboration', plan.id, plan);
    const state = this.host.userState(task.id);
    state.candidate = null;
    this.store.putRecord('user-state', task.id, state);
  }
  collaborationSlot(task: Task, turn?: UserTurnRecord): CollaborationSlot {
    if (turn?.reasoning)
      return this.host
        .reasonings()
        .slot(this.host.reasonings().validate(task, turn)!, turn.reasoning.dialogue?.seat);
    if (turn?.reasoningAdvisory) {
      const advice = this.host.reasonings().auto().validate(task, turn);
      if (advice.consumer)
        return (
          this.host.reasoningConsumer(task.id, advice.consumer.scopeId)?.slot ??
          this.host.fail('REASONING_CONSUMER_STALE', 'No current consumer')
        );
      const root = this.host.userRoot(task.id);
      return {
        modelBinding: root.modelBinding,
        priceProfile: root.priceProfile,
        maxOutputTokens: root.maxOutputTokens,
      };
    }
    const root = this.host.userRoot(task.id),
      plan = this.collaboration(task.id),
      marker = turn?.collaboration;
    if (marker) {
      if (
        !plan ||
        marker.planId !== plan.id ||
        marker.revision !== plan.revision ||
        marker.generation !== plan.state.generation ||
        marker.phase !== plan.state.phase ||
        marker.round !== plan.state.round ||
        marker.inputVersion !== task.inputVersion ||
        marker.contractVersion !== task.contractVersion ||
        marker.authorizationVersion !== task.authorizationVersion
      )
        this.host.fail(
          'COLLABORATION_CHANGED',
          'Issued turn belongs to an obsolete collaboration stage',
        );
    } else if (turn && plan)
      this.host.fail('COLLABORATION_CHANGED', 'Collaboration requires an actor-issued role');
    if (plan && canonicalJson(plan.primary.modelBinding) !== canonicalJson(root.modelBinding))
      this.host.fail(
        'COLLABORATION_CHANGED',
        'Primary binding differs from the frozen collaboration',
      );
    return plan
      ? plan.state.phase === 'REVIEW'
        ? plan.reviewer
        : plan.primary
      : {
          modelBinding: root.modelBinding,
          priceProfile: root.priceProfile,
          maxOutputTokens: root.maxOutputTokens,
        };
  }
  collaborationRequiredBudget(task: Task): number {
    const plan = this.collaboration(task.id),
      slot = this.collaborationSlot(task);
    if (!plan) return estimateReservation(slot.priceProfile).reserveMicroUsd;
    if (plan.state.phase === 'COMPLETE') return 0;
    const primary = estimateReservation(plan.primary.priceProfile).reserveMicroUsd,
      reviewer = estimateReservation(plan.reviewer.priceProfile).reserveMicroUsd,
      remaining = plan.rounds - plan.state.round;
    // Sequential execution means no concurrent root admission can consume this protected tail.
    const tail = ['SOLVE', 'COMPLETE'].includes(plan.state.phase)
      ? plan.rounds * (primary + reviewer)
      : plan.state.phase === 'REVIEW'
        ? primary + remaining * (primary + reviewer)
        : remaining * (primary + reviewer);
    return estimateReservation(slot.priceProfile).reserveMicroUsd + tail;
  }
  collaborationMarker(task: Task): CollaborationTurn | undefined {
    const plan = this.collaboration(task.id);
    if (!plan || plan.state.phase === 'COMPLETE') return undefined;
    return {
      planId: plan.id,
      revision: plan.revision,
      generation: plan.state.generation,
      phase: plan.state.phase,
      round: plan.state.round,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      authorizationVersion: task.authorizationVersion,
    };
  }
  collaborationContext(task: Task) {
    const plan = this.collaboration(task.id);
    if (!plan || plan.state.phase === 'COMPLETE') return undefined;
    return {
      ...this.collaborationMarker(task)!,
      rounds: plan.rounds,
      candidate: plan.state.candidate
        ? {
            ...plan.state.candidate,
            content: this.artifacts.read(plan.state.candidate.artifactHash).toString('utf8'),
          }
        : null,
      review: plan.state.review
        ? {
            ...plan.state.review,
            content: this.artifacts.read(plan.state.review.artifactHash).toString('utf8'),
          }
        : null,
    };
  }
  collaborationProposal(
    task: Task,
    turn: UserTurnRecord,
    proposal: import('../../contracts/src/user-task.js').WorkProposal,
    artifactHash: string,
  ): 'CONTINUE' | 'COMPLETE' | 'ERROR' | null {
    const plan = this.collaboration(task.id),
      marker = turn.collaboration;
    if (!plan) return proposal.kind === 'review' || proposal.reviewResponse ? 'ERROR' : null;
    if (
      !marker ||
      marker.planId !== plan.id ||
      marker.revision !== plan.revision ||
      marker.generation !== plan.state.generation ||
      marker.phase !== plan.state.phase ||
      marker.round !== plan.state.round ||
      marker.inputVersion !== task.inputVersion ||
      marker.contractVersion !== task.contractVersion ||
      marker.authorizationVersion !== task.authorizationVersion
    )
      return 'ERROR';
    const phase = marker.phase;
    if (
      (phase === 'REVIEW' && proposal.kind === 'candidate') ||
      (phase !== 'REVIEW' && proposal.kind === 'review')
    )
      return 'ERROR';
    if (proposal.kind !== 'candidate' && proposal.kind !== 'review') return null;
    if (phase === 'REVIEW') {
      if (
        !proposal.review ||
        !plan.state.candidate ||
        proposal.review.candidateArtifactHash !== plan.state.candidate.artifactHash ||
        proposal.review.candidateTurnId !== plan.state.candidate.turnId
      )
        return 'ERROR';
    } else if (phase === 'REVISE') {
      if (
        !plan.state.review ||
        !proposal.reviewResponse ||
        proposal.reviewResponse.reviewArtifactHash !== plan.state.review.artifactHash
      )
        return 'ERROR';
      const reviewed = WorkProposalSchema.parse(
        JSON.parse(this.artifacts.read(plan.state.review.artifactHash).toString('utf8')),
      );
      const ids = new Set(reviewed.review?.findings.map((finding) => finding.id) ?? []);
      if (
        ids.size !== proposal.reviewResponse.responses.length ||
        proposal.reviewResponse.responses.some((response) => !ids.has(response.id))
      )
        return 'ERROR';
    } else if (proposal.reviewResponse) return 'ERROR';
    const id = randomUUID(),
      createdAt = new Date().toISOString();
    const receipt = this.artifacts.put(
      canonicalJson({
        version: 1,
        kind: 'collaboration-stage',
        ...marker,
        id,
        taskId: task.id,
        turnId: turn.id,
        artifactHash,
        createdAt,
        candidate: plan.state.candidate,
        review: plan.state.review,
        modelBinding: (phase === 'REVIEW' ? plan.reviewer : plan.primary).modelBinding,
        assurance: 'model-proposal-not-independent-verification',
      }),
    );
    this.store.putRecord(
      'user-collaboration-stage',
      id,
      CollaborationStageSchema.parse({
        ...marker,
        id,
        taskId: task.id,
        turnId: turn.id,
        artifactHash,
        stageArtifactHash: receipt.hash,
        createdAt,
      }),
    );
    if (phase === 'REVIEW') {
      plan.state.review = { turnId: turn.id, artifactHash };
      plan.state.phase = 'REVISE';
    } else {
      plan.state.candidate = { turnId: turn.id, artifactHash };
      if (phase === 'REVISE' && plan.state.round >= plan.rounds) plan.state.phase = 'COMPLETE';
      else {
        if (phase === 'REVISE') plan.state.round++;
        plan.state.review = null;
        plan.state.phase = 'REVIEW';
      }
    }
    this.store.putRecord('user-collaboration', plan.id, plan);
    return plan.state.phase === 'COMPLETE' ? 'COMPLETE' : 'CONTINUE';
  }
  verifyCollaborationArtifacts(task: Task): void {
    if (!this.host.userState(task.id).collaborationId) return;
    try {
      const plan = this.collaboration(task.id)!;
      if (plan.state.phase !== 'COMPLETE') throw new Error('Incomplete collaboration');
      const config = JSON.parse(
        this.artifacts.read(plan.configArtifactHash).toString('utf8'),
      ) as Record<string, unknown>;
      if (
        config.id !== plan.id ||
        config.taskId !== task.id ||
        config.rounds !== plan.rounds ||
        canonicalJson(config.primary) !== canonicalJson(plan.primary) ||
        canonicalJson(config.reviewer) !== canonicalJson(plan.reviewer)
      )
        throw new Error('Frozen configuration differs from metadata');
      const order = new Map(this.host.userTurns(task.id).map((turn) => [turn.id, turn]));
      const stages = this.store
        .listRecords<import('../../contracts/src/collaboration.js').CollaborationStage>(
          'user-collaboration-stage',
        )
        .filter(
          (stage) =>
            stage.planId === plan.id &&
            stage.taskId === task.id &&
            stage.generation === plan.state.generation,
        )
        .map((value) => CollaborationStageSchema.parse(value))
        .sort((a, b) => (order.get(a.turnId)?.ordinal ?? 0) - (order.get(b.turnId)?.ordinal ?? 0));
      const expected = [
        { phase: 'SOLVE', round: 1 },
        ...Array.from({ length: plan.rounds }, (_, i) => [
          { phase: 'REVIEW', round: i + 1 },
          { phase: 'REVISE', round: i + 1 },
        ]).flat(),
      ];
      if (stages.length !== expected.length) throw new Error('Stage history is incomplete');
      let candidate: CollaborationPlan['state']['candidate'] = null,
        review: CollaborationPlan['state']['review'] = null;
      let findings = new Set<string>();
      for (let index = 0; index < stages.length; index++) {
        const stage = stages[index]!,
          turn = order.get(stage.turnId),
          target = expected[index]!;
        if (
          !turn ||
          stage.phase !== target.phase ||
          stage.round !== target.round ||
          stage.revision !== plan.revision ||
          stage.inputVersion !== task.inputVersion ||
          stage.contractVersion !== task.contractVersion ||
          stage.authorizationVersion !== task.authorizationVersion ||
          turn.responseArtifactHash !== stage.artifactHash ||
          canonicalJson(turn.collaboration) !==
            canonicalJson({
              planId: plan.id,
              revision: plan.revision,
              generation: plan.state.generation,
              phase: stage.phase,
              round: stage.round,
              inputVersion: task.inputVersion,
              contractVersion: task.contractVersion,
              authorizationVersion: task.authorizationVersion,
            })
        )
          throw new Error('Stage provenance differs from its issued turn');
        const receipt = JSON.parse(
          this.artifacts.read(stage.stageArtifactHash).toString('utf8'),
        ) as Record<string, unknown>;
        if (
          receipt.id !== stage.id ||
          receipt.taskId !== task.id ||
          receipt.turnId !== turn.id ||
          receipt.artifactHash !== stage.artifactHash
        )
          throw new Error('Stage receipt differs from metadata');
        const proposal = WorkProposalSchema.parse(
          JSON.parse(this.artifacts.read(stage.artifactHash).toString('utf8')),
        );
        if (stage.phase === 'REVIEW') {
          if (
            proposal.kind !== 'review' ||
            !candidate ||
            proposal.review?.candidateTurnId !== candidate.turnId ||
            proposal.review.candidateArtifactHash !== candidate.artifactHash
          )
            throw new Error('Review source differs from the preceding candidate');
          review = { turnId: turn.id, artifactHash: stage.artifactHash };
          findings = new Set(proposal.review.findings.map((finding) => finding.id));
        } else {
          if (
            proposal.kind !== 'candidate' ||
            (stage.phase === 'REVISE' &&
              (!review || proposal.reviewResponse?.reviewArtifactHash !== review.artifactHash))
          )
            throw new Error('Candidate source differs from the preceding review');
          if (
            stage.phase === 'REVISE' &&
            (proposal.reviewResponse!.responses.length !== findings.size ||
              proposal.reviewResponse!.responses.some((response) => !findings.has(response.id)))
          )
            throw new Error('Candidate responses do not cover the directed review');
          candidate = { turnId: turn.id, artifactHash: stage.artifactHash };
        }
      }
      const state = this.host.userState(task.id);
      if (
        canonicalJson(candidate) !== canonicalJson(plan.state.candidate) ||
        canonicalJson(review) !== canonicalJson(plan.state.review) ||
        state.candidate?.artifactHash !== candidate?.artifactHash ||
        state.candidate?.turnId !== candidate?.turnId
      )
        throw new Error('Final candidate differs from the complete stage chain');
    } catch {
      this.host.fail(
        'COLLABORATION_ARTIFACT_INVALID',
        'Collaboration sources are missing, corrupt or inconsistent; the current candidate cannot be accepted',
      );
    }
  }
}
