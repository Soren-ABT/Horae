import { describe, expect, it } from 'vitest';
import {
  SubmissionGesture,
  needsExplicitRetry,
  type SubmissionActionIdentity,
} from '../apps/desktop/src/renderer/submission-gesture.js';

const retry: SubmissionActionIdentity = { taskId: 'task', pendingSubmissionId: 'old-submission' };
const fresh: SubmissionActionIdentity = { taskId: 'task', pendingSubmissionId: null };
describe('composer action identity across asynchronous receipt restoration', () => {
  it('reserves edited drafts and newer attachments for the next send on Enter', () => {
    expect(needsExplicitRetry('draft', undefined, true)).toBe(false);
    expect(needsExplicitRetry('draft \n', 'draft')).toBe(false);
    expect(needsExplicitRetry('later', 'earlier')).toBe(true);
    expect(needsExplicitRetry('', 'earlier')).toBe(true);
    expect(needsExplicitRetry('', '', true)).toBe(true);
    expect(needsExplicitRetry('question', 'question', true)).toBe(true);
  });
  it('does not turn a retry pointer press into a fresh send when the real receipt clears pending before mouseup', () => {
    const gesture = new SubmissionGesture();
    gesture.beginPointer(1, retry);
    const action = gesture.click(fresh, true);
    expect(action).toEqual(retry);
    gesture.prepare(action!);
    expect(gesture.submit(fresh, fresh)).toBeNull();
  });
  it('uses the rendered retry identity even when its ref was already cleared before React commits the new label', () => {
    const gesture = new SubmissionGesture();
    gesture.beginPointer(1, retry);
    gesture.prepare(gesture.click(retry, true)!);
    expect(gesture.submit(retry, fresh)).toBeNull();
  });
  it('retries only the original identity when a different pending submission replaces it', () => {
    const gesture = new SubmissionGesture();
    gesture.beginPointer(1, retry);
    gesture.prepare(gesture.click(retry, true)!);
    expect(gesture.submit(retry, { ...retry, pendingSubmissionId: 'other-submission' })).toBeNull();
  });
  it('keeps a matching retry exact instead of using the next draft or its empty pending state', () => {
    const gesture = new SubmissionGesture();
    gesture.beginPointer(1, retry);
    gesture.prepare(gesture.click(fresh, true)!);
    expect(gesture.submit(fresh, retry)).toEqual(retry);
  });
  it('holds Space intent until keyup and cannot send the next draft after an ACK', () => {
    const gesture = new SubmissionGesture();
    gesture.beginSpace(retry);
    const action = gesture.takeSpace();
    expect(action).toEqual(retry);
    gesture.prepare(action!);
    expect(gesture.submit(fresh, fresh)).toBeNull();
    expect(gesture.takeSpace()).toBeNull();
  });
  it('binds Enter/requestSubmit to its rendered action at the actual form boundary', () => {
    const gesture = new SubmissionGesture();
    gesture.prepare(gesture.beginKeyboard(retry));
    expect(gesture.submit(fresh, fresh)).toBeNull();
    expect(gesture.submit(retry, fresh)).toBeNull();
  });
  it('also rejects a bare form requestSubmit from a stale rendered retry action', () => {
    expect(new SubmissionGesture().submit(retry, fresh)).toBeNull();
  });
  it.each(['pointer cancel', 'pointer leave', 'blur or Escape'])(
    'cancels %s without reinterpreting its click as an AT fresh action',
    (reason) => {
      const gesture = new SubmissionGesture();
      gesture.beginPointer(1, retry);
      if (reason === 'blur or Escape') gesture.cancel();
      else gesture.cancelPointer(1);
      expect(gesture.click(fresh, false)).toBeNull();
      gesture.beginPointer(2, fresh);
      gesture.prepare(gesture.click(fresh, true)!);
      expect(gesture.submit(fresh, fresh)).toEqual(fresh);
    },
  );
  it('does not activate a cancelled Space release and allows a genuinely new keyboard action', () => {
    const gesture = new SubmissionGesture();
    gesture.beginSpace(retry);
    gesture.cancel();
    expect(gesture.takeSpace()).toBeNull();
    expect(gesture.click(fresh, false)).toBeNull();
    gesture.prepare(gesture.beginKeyboard(fresh));
    expect(gesture.submit(fresh, fresh)).toEqual(fresh);
  });
  it('allows AT/programmatic clicks with no preceding cancelled physical gesture', () => {
    const gesture = new SubmissionGesture();
    gesture.prepare(gesture.click(retry, false)!);
    expect(gesture.submit(retry, retry)).toEqual(retry);
    expect(gesture.click(fresh, true)).toBeNull();
  });
  it('does not carry an action across a task change and copies its identity before a caller mutates it', () => {
    const gesture = new SubmissionGesture(),
      identity = { ...retry };
    gesture.beginPointer(1, identity);
    identity.pendingSubmissionId = null;
    const action = gesture.click(fresh, true);
    expect(action).toEqual(retry);
    gesture.prepare(action!);
    expect(gesture.submit(retry, { ...retry, taskId: 'other-task' })).toBeNull();
  });
  it('does not cancel the primary press for another pointer and does not reuse a prepared submit token', () => {
    const gesture = new SubmissionGesture();
    gesture.beginPointer(1, retry);
    gesture.cancelPointer(2);
    gesture.prepare(gesture.click(fresh, true)!);
    expect(gesture.submit(fresh, retry)).toEqual(retry);
    expect(gesture.submit(fresh, retry)).toBeNull();
  });
});
