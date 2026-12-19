import { t } from './i18n.js';
import { useEffect, useState } from 'react';
import {
  TASK_PLAN_LIMITS,
  type ApplyTaskPlanInput,
  type TaskPlan,
} from '../../../../packages/contracts/src/task-plan.js';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import { PanelReadOwner } from './panel-read-owner.js';

type PlanAction =
  | { action: 'EDIT'; summary: string; items: string[] }
  | { action: 'APPROVE' | 'CLOSE' }
  | { action: 'START'; maxSteps: number }
  | { action: 'SET_ITEM'; itemId: string; status: 'TODO' | 'DONE' };

const label: Record<TaskPlan['state'], string> = {
  DRAFT: '计划中 · 只读工具',
  APPROVED: '已批准 · 等待执行',
  EXECUTING: '已批准 · 可重新执行',
  CLOSED: '已退出计划模式',
};

function TaskPlanEditor({
  plan,
  busy,
  save,
}: {
  plan: TaskPlan | null;
  busy: boolean;
  save: (summary: string, items: string[]) => void;
}) {
  const [summary, setSummary] = useState(plan?.summary ?? '');
  const [text, setText] = useState(plan?.items.map((item) => item.text).join('\n') ?? '');
  const items = text
    .split(/\r?\n/u)
    .map((item) => item.trim())
    .filter(Boolean);
  const valid =
    items.length > 0 &&
    items.length <= TASK_PLAN_LIMITS.items &&
    items.every((item) => item.length <= TASK_PLAN_LIMITS.itemText);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (valid && !busy) save(summary, items);
      }}
    >
      <label>
        {t('计划说明（可选）')}
        <textarea
          value={summary}
          maxLength={TASK_PLAN_LIMITS.summary}
          onChange={(event) => setSummary(event.target.value)}
        />
      </label>
      <label>
        {t('待办事项（每行一项）')}
        <textarea value={text} rows={4} onChange={(event) => setText(event.target.value)} />
      </label>
      {items.length > 0 && !valid && (
        <p role="alert">
          {t('最多 {max} 项，每项最多 {limit} 字符。', {
            max: TASK_PLAN_LIMITS.items,
            limit: TASK_PLAN_LIMITS.itemText,
          })}
        </p>
      )}
      <button className="primary-button" type="submit" disabled={busy || !valid}>
        {t('保存计划')}
      </button>
    </form>
  );
}

function useTaskPlan(taskId: string, open: boolean) {
  const [plan, setPlan] = useState<TaskPlan | null | undefined>(undefined);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open) return;
    const owner = new PanelReadOwner<TaskPlan | null>();
    const refresh = () =>
      void owner.select(
        taskId,
        () => window.horae.getTaskPlan({ taskId }),
        (value) =>
          setPlan((current) =>
            current && current.version > (value?.version ?? 0) ? current : value,
          ),
        (failure) => setError(failure instanceof Error ? failure.message : t('无法读取计划。')),
      );
    const dispose = window.horae.onChange(refresh);
    refresh();
    return () => {
      dispose();
      owner.dispose();
    };
  }, [open, taskId]);
  return { plan, setPlan, error, setError };
}

export function TaskPlanPanel({ task, steps }: { task: UserTaskView; steps: string }) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const current = task.view.task;
  const { plan, setPlan, error, setError } = useTaskPlan(current.id, open);
  const terminal = current.status === 'CANCELLED' || current.status === 'ACCEPTED';
  const idle = !task.run || task.run.state === 'STOPPED';
  const stale =
    plan &&
    (plan.inputVersion !== current.inputVersion ||
      plan.contractVersion !== current.contractVersion ||
      plan.authorizationVersion !== current.authorizationVersion);
  const maxSteps = Number(steps);
  const executing =
    plan?.state === 'EXECUTING' && task.run?.id === plan.runId && task.run.state !== 'STOPPED';
  const validSteps = Number.isInteger(maxSteps) && maxSteps >= 1 && maxSteps <= 200;
  const apply = async (action: PlanAction) => {
    if (busy || (action.action !== 'EDIT' && !plan)) return;
    const ref = {
      taskId: current.id,
      expectedVersion: plan?.version ?? 0,
      expectedInputVersion: current.inputVersion,
      expectedContractVersion: current.contractVersion,
      expectedAuthorizationVersion: current.authorizationVersion,
    };
    const input: ApplyTaskPlanInput =
      action.action === 'EDIT'
        ? { ...ref, ...action }
        : { ...ref, expectedRevision: plan!.revision, ...action };
    setBusy(true);
    setError('');
    try {
      setPlan(await window.horae.applyTaskPlan(input));
      setEditing(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('无法保存计划。'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <details className="panel-section" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{t('计划与待办')}</summary>
      {error && <p role="alert">{error}</p>}
      {open && plan === undefined && !error && <p role="status">{t('正在读取计划…')}</p>}
      {plan === null && <p>{t('保存计划后，批准执行前只开放只读工具。')}</p>}
      {plan && (
        <>
          <p>
            {t('第 {revision} 版', { revision: plan.revision })} ·{' '}
            {executing ? t('执行中') : t(label[plan.state])}
          </p>
          {stale && plan.state !== 'CLOSED' && (
            <p>{t('任务内容或权限已更新，请编辑计划后重新批准。')}</p>
          )}
          {plan.summary && <p>{plan.summary}</p>}
          <ul>
            {plan.items.map((item) => (
              <li key={item.id}>
                <label>
                  <input
                    type="checkbox"
                    checked={item.status === 'DONE'}
                    disabled={busy || terminal || !!stale || plan.state === 'CLOSED'}
                    onChange={(event) =>
                      void apply({
                        action: 'SET_ITEM',
                        itemId: item.id,
                        status: event.target.checked ? 'DONE' : 'TODO',
                      })
                    }
                  />
                  {item.text}
                </label>
              </li>
            ))}
          </ul>
        </>
      )}
      {!terminal && idle && (plan === null || editing) && (
        <TaskPlanEditor
          plan={plan ?? null}
          busy={busy}
          save={(summary, items) => void apply({ action: 'EDIT', summary, items })}
        />
      )}
      {!terminal && idle && plan && !editing && (
        <div>
          <button
            className="text-button"
            type="button"
            disabled={busy}
            onClick={() => setEditing(true)}
          >
            {t('编辑计划')}
          </button>
          {!stale && plan.state === 'DRAFT' && (
            <button
              className="primary-button"
              type="button"
              disabled={busy}
              onClick={() => void apply({ action: 'APPROVE' })}
            >
              {t('批准计划')}
            </button>
          )}
          {!stale && (plan.state === 'APPROVED' || plan.state === 'EXECUTING') && (
            <button
              className="primary-button"
              type="button"
              disabled={busy || !validSteps}
              onClick={() => void apply({ action: 'START', maxSteps })}
            >
              {t('执行计划')}
            </button>
          )}
          {plan.state !== 'CLOSED' && (
            <button
              className="text-button"
              type="button"
              disabled={busy}
              onClick={() => void apply({ action: 'CLOSE' })}
            >
              {t('退出计划模式')}
            </button>
          )}
        </div>
      )}
    </details>
  );
}
