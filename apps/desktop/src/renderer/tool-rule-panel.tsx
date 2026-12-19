import { locale, t } from './i18n.js';
import { useEffect, useState, type FormEvent } from 'react';
import type { PermissionStateView } from '../../../../packages/contracts/src/sandbox.js';
import {
  formatToolRule,
  type ToolRuleLayer,
  type ToolRuleScope,
} from '../../../../packages/contracts/src/tool-rules.js';

const scopeName: Record<ToolRuleScope, string> = {
  DEVICE: '此设备',
  PROJECT: '当前项目',
  TASK: '当前任务',
};

function RuleEditor({
  layer,
  disabled,
  save,
}: {
  layer: ToolRuleLayer;
  disabled: boolean;
  save: (text: string) => void;
}) {
  const [text, setText] = useState(() => layer.rules.map(formatToolRule).join('\n'));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!disabled) save(text);
  };
  return (
    <form onSubmit={submit}>
      <label>
        {t('{scope}的工具规则', { scope: t(scopeName[layer.scope]) })}
        <textarea
          value={text}
          rows={4}
          maxLength={4_096}
          disabled={disabled}
          onChange={(event) => setText(event.target.value)}
          placeholder={'deny workspace.edit path deploy/**\nobserve project.read'}
        />
      </label>
      <p className="form-note">
        {t(
          '每行一条规则。可按 path、argv 或 argv-prefix 匹配。ask 为写入或执行增加审批，allow 可豁免同一范围的 ask。',
        )}
      </p>
      <button type="submit" className="primary-button" disabled={disabled}>
        {t('保存工具规则')}
      </button>
    </form>
  );
}

export function ToolRulePanel({ taskId }: { taskId: string }) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<PermissionStateView | null>(null);
  const [scope, setScope] = useState<ToolRuleScope>('TASK');
  const [saving, setSaving] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open) return;
    let active = true;
    setError('');
    void window.horae.getPermissionState({ taskId }).then(
      (next) => {
        if (active) setView(next);
      },
      (failure: unknown) => {
        if (active) setError(failure instanceof Error ? failure.message : t('无法读取规则。'));
      },
    );
    return () => {
      active = false;
    };
  }, [open, refresh, taskId]);
  const layer = view?.toolRules?.layers.find((entry) => entry.scope === scope);
  const save = async (text: string) => {
    if (!view || !layer || saving) return;
    setSaving(true);
    setError('');
    try {
      setView(
        await window.horae.setPermission({
          taskId,
          expectedRevision: view.revision,
          ruleEdit: { scope, expectedRevision: layer.revision, text },
        }),
      );
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('无法保存规则。'));
    } finally {
      setSaving(false);
    }
  };
  return (
    <details className="panel-section" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{t('工具规则')}</summary>
      {error && <p role="alert">{error}</p>}
      {open && !view && !error && <p role="status">{t('正在读取规则…')}</p>}
      {view?.toolRules && (
        <>
          <label>
            {t('规则范围')}
            <select
              value={scope}
              disabled={saving}
              onChange={(event) => setScope(event.target.value as ToolRuleScope)}
            >
              {view.toolRules.layers.map((entry) => (
                <option value={entry.scope} key={entry.scope}>
                  {t(scopeName[entry.scope])}
                </option>
              ))}
            </select>
          </label>
          {layer && (
            <RuleEditor
              key={`${layer.scope}:${layer.ownerId}:${layer.revision}:${refresh}`}
              layer={layer}
              disabled={saving || (scope === 'TASK' && layer.ownerId !== taskId)}
              save={(text) => void save(text)}
            />
          )}
          {view.toolRules.deniedTools.length > 0 && (
            <p>
              {t('当前任务禁用')}{' '}
              <code>{view.toolRules.deniedTools.join(locale() === 'en-US' ? ', ' : '、')}</code>
            </p>
          )}
        </>
      )}
      {error && (
        <button
          className="text-button"
          type="button"
          onClick={() => setRefresh((value) => value + 1)}
        >
          {t('重新读取规则')}
        </button>
      )}
    </details>
  );
}
