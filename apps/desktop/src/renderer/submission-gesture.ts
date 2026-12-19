/** The rendered action, not whichever action happens to occupy the button after an ACK. */
export interface SubmissionActionIdentity {
  taskId: string;
  pendingSubmissionId: string | null;
}
export function sameSubmissionAction(a: SubmissionActionIdentity, b: SubmissionActionIdentity) {
  return a.taskId === b.taskId && a.pendingSubmissionId === b.pendingSubmissionId;
}
/** Enter acts on the visible draft. A different frozen request needs an explicit retry. */
export function needsExplicitRetry(message: string, pendingText?: string, hasNewFiles = false) {
  return pendingText !== undefined && (hasNewFiles || pendingText !== message.trim());
}
export class SubmissionGesture {
  private pointer: { id: number; identity: SubmissionActionIdentity } | null = null;
  private space: SubmissionActionIdentity | null = null;
  private prepared: SubmissionActionIdentity | null = null;
  private cancelledClick = false;
  beginPointer(id: number, identity: SubmissionActionIdentity) {
    this.pointer = { id, identity: { ...identity } };
    this.space = null;
    this.prepared = null;
    this.cancelledClick = false;
  }
  beginKeyboard(identity: SubmissionActionIdentity) {
    this.pointer = null;
    this.space = null;
    this.prepared = null;
    this.cancelledClick = false;
    return { ...identity };
  }
  beginSpace(identity: SubmissionActionIdentity) {
    this.space = this.beginKeyboard(identity);
  }
  takeSpace() {
    const identity = this.space;
    this.space = null;
    return identity;
  }
  cancelPointer(id: number) {
    if (this.pointer?.id === id) this.cancel();
  }
  cancel() {
    if (this.pointer || this.space || this.prepared) this.cancelledClick = true;
    this.pointer = null;
    this.space = null;
    this.prepared = null;
  }
  click(rendered: SubmissionActionIdentity, pointerDerived: boolean) {
    const pointer = this.pointer;
    this.pointer = null;
    this.space = null;
    if (this.cancelledClick) {
      this.cancelledClick = false;
      return null;
    }
    if (pointer) return pointer.identity;
    // A cancelled/unknown physical press is never reinterpreted as a fresh AT click.
    return pointerDerived ? null : { ...rendered };
  }
  prepare(identity: SubmissionActionIdentity) {
    this.prepared = { ...identity };
  }
  clearPrepared() {
    this.prepared = null;
  }
  submit(rendered: SubmissionActionIdentity, current: SubmissionActionIdentity) {
    const identity = this.prepared ?? rendered;
    this.prepared = null;
    return sameSubmissionAction(identity, current) ? { ...identity } : null;
  }
}
