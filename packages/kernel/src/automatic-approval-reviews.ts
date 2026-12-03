import { canonicalJson, HoraeError, IdentifierSchema } from '../../contracts/src/index.js';
import type { ApprovalDecisionResult, ApprovalRequest } from '../../contracts/src/approval.js';
import {
  ApprovalReviewerPolicySchema,
  ConfigureApprovalReviewerSchema,
  type ApprovalReview,
  type ApprovalReviewerPolicy,
} from '../../contracts/src/approval-review.js';
import type { Store } from '../../storage/src/index.js';
import type { ApprovalReviews } from './approval-review.js';
import type { ApprovalAuthority } from './approval-state.js';
import { readPermissionState } from './permission-state.js';
import { assessToolRules } from './tool-rule-matching.js';
import { toolRuleView } from './tool-rule-state.js';

const MAX_REVIEW_FAILURES = 3;
const MAX_REVIEWS_PER_TICK = 4;

export class AutomaticApprovalReviews {
  constructor(
    private readonly store: Store,
    private readonly reviews: ApprovalReviews,
    private readonly approvals: Pick<ApprovalAuthority, 'reviewSubject'>,
    private readonly decide: (input: unknown, reviewId: string) => ApprovalDecisionResult,
  ) {}

  policy(raw: unknown): ApprovalReviewerPolicy {
    const taskId = IdentifierSchema.parse(raw);
    if (!this.store.getRecord('user-root', taskId))
      throw new HoraeError('SESSION_NOT_FOUND', 'The reviewer needs an existing session');
    return (
      this.store.getRecord<ApprovalReviewerPolicy>('approval-review-policy', taskId) ?? {
        taskId,
        revision: 0,
        modelEntryId: null,
        maxReviews: 5,
        autoApproveNewFiles: [],
      }
    );
  }

  configure(raw: unknown): ApprovalReviewerPolicy {
    const { taskId, expectedRevision, ...options } = ConfigureApprovalReviewerSchema.extend({
      taskId: IdentifierSchema,
    }).parse(raw);
    const current = this.policy(taskId);
    const updated = ApprovalReviewerPolicySchema.parse({
      ...options,
      taskId,
      revision: expectedRevision + 1,
      autoApproveNewFiles: options.modelEntryId
        ? [...new Set(options.autoApproveNewFiles)].sort()
        : [],
    });
    if (canonicalJson(current) === canonicalJson(updated)) return current;
    if (expectedRevision !== current.revision)
      throw new HoraeError('VERSION_CONFLICT', 'The reviewer configuration changed');
    this.store.putRecord('approval-review-policy', taskId, updated);
    return updated;
  }

  enabled(): boolean {
    return this.policies().length > 0;
  }

  tick(): { review: ApprovalReview; decision: ApprovalDecisionResult | null }[] {
    const states = [];
    for (const policy of this.policies()) {
      const history = this.history(policy);
      const pending = this.store.db
        .prepare(
          `SELECT id FROM records WHERE kind='approval-request' AND json_extract(json,'$.taskId')=?
         AND json_extract(json,'$.status')='PENDING'
         ORDER BY json_extract(json,'$.sequence')`,
        )
        .all(policy.taskId) as { id: string }[];
      for (const { id: approvalId } of pending) {
        if (states.length === MAX_REVIEWS_PER_TICK) return states;
        const request = this.approvals.reviewSubject(policy.taskId, approvalId);
        if (!request) continue;
        let review = this.reviews.get({ taskId: policy.taskId, approvalId });
        const rules = toolRuleView(this.store, policy.taskId);
        const permission = readPermissionState(this.store, policy.taskId);
        if (!review) {
          if (
            history.length >= policy.maxReviews ||
            this.tripped(history) ||
            history.some((item) => item.state === 'RUNNING')
          )
            continue;
          review = this.reviews.start(
            {
              taskId: policy.taskId,
              approvalId,
              policyRevision: request.policyRevision,
              modelEntryId: policy.modelEntryId,
            },
            {
              revision: policy.revision,
              permissionRevision: permission.revision,
              rules: rules.fingerprint,
              preauthorizedCreate:
                permission.sandbox === 'workspace-write' &&
                permission.approval !== 'never' &&
                this.isPreauthorizedCreate(request, policy),
            },
          );
          history.push(review);
        }
        if (review.automatic?.revision !== policy.revision) continue;
        if (review.state === 'RUNNING') {
          states.push({ review, decision: null });
          continue;
        }
        if (
          review.finding?.recommendation === 'LOW_RISK' &&
          review.automatic.preauthorizedCreate &&
          request.bindingHash === review.bindingHash &&
          review.automatic.permissionRevision === permission.revision &&
          review.automatic.rules === rules.fingerprint &&
          permission.sandbox === 'workspace-write' &&
          permission.approval !== 'never' &&
          this.isPreauthorizedCreate(request, policy) &&
          !assessToolRules(rules, request.descriptor.call).deny
        ) {
          const decision = this.decide(
            {
              taskId: request.taskId,
              approvalId: request.id,
              expectedPolicyRevision: request.policyRevision,
              decision: 'APPROVE',
              reason: review.finding.evidence,
            },
            review.id,
          );
          states.push({ review, decision });
        }
      }
    }
    return states;
  }

  private policies(): ApprovalReviewerPolicy[] {
    return this.store
      .listRecords<ApprovalReviewerPolicy>('approval-review-policy')
      .filter((policy) => policy.modelEntryId !== null);
  }

  private history(policy: ApprovalReviewerPolicy): ApprovalReview[] {
    const rows = this.store.db
      .prepare(
        `SELECT json FROM records WHERE kind='approval-review' AND json_extract(json,'$.taskId')=?
       AND json_extract(json,'$.automatic.revision')=? ORDER BY json_extract(json,'$.createdAt')`,
      )
      .all(policy.taskId, policy.revision) as { json: string }[];
    return rows.map((row) => {
      const review = JSON.parse(row.json) as ApprovalReview;
      return review.state === 'RUNNING'
        ? (this.reviews.get({ taskId: policy.taskId, approvalId: review.approvalId }) ?? review)
        : review;
    });
  }

  private tripped(history: ApprovalReview[]): boolean {
    const settled = history.filter((item) => item.state !== 'RUNNING');
    return (
      settled.length >= MAX_REVIEW_FAILURES &&
      settled
        .slice(-MAX_REVIEW_FAILURES)
        .every((item) => item.finding?.recommendation !== 'LOW_RISK')
    );
  }

  private isPreauthorizedCreate(request: ApprovalRequest, policy: ApprovalReviewerPolicy): boolean {
    const { call, scopeId } = request.descriptor;
    return (
      scopeId === 'root' &&
      call.name === 'workspace.edit' &&
      call.arguments.edits.every(
        (edit) => edit.op === 'create' && policy.autoApproveNewFiles.includes(edit.path),
      )
    );
  }
}
