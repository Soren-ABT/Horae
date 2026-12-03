import type { ApprovalReview } from '../../contracts/src/approval-review.js';
import type { ApprovalDecisionResult } from '../../contracts/src/approval.js';
import type { KernelClient } from '../../kernel/src/index.js';

/** A native controller owns scheduling. The state actor owns review and release decisions. */
export class ApprovalReviewCoordinator {
  private readonly unsubscribe: () => void;
  private enabled = false;
  private busy = false;
  private dirty = false;
  private stopped = false;

  constructor(
    private readonly client: Pick<KernelClient, 'request' | 'onEvents'>,
    private readonly schedule: (review: ApprovalReview) => Promise<void>,
    private readonly wake: (result: ApprovalDecisionResult) => Promise<void>,
  ) {
    this.unsubscribe = client.onEvents(() => this.pump());
    void this.client
      .request<boolean>('control.approvalReviewerEnabled')
      .then((enabled) => {
        if (enabled) this.start();
      })
      .catch(() => {});
  }

  start(): void {
    this.enabled = true;
    this.pump();
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe();
  }

  private pump(): void {
    if (!this.enabled || this.stopped) return;
    if (this.busy) {
      this.dirty = true;
      return;
    }
    this.busy = true;
    void this.scan()
      .catch(() => {})
      .finally(() => {
        this.busy = false;
        if (!this.dirty) return;
        this.dirty = false;
        this.pump();
      });
  }

  private async scan(): Promise<void> {
    const states = await this.client.request<
      { review: ApprovalReview; decision: ApprovalDecisionResult | null }[]
    >('control.approvalReviewerTick');
    if (this.stopped) return;
    for (const { review, decision } of states) {
      if (decision) await this.wake(decision);
      else await this.schedule(review);
    }
  }
}
