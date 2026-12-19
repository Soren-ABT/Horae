import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it } from 'vitest';
import { branchFixture } from './helpers/backend-branches.js';
import { reasoningRequestActivity } from '../packages/kernel/src/reasoning-request-activity.js';
import { ReasoningRequestActivity } from '../apps/desktop/src/renderer/features/chat/reasoning-request-activity.js';
import { CurrentReasoningStatus } from '../apps/desktop/src/renderer/workspace-messages-view.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';

let f: ReturnType<typeof branchFixture> | undefined;
afterEach(() => {
  f?.artifacts.close();
  f?.close();
  f = undefined;
});
it('joins the request, admission, bound trigger and unit, even after the unit stopped', () => {
  f = branchFixture();
  const { store, taskId } = f;
  const hash = 'b'.repeat(64);
  const message = {
    taskId,
    id: 'message',
    operationId: 'op',
    turnId: 'turn',
    inputVersion: 1,
    contractVersion: 1,
    role: 'assistant',
    kind: 'request_reasoning',
    artifactHash: 'c'.repeat(64),
    sequence: 7,
  } as UserTaskView['messages'][number];
  const turn = {
    taskId,
    id: 'turn',
    runId: 'run',
    operationId: 'op',
    inputVersion: 1,
    contractVersion: 1,
    status: 'SETTLED',
    proposalKind: 'request_reasoning',
    responseArtifactHash: hash,
  };
  const trigger = {
    id: 'trigger',
    taskId,
    runId: 'run',
    workUnitId: 'unit',
    sourceTurnIds: ['turn'],
    sourceArtifactHashes: [hash],
  };
  const unit = {
    workUnitId: 'unit',
    taskId,
    sourceRunId: 'run',
    origin: 'AUTO',
    autoTriggerId: 'trigger',
    consumer: { scopeId: 'root' },
    state: 'FAILED',
    dialogue: {},
  };
  store.putRecord('user-turn', turn.id, turn);
  const read = () => reasoningRequestActivity(store, message);
  expect(read()).toBeUndefined();
  const admit = (started: boolean) =>
    store.appendEvent({
      taskId,
      type: 'RootReasoningRequested',
      payload: { turnId: 'turn', started, workUnitId: started ? 'unit' : null, reason: 'test' },
    });
  admit(false);
  expect(read()).toEqual({ admitted: false });
  admit(true);
  expect(read()).toBeUndefined();
  store.putRecord('reasoning-work-unit', unit.workUnitId, unit);
  store.putRecord('reasoning-auto-trigger', trigger.id, {
    ...trigger,
    sourceArtifactHashes: ['d'.repeat(64)],
  });
  expect(read()).toBeUndefined();
  store.putRecord('reasoning-auto-trigger', trigger.id, trigger);
  const activity = read();
  expect(activity).toEqual({
    admitted: true,
    workUnitId: 'unit',
    state: 'FAILED',
    bilateral: true,
    hasReport: false,
  });
  expect(reasoningRequestActivity(store, { ...message, kind: 'answer' })).toBeUndefined();
  const html = renderToStaticMarkup(
    createElement(ReasoningRequestActivity, {
      item: { ...message, reasoningRequestActivity: activity },
      highlighted: false,
      openUnit() {},
      openOriginal() {},
    }),
  );
  expect(html).toContain('已停止，未生成报告');
  expect(html).not.toContain('请求原文');
  expect(html).not.toContain('chat-message-actions');
  const footer = renderToStaticMarkup(
    createElement(CurrentReasoningStatus, {
      page: { hasMore: false, messages: [{ ...message, reasoningRequestActivity: activity }] },
      reasoning: { current: { unit }, select() {} },
      openPanel() {},
    } as never),
  );
  expect(footer).toBe('');
});
