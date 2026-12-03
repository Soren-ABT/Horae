import type { ApprovalRequest } from '../../../packages/contracts/src/approval.js';
import type { UserRunRecord } from '../../../packages/contracts/src/user-task.js';
import type { DesktopController } from '../../../packages/control/src/index.js';
import type { AcpTransport } from './acp-transport.js';

type Control = Pick<DesktopController, 'getUserApprovals' | 'decideUserApproval'>;
type Answer = 'APPROVE' | 'DENY' | null;
interface Prompt {
  approval: ApprovalRequest;
  controller: AbortController;
  answer?: Answer;
  submitted?: boolean;
}

function permissionAnswer(value: unknown): Answer {
  if (!value || typeof value !== 'object' || !('outcome' in value)) return null;
  const outcome = value.outcome;
  if (
    !outcome ||
    typeof outcome !== 'object' ||
    !('outcome' in outcome) ||
    outcome.outcome !== 'selected' ||
    !('optionId' in outcome)
  )
    return null;
  if (outcome.optionId === 'allow-once') return 'APPROVE';
  if (outcome.optionId === 'reject-once') return 'DENY';
  return null;
}

/** Only permissions recorded by the actor for the connected prompt can be decided here. */
export class AcpApprovals {
  private pending: Prompt | undefined;

  constructor(
    private readonly peer: Pick<AcpTransport, 'request'>,
    private readonly control: Control,
    private readonly taskId: string,
  ) {}

  async refresh(run: UserRunRecord, cancel: AbortSignal, connection: AbortSignal): Promise<void> {
    if (!['WAITING_APPROVAL', 'APPROVAL_REQUIRED'].includes(run.reason ?? '')) {
      this.close();
      return;
    }
    const current = await this.firstPending(run.id);
    if (cancel.aborted || connection.aborted || !current) {
      this.close();
      return;
    }
    const prompt = this.pending;
    if (prompt?.approval.id !== current.id) {
      this.close();
      this.ask(current, AbortSignal.any([cancel, connection]));
      return;
    }
    if (!prompt.answer || prompt.submitted) return;
    const input = {
      taskId: this.taskId,
      approvalId: current.id,
      expectedPolicyRevision: current.policyRevision,
      decision: prompt.answer,
      reason: 'ACP client',
    };
    try {
      await this.control.decideUserApproval(input);
    } catch (error) {
      if ((await this.firstPending(run.id))?.id === current.id) throw error;
    }
    prompt.submitted = true;
  }

  close(): void {
    this.pending?.controller.abort();
    this.pending = undefined;
  }

  private async firstPending(runId: string): Promise<ApprovalRequest | undefined> {
    let afterSequence = 0;
    for (;;) {
      const page = await this.control.getUserApprovals({
        taskId: this.taskId,
        afterSequence,
        limit: 50,
      });
      if (!page.pendingCount) return;
      const candidate = page.requests.find(
        (item) => item.status === 'PENDING' && item.descriptor.runId === runId,
      );
      if (candidate) return candidate;
      if (
        !page.hasMore ||
        page.nextAfterSequence === null ||
        page.nextAfterSequence <= afterSequence
      )
        return;
      afterSequence = page.nextAfterSequence;
    }
  }

  private ask(approval: ApprovalRequest, signal: AbortSignal): void {
    const prompt: Prompt = { approval, controller: new AbortController() };
    this.pending = prompt;
    const { call } = approval.descriptor;
    const kind =
      call.name === 'workspace.edit' ? 'edit' : call.name === 'workspace.run' ? 'execute' : 'other';
    void this.peer
      .request(
        'session/request_permission',
        {
          sessionId: this.taskId,
          toolCall: {
            toolCallId: approval.id,
            title: call.name,
            kind,
            status: 'pending',
            rawInput: call,
          },
          options: [
            { optionId: 'allow-once', name: 'Allow this action once', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject this action', kind: 'reject_once' },
          ],
        },
        AbortSignal.any([signal, prompt.controller.signal]),
      )
      .then(
        (reply) => {
          prompt.answer = permissionAnswer(reply);
        },
        () => {
          prompt.answer = null;
        },
      );
  }
}
