import { useCallback, useEffect, useState } from 'react';
import type {
  UserQuestionView,
  UserTaskView,
} from '../../../../packages/contracts/src/user-task.js';
import { Button } from './design/primitives.js';
import './host-exec.css';
import './question-card.css';

/**
 * A model question is answered by appending the chosen label as a normal user
 * message; the existing composer decides whether to save or advance it.
 */
export function QuestionCard({ task }: { task: UserTaskView }) {
  const taskId = task.view.task.id;
  const revision = task.view.task.revision;
  const stopReason = task.view.task.stopReason;
  const [view, setView] = useState<UserQuestionView | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [appended, setAppended] = useState(false);

  const load = useCallback(async () => {
    try {
      setView(await window.horae.getUserQuestion({ taskId }));
      setError('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, [taskId]);

  useEffect(() => {
    void load();
  }, [load, revision, stopReason]);

  if (!view) return null;
  const { question } = view;

  const toggle = (id: string) => {
    setAppended(false);
    setSelected((current) => {
      if (question.multiSelect)
        return current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id];
      return current.includes(id) ? [] : [id];
    });
  };

  const append = async () => {
    if (!selected.length) return;
    setBusy(true);
    try {
      const labels = question.options
        .filter((option) => selected.includes(option.id))
        .map((option) => option.label);
      await window.horae.appendUserMessage({
        taskId,
        expectedRevision: revision,
        message: labels.join('；'),
      });
      setSelected([]);
      setAppended(true);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel-section question-card" aria-label="模型提问">
      <p className="form-note">模型需要你确认</p>
      <p className="question-prompt">{view.question.prompt}</p>
      {error && <p role="alert">{error}</p>}
      <div className="question-options" role="group" aria-label="可选答案">
        {question.options.map((option) => (
          <button
            key={option.id}
            type="button"
            className="question-option"
            aria-pressed={selected.includes(option.id)}
            data-selected={selected.includes(option.id)}
            onClick={() => toggle(option.id)}
          >
            <strong>{option.label}</strong>
            {option.description ? <span>{option.description}</span> : null}
          </button>
        ))}
      </div>
      <div className="row-actions">
        <Button variant="primary" onClick={append} busy={busy} disabled={busy || !selected.length}>
          填入消息
        </Button>
        {appended ? <span className="form-note">已加入待提交消息，确认后推进。</span> : null}
      </div>
    </section>
  );
}
