import { t } from './i18n.js';
import { useCallback, useId, useRef, useState, type FormEvent } from 'react';
import { MAX_BUDGET_UNITS } from '../../../../packages/contracts/src/limits.js';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import { Dialog } from './design/primitives.js';
import { clearPendingFork, readPendingFork, savePendingFork } from './draft-storage.js';
import { forkRefusal, newForkRequest, type ForkConversation } from './workspace-branch.js';

export function WorkspaceForkDialog({
  task,
  throughSequence,
  forkConversation,
  onClose,
}: {
  task: UserTaskView;
  throughSequence: number;
  forkConversation: ForkConversation;
  onClose: () => void;
}) {
  const formId = useId();
  const [source] = useState(task);
  const [stored] = useState(() => readPendingFork(source.view.task.id));
  const [pending, setPending] = useState(stored.value);
  const [budget, setBudget] = useState(
    String(stored.value?.budgetLimit ?? source.view.budget.limit),
  );
  const [error, setError] = useState(stored.error);
  const [rejected, setRejected] = useState(false);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const stillOpen = useRef(true);
  const close = useCallback(() => {
    stillOpen.current = false;
    onClose();
  }, [onClose]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (inFlight.current || rejected) return;
    const amount = Number(budget);
    if (
      !pending &&
      (!budget.trim() || !Number.isInteger(amount) || amount < 0 || amount > MAX_BUDGET_UNITS)
    ) {
      setError(t('请输入有效的独立额度。'));
      return;
    }
    const input =
      pending ??
      newForkRequest(
        source,
        throughSequence,
        amount,
        t('分叉：') + source.view.task.title.slice(0, 100),
      );
    const saveError = savePendingFork(input);
    if (saveError) {
      setError(saveError);
      return;
    }
    setPending(input);
    setError('');
    setBusy(true);
    inFlight.current = true;
    try {
      const result = await forkConversation(input, () => stillOpen.current);
      const clearError = clearPendingFork(input);
      if (result.outcome === 'FORKED') {
        if (stillOpen.current) close();
      } else {
        setPending(null);
        setRejected(true);
        setError(clearError || forkRefusal(result.code));
      }
    } catch {
      setError(t('未收到分叉回执。重试会核对同一个分支。'));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={t('从此消息分叉')}
      onClose={close}
      footer={
        <button type="submit" form={formId} className="primary-button" disabled={busy || rejected}>
          {busy ? t('正在核对…') : pending ? t('重试分叉') : t('创建分支')}
        </button>
      }
    >
      <form id={formId} onSubmit={(event) => void submit(event)}>
        <p>
          {t('保留原会话至第')} {pending?.throughSequence ?? throughSequence}{' '}
          {t('条消息的公开历史。')}
        </p>
        <label>
          {source.view.task.budgetUnit === 'modelCalls'
            ? t('独立模型调用上限')
            : t('独立预算（微美元）')}
          <input
            type="number"
            required
            min={0}
            max={MAX_BUDGET_UNITS}
            step={1}
            value={budget}
            readOnly={!!pending || rejected}
            onChange={(event) => setBudget(event.target.value)}
          />
        </label>
        {error && <p role="alert">{error}</p>}
      </form>
    </Dialog>
  );
}
