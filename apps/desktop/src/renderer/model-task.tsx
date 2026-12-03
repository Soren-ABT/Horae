import { useEffect, useRef, useState } from 'react';
import type { ConnectionSummary, TaskView } from '../shared/types.js';
import type {
  CreateModelTaskInput,
  ModelTaskPlan,
} from '../../../../packages/contracts/src/model-task-plan.js';
import { createCallProfile } from '../../../../packages/contracts/src/pricing.js';
import { canReconcileModel, providerLabels } from './presentation.js';
import { ConnectionEditor, ConnectionTest } from './connection-editor.js';
import { Icon } from './icons.js';
import { modelSetupError } from './model-setup-error.js';

export function ModelTaskForm({
  connections,
  busy,
  onCreate,
  onConnections,
  onBack,
}: {
  connections: ConnectionSummary[];
  busy: string;
  onCreate: (input: CreateModelTaskInput) => Promise<void>;
  onConnections: () => void;
  onBack: () => void;
}) {
  return (
    <div className="model-create-view">
      <button className="text-button back-button" onClick={onBack}>
        ← 返回验证样例
      </button>
      <h1>模型验证</h1>
      <section className="problem-preview">
        <p>对任意非负整数 n，证明 1 + 2 + … + n = n(n + 1) / 2。</p>
      </section>
      <ModelConfigurationForm
        connections={connections}
        busy={busy}
        onCreate={onCreate}
        onConnections={onConnections}
        submitLabel="创建模型验证任务"
      />
    </div>
  );
}

export function ModelConfigurationForm({
  connections,
  busy,
  onCreate,
  submitLabel,
  initialConnectionKey = '',
  fixedBudgetMicroUsd,
  fixedBudgetUnit,
  canSubmit = true,
  initialConfiguration,
  hideTaskTitle = false,
}: {
  connections: ConnectionSummary[];
  busy: string;
  onCreate: (input: CreateModelTaskInput) => Promise<void>;
  onConnections: () => void;
  submitLabel: string;
  initialConnectionKey?: string;
  fixedBudgetMicroUsd?: number;
  fixedBudgetUnit?: 'microUSD' | 'modelCalls';
  canSubmit?: boolean;
  initialConfiguration?: CreateModelTaskInput;
  hideTaskTitle?: boolean;
}) {
  const [savedConnections, setSavedConnections] = useState<ConnectionSummary[]>([]);
  const connectionGeneration = useRef(0);
  useEffect(() => {
    let active = true;
    const generation = ++connectionGeneration.current;
    void window.horae
      .listConnections()
      .then((latest) => {
        if (active && generation === connectionGeneration.current) setSavedConnections(latest);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [connections]);
  const options = [
    ...savedConnections,
    ...connections.filter((item) => !savedConnections.some((saved) => saved.id === item.id)),
  ];
  const [connectionKey, setConnectionKey] = useState(
    initialConfiguration
      ? JSON.stringify([initialConfiguration.connectionId, initialConfiguration.connectionRevision])
      : initialConnectionKey,
  );
  const [title, setTitle] = useState(initialConfiguration?.title ?? '');
  const [outputCap, setOutputCap] = useState(String(initialConfiguration?.maxOutputTokens ?? 8192));
  const [callLimit, setCallLimit] = useState(
    String(
      initialConfiguration?.priceProfile.unit === 'modelCalls'
        ? initialConfiguration.budgetMicroUsd
        : 100,
    ),
  );
  const [editing, setEditing] = useState<ConnectionSummary | null | undefined>(
    connections.length ? undefined : null,
  );
  const [error, setError] = useState('');
  const pending = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const connection = options.find(
    (item) => JSON.stringify([item.id, item.revision]) === connectionKey,
  );
  const legacy = fixedBudgetUnit === 'microUSD';
  const reusable =
    legacy &&
    connection &&
    initialConfiguration?.priceProfile.unit === 'microUSD' &&
    initialConfiguration.connectionId === connection.id &&
    initialConfiguration.connectionRevision === connection.revision;
  const validOutput =
    /^\d+$/.test(outputCap) && Number(outputCap) >= 1 && Number(outputCap) <= 1_000_000;
  const validCalls =
    /^\d+$/.test(callLimit) && Number(callLimit) >= 1 && Number(callLimit) <= 10000;
  const thinkingFits =
    connection?.provider !== 'anthropic' ||
    connection.parameters?.thinking !== 'enabled' ||
    Number(outputCap) > (connection.parameters.thinkingBudgetTokens ?? 2048);
  const ready =
    !!connection?.hasCredential &&
    validOutput &&
    thinkingFits &&
    (legacy
      ? !!reusable && Number(outputCap) <= initialConfiguration!.priceProfile.outputTokenCeiling
      : validCalls);
  const submit = async () => {
    if (busy || pending.current || editing !== undefined || !canSubmit || !ready || !connection)
      return;
    pending.current = true;
    setSubmitting(true);
    setError('');
    try {
      await onCreate({
        connectionId: connection.id,
        connectionRevision: connection.revision,
        ...(title.trim() ? { title: title.trim() } : {}),
        budgetMicroUsd:
          fixedBudgetMicroUsd ??
          (reusable ? initialConfiguration!.budgetMicroUsd : Number(callLimit)),
        maxOutputTokens: Number(outputCap),
        priceProfile: reusable
          ? initialConfiguration!.priceProfile
          : createCallProfile({
              id: 'calls-' + crypto.randomUUID(),
              provider: connection.provider,
              model: connection.model,
              maxOutputTokens: Number(outputCap),
            }),
      });
    } catch (cause) {
      setError(modelSetupError(cause));
    } finally {
      pending.current = false;
      setSubmitting(false);
    }
  };
  return (
    <form
      className="model-task-form"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="model-connection-picker">
        <label>
          模型连接
          <select
            aria-label="模型连接"
            required
            value={connectionKey}
            onChange={(event) => {
              setConnectionKey(event.target.value);
              setError('');
            }}
          >
            <option value="">选择模型</option>
            {options.map((item) => (
              <option key={item.id} value={JSON.stringify([item.id, item.revision])}>
                {item.label} · {item.model}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="icon-button"
          aria-label="添加模型连接"
          title="添加模型连接"
          disabled={!!busy}
          onClick={() => setEditing(null)}
        >
          <Icon name="plus" size={18} />
        </button>
        {connection && (
          <button
            type="button"
            className="icon-button"
            aria-label="编辑模型连接"
            title="编辑连接与参数"
            disabled={!!busy}
            onClick={() => setEditing(connection)}
          >
            <Icon name="settings" size={18} />
          </button>
        )}
      </div>
      {connection && (
        <ConnectionTest
          key={connection.id + ':' + connection.revision}
          connection={connection}
          disabled={!!busy}
        />
      )}
      {editing !== undefined && (
        <ConnectionEditor
          key={editing ? editing.id + ':' + editing.revision : 'new'}
          initial={editing ?? undefined}
          disabled={!!busy}
          onCancel={() => setEditing(undefined)}
          onSaved={(saved) => {
            connectionGeneration.current++;
            setSavedConnections((old) => [saved, ...old.filter((item) => item.id !== saved.id)]);
            setConnectionKey(JSON.stringify([saved.id, saved.revision]));
            setEditing(undefined);
            setError('');
          }}
        />
      )}
      {connectionKey && !connection && (
        <p className="model-reason" role="status">
          连接已变化，请重新选择。
        </p>
      )}
      {connection && !connection.hasCredential && (
        <p className="model-reason" role="status">
          请先保存此连接的 API Key。
        </p>
      )}
      {legacy && !reusable && (
        <p className="model-reason" role="status">
          此历史会话无法更换配置，请从新会话使用该模型。
        </p>
      )}
      <details className="model-advanced">
        <summary>运行选项</summary>
        <div className="form-columns">
          {!hideTaskTitle && fixedBudgetMicroUsd === undefined && (
            <label>
              任务名称
              <input
                value={title}
                maxLength={512}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="自动命名"
              />
            </label>
          )}
          <label>
            输出上限（tokens）
            <input
              type="number"
              min={1}
              max={1000000}
              value={outputCap}
              onChange={(event) => setOutputCap(event.target.value)}
            />
          </label>
          {fixedBudgetMicroUsd === undefined && !legacy && (
            <label>
              任务调用上限
              <input
                type="number"
                min={1}
                max={10000}
                value={callLimit}
                onChange={(event) => setCallLimit(event.target.value)}
              />
            </label>
          )}
        </div>
      </details>
      {!thinkingFits && (
        <p className="model-reason" role="status">
          输出上限需大于思考 token 上限。
        </p>
      )}
      <div className="model-create-actions">
        <button
          className="primary-button"
          type="submit"
          disabled={!!busy || submitting || !canSubmit || !ready || editing !== undefined}
        >
          {busy || submitting ? '正在保存…' : submitLabel}
        </button>
      </div>
      {error && (
        <p className="model-reason" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

export function ModelPlan({
  plan,
  view,
  onArtifact,
  connectionIssue,
}: {
  plan: ModelTaskPlan;
  view: TaskView;
  onArtifact: (hash: string) => void;
  connectionIssue: string | null;
}) {
  const execution = plan.execution;
  return (
    <section className="model-plan">
      <div className="section-heading">
        <h2>模型验证配置</h2>
        <span>单次证明请求</span>
      </div>
      <dl className="plan-facts">
        <div>
          <dt>模型</dt>
          <dd>
            {providerLabels[plan.modelBinding.provider]} · {plan.modelBinding.model}
          </dd>
        </div>
        <div>
          <dt>输出上限</dt>
          <dd>{plan.maxOutputTokens} tokens</dd>
        </div>
      </dl>
      <details>
        <summary>查看题面</summary>
        <pre>{plan.prompt}</pre>
      </details>
      {connectionIssue && (
        <p className="model-reason" role="status">
          {connectionIssue}
          {canReconcileModel(view) ? ' 已有操作仍可核对，无需重新发送。' : ''}
        </p>
      )}
      <div className="model-outcome">
        <div>
          <span>模型候选</span>
          <strong>
            {execution?.candidateArtifactHash
              ? '候选已保存'
              : execution
                ? '尚无可用候选'
                : '尚未调用'}
          </strong>
          {execution?.candidateArtifactHash && (
            <button
              className="text-button"
              onClick={() => onArtifact(execution.candidateArtifactHash!)}
            >
              查看候选 ↗
            </button>
          )}
        </div>
        <div>
          <span>任务验收</span>
          <strong>{view.task.status === 'ACCEPTED' ? '独立验收通过' : '尚未通过验收'}</strong>
        </div>
      </div>
      {execution?.reason && <p className="model-reason">执行状态：{execution.reason}</p>}
    </section>
  );
}
