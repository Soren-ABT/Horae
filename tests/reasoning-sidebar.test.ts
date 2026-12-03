import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ReasoningDetails } from '../apps/desktop/src/renderer/reasoning-ui.js';
import {
  CurrentReasoningStatus,
  TranscriptReply,
} from '../apps/desktop/src/renderer/workspace-messages-view.js';
import { reportReturnState } from '../apps/desktop/src/renderer/message-navigation.js';
import {
  canResumeReportRun,
  dialogueDelivery,
  discussionProgressLabel,
} from '../apps/desktop/src/renderer/reasoning-sidebar-model.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';
import {
  reasoningSidebarFixture,
  sidebarDraftDetail,
  sidebarPendingArgument,
  sidebarRevisedArgument,
  sidebarSupplement,
  type SidebarFixtureState,
} from './fixtures/reasoning-sidebar.js';

function render(state: SidebarFixtureState) {
  return renderToStaticMarkup(
    createElement(ReasoningDetails, {
      data: reasoningSidebarFixture(state),
      busy: false,
      onArtifact: () => {},
      onMutate: () => {},
    }),
  );
}

it('returns only to the work unit and report version that projected the located message', () => {
  const view = reasoningSidebarFixture('report');
  const source = {
    kind: 'MESSAGE' as const,
    taskId: view.unit.taskId,
    messageId: 'answer-one',
    sequence: 8,
    artifactHash: 'a'.repeat(64),
  };
  const origin = {
    source,
    reportWorkUnitId: view.unit.workUnitId,
    reportArtifactHash: view.unit.dialogue!.reportArtifactHash!,
  };
  expect(reportReturnState(view, origin)).toBe('unavailable');
  const delivered = { ...view, deliveredAnswer: source };
  expect(reportReturnState(delivered, origin)).toBe('ready');
  expect(reportReturnState(delivered, { ...origin, reportWorkUnitId: 'other-report' })).toBe(
    'opening',
  );
  expect(
    reportReturnState(delivered, { ...origin, source: { ...source, taskId: 'another-task' } }),
  ).toBe('opening');
  expect(reportReturnState(delivered, { ...origin, reportArtifactHash: 'c'.repeat(64) })).toBe(
    'unavailable',
  );
  expect(
    reportReturnState(delivered, {
      ...origin,
      source: { ...source, artifactHash: 'b'.repeat(64) },
    }),
  ).toBe('unavailable');
});

describe('bilateral reasoning sidebar', () => {
  it('shows only the manual report card while its exact parent turn is the only one waiting', () => {
    const current = reasoningSidebarFixture('report');
    const { unit } = current;
    unit.origin = 'MANUAL';
    unit.sourceRunId = 'report-run';
    const run = {
      id: unit.sourceRunId,
      taskId: unit.taskId,
      state: 'ACTIVE' as const,
      reason: 'REASONING_REPORT_USE_REQUIRED',
    };
    Object.assign(current.run!, run);
    const dialogue = unit.dialogue!;
    delete dialogue.deliveredTurnId;
    dialogue.directed = {
      topicVersion: 1,
      inputStart: 0,
      decisions: [],
      invalidated: [],
      issuedTurnId: 'retry',
    };
    const turn = {
      id: 'retry',
      taskId: unit.taskId,
      runId: run.id,
      ordinal: 10,
      dialogueReportWorkUnitId: unit.workUnitId,
      status: 'DISPATCHED',
    };
    const page = { messagePage: { latest: true }, messages: [], hasMore: false };
    const props = {
      task: { view: { task: { id: unit.taskId } }, turns: [turn] },
      page,
      run,
      active: true,
      reasoning: { current, select() {} },
      approvals: { view: null },
      openPanel() {},
    };
    const renderReply = (streaming = false) =>
      renderToStaticMarkup(
        createElement(TranscriptReply, { ...props, streaming } as unknown as ComponentProps<
          typeof TranscriptReply
        >),
      );
    const waiting = '正在等待首段回复';
    expect(renderToStaticMarkup(createElement(CurrentReasoningStatus, props))).toContain(
      '主对话正在重新核对报告',
    );
    expect(renderReply()).toBe('');
    expect(renderReply(true)).toContain('正在回答');
    turn.id = 'previous-attempt';
    expect(renderReply()).toContain(waiting);
    turn.id = 'retry';
    turn.dialogueReportWorkUnitId = 'other-report';
    expect(renderReply()).toContain(waiting);
    turn.dialogueReportWorkUnitId = unit.workUnitId;
    props.task.turns.push({ ...turn, id: 'ordinary', ordinal: 11, dialogueReportWorkUnitId: '' });
    expect(renderReply()).toContain(waiting);
    props.task.turns[1]!.status = 'SETTLED';
    expect(renderReply()).toContain(waiting);
    props.task.turns.pop();
    unit.origin = 'AUTO';
    expect(renderReply()).toContain(waiting);
    unit.origin = 'MANUAL';
    current.run!.id = 'previous-run';
    expect(renderReply()).toContain(waiting);
    current.run!.id = run.id;
    unit.taskId = 'different-task';
    expect(renderReply()).toContain(waiting);
    unit.taskId = turn.taskId;
    page.hasMore = true;
    expect(renderReply()).toContain(waiting);
    page.hasMore = false;
    current.deliveredAnswer = {
      kind: 'MESSAGE',
      taskId: unit.taskId,
      messageId: 'reply',
      sequence: 8,
      artifactHash: 'c'.repeat(64),
    };
    expect(renderReply()).toContain(waiting);
  });
  it('keeps the pending main-chat question readable at the public tail until its exact reply arrives', () => {
    const current = reasoningSidebarFixture('active');
    current.unit.origin = 'MANUAL';
    const renderCurrent = (hasMore = false) =>
      renderToStaticMarkup(
        createElement(CurrentReasoningStatus, {
          page: { messages: [], hasMore },
          reasoning: { current, select() {} },
          openPanel() {},
        }),
      );
    expect(renderCurrent()).toContain(
      `class="transcript-report-question">${current.unit.question}</span>`,
    );
    expect(renderCurrent()).toContain('双方互评');
    expect(renderCurrent(true)).toBe('');
    current.unit.state = 'PAUSED';
    current.unit.reason = 'REASONING_DIALOGUE_CORRECTION_LIMIT';
    expect(renderCurrent()).toContain('多次修正仍未完成本轮，讨论已暂停');
    expect(renderCurrent()).not.toContain('查看报告');
    for (const state of ['CANCELLED', 'FAILED'] as const) {
      current.unit.state = state;
      expect(renderCurrent()).not.toContain('data-pending-report-request');
      expect(renderCurrent()).toContain(state === 'CANCELLED' ? '已取消' : '已停止');
    }
    current.unit.state = 'ACTIVE';
    current.unit.origin = 'AUTO';
    expect(renderCurrent()).toContain('reasoning-question-preview');
    expect(renderCurrent()).not.toContain('transcript-report-question');
    current.unit.origin = 'MANUAL';
    current.deliveredAnswer = {
      kind: 'MESSAGE',
      taskId: current.unit.taskId,
      messageId: 'reply',
      sequence: 5,
      artifactHash: 'a'.repeat(64),
    };
    expect(renderCurrent()).toBe('');
  });
  it('distinguishes two published opening statements from a completed discussion round', () => {
    const data = reasoningSidebarFixture('active');
    const dialogue = data.unit.dialogue!;
    const draft = dialogue.rounds.find((round) => round.phase === 'DRAFT')!;
    dialogue.discussion = { maximumRounds: 2, results: [] };
    data.unit.state = 'PAUSED';
    data.unit.reason = 'REASONING_DIALOGUE_CORRECTION_LIMIT';
    expect(discussionProgressLabel(data.unit)).toBe('双方已发言，首轮尚未完成');
    const html = renderToStaticMarkup(
      createElement(ReasoningDetails, { data, busy: false, onArtifact() {}, onMutate() {} }),
    );
    expect(html).toContain('多次修正仍未完成本轮，讨论已暂停');
    delete draft.replies.B;
    expect(discussionProgressLabel(data.unit)).toBe('已完成 0 轮');
    dialogue.discussion.completedBeforeSupplement = 1;
    expect(discussionProgressLabel(data.unit)).toBe('已完成 1 轮');
  });
  it('shows the current phase and pair progress without exposing an unpaired reply', () => {
    const html = render('active');
    expect(html).toContain('aria-label="双助手推理"');
    expect(html).toContain('data-view="process"');
    expect(html).toContain('主对话等待推理结果');
    expect(html).toContain('双方互评');
    expect(html).toContain('1/2 已提交');
    expect(html).toContain('1 个调用在途');
    expect(html).toContain('data-speaker="A"');
    expect(html).toContain('data-speaker="B"');
    expect(html).toContain('aria-label="左侧答复"');
    expect(html).toContain('aria-label="右侧答复"');
    expect(html).not.toMatch(/助手 [AB]/);
    expect(html).toContain('展开讨论细节');
    expect(html).not.toContain('答复原件');
    expect(html).toContain(sidebarDraftDetail);
    expect(html).not.toContain('保留整数规划，作为小规模算例的参照。');
    expect(html).not.toContain(sidebarPendingArgument);
  });

  it('puts the missing premise and input together when intervention is required', () => {
    const html = render('waiting');
    expect(html).toContain('等待补充');
    expect(html).toContain('还缺 M03 的设备时间表。');
    expect(html).toContain('aria-label="补充这次推理需要的信息"');
  });

  it('renders the accepted supplement between the saved exchanges and the revised discussion', () => {
    const html = render('supplemented');
    const before = html.indexOf('如果先协调共享设备时段，可分别求可行解。');
    const supplement = html.indexOf(sidebarSupplement);
    const after = html.indexOf(sidebarRevisedArgument);
    expect(before).toBeGreaterThan(-1);
    expect(supplement).toBeGreaterThan(before);
    expect(after).toBeGreaterThan(supplement);
    expect(html).toContain('data-speaker="user" aria-label="你的补充"');
    expect(html).not.toContain('补充前提');
    expect(html).not.toContain('补充原件');
    expect(html).not.toContain(sidebarPendingArgument);
  });

  it('waits for the independent check and stored report before showing conclusions', () => {
    const html = render('verification');
    expect(html).toContain('正在独立复核');
    expect(html).toContain('能从资源表验证设备互斥吗？');
    expect(html).toContain('data-view="process"');
    expect(html).not.toContain('已交回');
    expect(html).not.toContain('主要结论');
  });

  it('opens the report by default and retains conditions, gaps and the recipient', () => {
    const html = render('report');
    expect(html).toContain('data-view="report"');
    expect(html).toContain('已交回主对话');
    expect(html).toContain('设备时段固定后可以分别寻找可行排程。');
    expect(html).toContain('固定共享设备时段');
    expect(html).toContain('当前材料还无法判定整体最优。');
    expect(html).toContain('尚未比较的观点');
    expect(html).toContain('展开答复');
    expect(html).not.toMatch(/助手 [AB]/);
    expect(html).not.toContain('答复原件');
  });

  it('keeps historical report material labelled when its source is stale', () => {
    const html = render('stale');
    expect(html).toContain('来源已变化');
    expect(html).toContain('data-view="report"');
    expect(html).not.toContain('已交回主对话');
  });

  it('distinguishes a shorter parent retry, a paused reply, and a recorded delivery', () => {
    const view = reasoningSidebarFixture('report');
    const dialogue = view.unit.dialogue!;
    delete dialogue.deliveredTurnId;
    dialogue.directed = {
      topicVersion: 1,
      inputStart: 0,
      decisions: [],
      invalidated: [],
      issuedTurnId: 'parent',
    };
    view.run!.reason = 'REASONING_REPORT_OUTPUT_RETRY';
    expect(dialogueDelivery(view)?.label).toBe('主对话正在重写较短答复');
    view.run!.state = 'PAUSED';
    view.run!.reason = 'REASONING_REPORT_OUTPUT_LIMIT';
    expect(dialogueDelivery(view)?.label).toBe('主对话答复再次超限，已暂停');
    dialogue.deliveredTurnId = 'parent';
    expect(dialogueDelivery(view)?.label).toBe('主对话答复再次超限，已暂停');
    dialogue.directed.use = {
      decision: 'USED',
      refs: [],
      reason: '采用结果',
      workUnitId: view.unit.workUnitId,
      reportArtifactHash: dialogue.reportArtifactHash!,
    };
    expect(dialogueDelivery(view)?.label).toBe('主对话已采用');
  });

  it('returns to the conversation without treating a later ordinary reply as formal delivery', () => {
    const data = reasoningSidebarFixture('report');
    const dialogue = data.unit.dialogue!;
    delete dialogue.deliveredTurnId;
    dialogue.directed = {
      topicVersion: 1,
      inputStart: 0,
      decisions: [],
      invalidated: [],
      issuedTurnId: 'unacknowledged',
    };
    data.run!.state = 'STOPPED';
    data.run!.reason = 'REASONING_REPORT_USE_REQUIRED';
    const show = (canResume: boolean) =>
      renderToStaticMarkup(
        createElement(ReasoningDetails, {
          data,
          busy: false,
          onMutate() {},
          onArtifact() {},
          onDeliveredAnswer() {},
          mainConversation: { canResume, open() {} },
        }),
      );
    expect(show(false)).toContain('本次运行已停止，报告尚无正式答复');
    data.run!.state = 'PAUSED';
    data.run!.reason = 'REASONING_REPORT_RECEIPT_LIMIT';
    expect(show(true)).toContain('重试后仍未确认采用报告，已暂停。可在主对话恢复任务');
    expect(show(false)).not.toContain('可在主对话恢复任务');
    data.unit.state = 'STALE';
    const historical = show(false);
    expect(historical).toContain('这份报告没有对应的主对话正式答复');
    expect(historical).toContain('返回主对话');
    expect(historical).not.toMatch(/查看主对话答复|继续运行|可在主对话恢复/);
    data.unit.consumer = { ...data.unit.consumer!, scopeId: 'worker' };
    expect(show(false)).not.toContain('返回主对话');
  });

  it('names the recorded historical use only for a matching published root answer', () => {
    const data = reasoningSidebarFixture('report');
    const { unit } = data;
    const dialogue = unit.dialogue!;
    unit.state = 'STALE';
    dialogue.directed = {
      topicVersion: 1,
      inputStart: 0,
      decisions: [],
      invalidated: [],
      issuedTurnId: dialogue.deliveredTurnId!,
      use: {
        workUnitId: unit.workUnitId,
        reportArtifactHash: dialogue.reportArtifactHash!,
        decision: 'USED',
        refs: [],
        reason: '采用这份报告',
      },
    };
    const use = dialogue.directed.use!;
    expect(dialogueDelivery(data)).toBeNull();
    const answer = {
      kind: 'MESSAGE' as const,
      taskId: unit.taskId,
      messageId: 'published-answer',
      sequence: 1,
      artifactHash: 'e'.repeat(64),
    };
    data.deliveredAnswer = answer;
    expect(dialogueDelivery(data)).toEqual({ label: '当时的答复已采用', tone: 'neutral' });
    const html = renderToStaticMarkup(
      createElement(ReasoningDetails, {
        data,
        busy: false,
        onMutate() {},
        onArtifact() {},
        onDeliveredAnswer() {},
      }),
    );
    expect(html).toContain('来源已变化');
    expect(html).toContain('当时的答复已采用');
    use.decision = 'SET_ASIDE';
    expect(dialogueDelivery(data)?.label).toBe('当时的答复已搁置');
    use.decision = 'QUALIFIED';
    expect(dialogueDelivery(data)?.label).toBe('当时的答复已限定采用');
    use.stageUse = { offerTurnId: 'offer', scope: 'UNRESOLVED', reservationRefs: [] };
    expect(dialogueDelivery(data)?.label).toBe('当时的答复已保留未决项');
    use.partialInputIds = ['excerpt'];
    expect(dialogueDelivery(data)?.label).toBe('当时的答复已按节选作答');
    data.deliveredAnswer = { ...answer, taskId: 'another-task' };
    expect(dialogueDelivery(data)).toBeNull();
    data.deliveredAnswer = answer;
    const otherUnit = {
      ...unit,
      workUnitId: 'other-unit',
      dialogue: {
        ...dialogue,
        directed: { ...dialogue.directed, use: { ...use, workUnitId: 'other-unit' } },
      },
    };
    expect(dialogueDelivery(data, otherUnit)).toBeNull();
    use.reportArtifactHash = 'f'.repeat(64);
    expect(dialogueDelivery(data)?.label).not.toContain('当时的答复');
  });

  it('only offers resume for the same current run and an authorized parent task', () => {
    const unit = reasoningSidebarFixture('report').unit;
    unit.sourceRunId = 'original';
    const task = {
      run: { id: 'original', state: 'PAUSED' },
      allowedActions: { resume: true },
    } as UserTaskView;
    expect(canResumeReportRun(unit, task)).toBe(true);
    expect(canResumeReportRun(unit, { ...task, run: { ...task.run!, id: 'later' } })).toBe(false);
    expect(
      canResumeReportRun(unit, {
        ...task,
        allowedActions: { ...task.allowedActions, resume: false },
      }),
    ).toBe(false);
    expect(canResumeReportRun({ ...unit, state: 'STALE' }, task)).toBe(false);
  });

  it('explains a budget stop only for the undelivered report’s own run', () => {
    const data = reasoningSidebarFixture('report');
    const { unit } = data;
    const dialogue = unit.dialogue!;
    const run = data.run!;
    unit.sourceRunId = run.id = 'report-run';
    dialogue.directed = {
      topicVersion: 1,
      inputStart: 0,
      decisions: [],
      invalidated: [],
      issuedTurnId: 'report-turn',
    };
    delete dialogue.deliveredTurnId;
    run.state = 'STOPPED';
    run.reason = 'BUDGET_EXHAUSTED';
    data.view.task.budgetUnit = 'modelCalls';
    const html = renderToStaticMarkup(
      createElement(ReasoningDetails, {
        data,
        busy: false,
        onArtifact() {},
        onMutate() {},
        onDeliveredAnswer() {},
        mainConversation: { canResume: true, open() {} },
      }),
    );
    expect(html).toContain('任务剩余模型调用次数不足，主对话已停止，报告尚无正式答复');
    expect(html).toContain('返回主对话');
    expect(html).not.toMatch(/查看主对话答复|可在主对话恢复|>恢复</);
    data.view.task.budgetUnit = 'microUSD';
    expect(dialogueDelivery(data)?.label).toContain('任务剩余预算不足');
    run.id = 'other-run';
    expect(dialogueDelivery(data)?.label).toBe('报告已保存，尚无主对话答复');
    run.id = unit.sourceRunId;
    run.reason = 'USER_CANCELLED';
    expect(dialogueDelivery(data)?.label).toBe('主对话本次运行已停止，报告尚无正式答复');
    run.reason = 'BUDGET_EXHAUSTED';
    dialogue.deliveredTurnId = dialogue.directed.issuedTurnId;
    dialogue.directed.use = {
      workUnitId: unit.workUnitId,
      reportArtifactHash: dialogue.reportArtifactHash!,
      decision: 'USED',
      reason: '采用结果',
      refs: [],
    };
    expect(dialogueDelivery(data)?.label).toBe('主对话已采用');
  });
});
