import { useEffect, useRef } from 'react';
import { t } from './i18n.js';
import type { UserInboxPage } from '../../../../packages/contracts/src/user-task.js';
import type { DesktopApi } from '../shared/types.js';
import type { UserWorkspaceController } from './user-workspace.js';
import { PanelReadOwner } from './panel-read-owner.js';
import { workspaceTaskReadKey } from './workspace-read-scope.js';
type Ports = Pick<
  UserWorkspaceController,
  | 'pendingSubmission'
  | 'isPending'
  | 'submissionReceipt'
  | 'view'
  | 'receiveSubmission'
  | 'setSubmissionError'
  | 'attachments'
  | 'inboxAfter'
  | 'setInbox'
  | 'setInboxError'
>;
type Submission = Awaited<ReturnType<DesktopApi['getUserSubmission']>>;
export function useWorkspaceSubmissionReads(ports: Ports): void {
  const latest = useRef(ports);
  latest.current = ports;
  const receipts = useRef<PanelReadOwner<Submission> | null>(null);
  const inbox = useRef<PanelReadOwner<UserInboxPage> | null>(null);
  const scope = workspaceTaskReadKey(ports.view.task);
  const submitting = ports.isPending('submit-user');
  const receiptKey = () => {
    const p = latest.current;
    const id = p.pendingSubmission?.submissionId ?? p.submissionReceipt?.submissionId;
    return id ? JSON.stringify([workspaceTaskReadKey(p.view.task), id]) : null;
  };
  useEffect(() => {
    const receiptOwner = new PanelReadOwner<Submission>();
    const inboxOwner = new PanelReadOwner<UserInboxPage>();
    receipts.current = receiptOwner;
    inbox.current = inboxOwner;
    return () => {
      receiptOwner.dispose();
      inboxOwner.dispose();
      if (receipts.current === receiptOwner) receipts.current = null;
      if (inbox.current === inboxOwner) inbox.current = null;
    };
  }, [scope]);
  useEffect(() => {
    const owner = receipts.current,
      key = receiptKey();
    if (!owner) return;
    const submissionId =
      ports.pendingSubmission?.submissionId ?? ports.submissionReceipt?.submissionId;
    if (!key || !submissionId) {
      owner.clear();
      return;
    }
    const current = () => receipts.current === owner && receiptKey() === key;
    // Reconnect first observes the durable receipt. It never resends, applies
    // queued input, or starts a model just because this component mounted.
    void owner.select(
      key,
      async () => {
        if (!current()) throw new Error('WORKSPACE_READ_SCOPE_CHANGED');
        return window.horae.getUserSubmission({
          taskId: latest.current.view.task.id,
          submissionId,
        });
      },
      (result) => {
        if (current() && result)
          latest.current.receiveSubmission(
            result.receipt,
            latest.current.pendingSubmission ?? undefined,
          );
      },
      (error) => {
        if (current())
          latest.current.setSubmissionError(
            t('暂时无法核对回执。{reason}', {
              reason: error instanceof Error ? error.message : String(error),
            }),
          );
      },
    );
  }, [
    scope,
    ports.view.task.revision,
    ports.pendingSubmission?.submissionId,
    ports.submissionReceipt?.submissionId,
    // A remounted workspace may have observed no receipt just before the old
    // instance's in-flight request settled, even without a task revision.
    submitting,
  ]);
  useEffect(() => {
    // A crash may happen after persisting the submission but before transferring
    // the composer selection. Reconcile that local transfer without resending.
    if (ports.pendingSubmission?.attachments)
      ports.attachments.consume(ports.pendingSubmission.attachments);
  }, [ports.pendingSubmission?.submissionId]);
  useEffect(() => {
    const owner = inbox.current;
    if (!owner) return;
    const key = JSON.stringify([scope, ports.inboxAfter]);
    const current = () =>
      inbox.current === owner &&
      key ===
        JSON.stringify([workspaceTaskReadKey(latest.current.view.task), latest.current.inboxAfter]);
    void owner.select(
      key,
      async () => {
        if (!current()) throw new Error('WORKSPACE_READ_SCOPE_CHANGED');
        return window.horae.getUserInbox({
          taskId: latest.current.view.task.id,
          afterSequence: latest.current.inboxAfter,
          limit: 20,
        });
      },
      (result) => {
        if (!current()) return;
        latest.current.setInbox(result);
        latest.current.setInboxError('');
        const pending = latest.current.pendingSubmission;
        if (pending) {
          const match = result.items.find(
            (item) => item.submissionId === pending.submissionId && item.taskId === pending.taskId,
          );
          if (match) latest.current.receiveSubmission(match, pending);
        }
      },
      (error) => {
        if (current())
          latest.current.setInboxError(error instanceof Error ? error.message : String(error));
      },
    );
  }, [
    scope,
    ports.view.task.revision,
    ports.inboxAfter,
    ports.submissionReceipt?.submissionId,
    ports.submissionReceipt?.status,
  ]);
}
