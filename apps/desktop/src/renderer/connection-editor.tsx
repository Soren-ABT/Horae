import { useEffect, useRef, useState } from 'react';
import type { ConnectionInput, ConnectionSummary } from '../shared/types.js';
import {
  ModelParametersSchema,
  modelParameterIssue,
  type ModelParameters,
} from '../../../../packages/contracts/src/model-parameters.js';
import { Icon } from './icons.js';
import './connection-editor.css';

const probeLabels: Record<string, string> = {
  CONNECTED: '连接成功',
  OUTPUT_LIMIT: '已连通，响应达到测试上限',
  AUTHENTICATION: '密钥无效或无权限',
  RATE_LIMIT: '已到请求限额',
  TIMEOUT: '连接超时',
  NETWORK: '网络连接失败',
  INVALID_REQUEST: '请检查模型和参数',
  SERVER_ERROR: '服务暂时不可用',
  CANCELLED: '已取消',
  INCOMPLETE_RESPONSE: '响应未完整结束',
  EMPTY_RESPONSE: '服务返回空响应',
  RESPONSE_TOO_LARGE: '测试响应过大',
  CREDENTIAL_UNAVAILABLE: '请保存 API Key',
  CONNECTION_CHANGED: '配置已变化，请重新测试',
  MODEL_MISMATCH: '返回模型与配置不符或缺少模型标识',
  UNAVAILABLE: '测试暂不可用',
};

export function ConnectionTest({
  connection,
  disabled = false,
}: {
  connection: ConnectionSummary;
  disabled?: boolean;
}) {
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<{ text: string; status: string } | null>(null);
  const pending = useRef(false);
  const generation = useRef(0);
  useEffect(() => {
    generation.current++;
    pending.current = false;
    setRunning(false);
    setResult(null);
    return () => {
      generation.current++;
      if (pending.current)
        void window.horae
          .cancelConnectionTest({
            connectionId: connection.id,
            expectedRevision: connection.revision,
          })
          .catch(() => {});
    };
  }, [connection.id, connection.revision]);
  const test = async () => {
    if (disabled || pending.current || !connection.hasCredential) return;
    pending.current = true;
    setRunning(true);
    setResult(null);
    const current = generation.current;
    try {
      const response = await window.horae.testConnection({
        connectionId: connection.id,
        expectedRevision: connection.revision,
      });
      if (generation.current !== current) return;
      setResult({
        text:
          (probeLabels[response.code] ?? '测试未完成') +
          (response.status === 'SUCCESS' ? ` · ${(response.elapsedMs / 1000).toFixed(1)}s` : ''),
        status:
          response.status === 'SUCCESS' || response.status === 'REACHABLE' ? 'success' : 'error',
      });
    } catch {
      if (generation.current === current) setResult({ text: '测试暂不可用', status: 'error' });
    } finally {
      if (generation.current === current) {
        pending.current = false;
        setRunning(false);
      }
    }
  };
  return (
    <div className="connection-card-actions">
      <button
        type="button"
        className="icon-button"
        disabled={disabled || !connection.hasCredential}
        aria-label={running ? '取消连接测试' : '测试连接'}
        title={running ? '取消连接测试' : '发送一次短请求，仅测试连接'}
        onClick={() => {
          if (running)
            void window.horae
              .cancelConnectionTest({
                connectionId: connection.id,
                expectedRevision: connection.revision,
              })
              .catch(() => {});
          else void test();
        }}
      >
        {running ? <span aria-hidden="true">■</span> : <Icon name="activity" size={17} />}
      </button>
      {(running || result) && (
        <span className="connection-test-result" data-status={result?.status} role="status">
          {running ? '连接中…' : result?.text}
        </span>
      )}
    </div>
  );
}

export function ModelConnections({
  connections,
  enabled,
  busy,
  perform,
}: {
  connections: ConnectionSummary[];
  enabled: boolean;
  busy: string;
  perform: (label: string, job: () => Promise<unknown>) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  return (
    <section className="connections-view">
      <header className="settings-section-heading">
        <h1>模型连接</h1>
        <button type="button" className="primary-button" onClick={() => setEditing(!editing)}>
          <Icon name="plus" size={16} />
          添加模型
        </button>
      </header>
      <div className="connection-list">
        {connections.map((connection) => (
          <article key={connection.id}>
            <div className="provider-monogram">{connection.label.slice(0, 1)}</div>
            <div>
              <h3>{connection.label}</h3>
              <small>{connection.model}</small>
            </div>
            <ConnectionTest
              key={`${connection.id}:${connection.revision}`}
              connection={connection}
              disabled={!!busy}
            />
            <button
              type="button"
              className="icon-button"
              aria-label={`移除 ${connection.label}`}
              title="移除"
              disabled={!!busy}
              onClick={() =>
                void perform('delete-connection', () =>
                  window.horae.deleteConnection(connection.id),
                )
              }
            >
              ×
            </button>
          </article>
        ))}
      </div>
      {(editing || !connections.length) && (
        <ConnectionEditor
          disabled={!enabled || !!busy}
          onCancel={connections.length ? () => setEditing(false) : undefined}
          onSaved={async () => {
            await perform('refresh-connections', () => window.horae.listConnections());
            setEditing(false);
          }}
        />
      )}
      {!enabled && <p className="inline-error">系统凭证保护尚未就绪。</p>}
    </section>
  );
}

const services = [
  {
    label: 'DeepSeek',
    provider: 'anthropic',
    baseUrl: 'https://api.deepseek.com/anthropic',
    model: 'deepseek-flash',
  },
  { label: 'OpenAI', provider: 'openai', baseUrl: '', model: '' },
  { label: 'Anthropic', provider: 'anthropic', baseUrl: '', model: '' },
  { label: 'Google', provider: 'google', baseUrl: '', model: '' },
] as const;

const officialEndpoints = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  google: 'https://generativelanguage.googleapis.com',
};
function credentialTarget(provider: ConnectionInput['provider'], baseUrl: string | undefined) {
  try {
    return (
      provider +
      ':' +
      new URL(baseUrl?.trim() || officialEndpoints[provider]).href.replace(/\/$/, '')
    );
  } catch {
    return null;
  }
}

/** Shared by each role editor. Keys stay in memory until the protected save call. */
export function ConnectionEditor({
  initial,
  disabled = false,
  onSaved,
  onCancel,
}: {
  initial?: ConnectionSummary | undefined;
  disabled?: boolean;
  onSaved: (connection: ConnectionSummary) => void | Promise<void>;
  onCancel?: (() => void) | undefined;
}) {
  const [id] = useState(() => initial?.id ?? crypto.randomUUID());
  const [saved, setSaved] = useState(initial ?? null);
  const [provider, setProvider] = useState<ConnectionInput['provider']>(
    initial?.provider ?? 'anthropic',
  );
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? '');
  const [model, setModel] = useState(initial?.model ?? '');
  const [label, setLabel] = useState(initial?.label ?? '');
  const [apiKey, setApiKey] = useState('');
  const [parameters, setParameters] = useState<ModelParameters>(initial?.parameters ?? {});
  const [busy, setBusy] = useState(false);
  const pendingSave = useRef(false);
  const [error, setError] = useState('');
  const sameCredentialTarget =
    !!saved?.hasCredential &&
    credentialTarget(provider, baseUrl) !== null &&
    credentialTarget(provider, baseUrl) === credentialTarget(saved.provider, saved.baseUrl);
  const changeParameter = (key: keyof ModelParameters, value: string) => {
    setParameters((old) => {
      const next = { ...old };
      if (!value) delete next[key];
      else
        Object.assign(next, {
          [key]: key === 'thinking' || key === 'reasoningEffort' ? value : Number(value),
        });
      if (key === 'thinking' && value !== 'enabled') delete next.thinkingBudgetTokens;
      return next;
    });
  };
  const save = async () => {
    if (disabled || pendingSave.current) return;
    const parsed = ModelParametersSchema.safeParse(parameters);
    if (!model.trim()) return setError('填写模型 ID。');
    if (!parsed.success) return setError('模型参数超出有效范围。');
    if (modelParameterIssue(provider, parsed.data)) return setError('所选协议不支持这组参数。');
    if (!apiKey.trim() && !sameCredentialTarget)
      return setError(
        saved?.hasCredential ? '地址或协议已改变，请填写该服务的 API Key。' : '填写 API Key。',
      );
    pendingSave.current = true;
    setBusy(true);
    setError('');
    try {
      const connection = await window.horae.saveConnection({
        id,
        ...(saved ? { expectedRevision: saved.revision } : {}),
        label: label.trim() || model.trim(),
        provider,
        model: model.trim(),
        ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
        ...(Object.keys(parsed.data).length ? { parameters: parsed.data } : {}),
        ...(apiKey ? { apiKey } : {}),
      });
      setApiKey('');
      setSaved(connection);
      if (!connection.hasCredential) {
        setError('请填写该服务的 API Key。');
        return;
      }
      try {
        await onSaved(connection);
      } catch {
        setError('模型已保存，刷新配置后继续。');
      }
    } catch {
      // Do not display an arbitrary backend message beside a credential input.
      setError('连接未保存，请检查地址、凭证保护状态或重新载入当前配置。');
    } finally {
      pendingSave.current = false;
      setBusy(false);
    }
  };
  const numeric = (
    key: 'temperature' | 'topP' | 'topK' | 'thinkingBudgetTokens',
    text: string,
    min: number,
    max: number,
    step: number,
  ) => (
    <label key={key}>
      {text}
      <input
        type="number"
        min={min}
        max={max}
        step={step}
        placeholder="默认"
        value={parameters[key] ?? ''}
        onChange={(event) => changeParameter(key, event.target.value)}
      />
    </label>
  );
  return (
    <div className="connection-editor" aria-label="模型 API 配置">
      <fieldset disabled={disabled || busy}>
        {!initial && (
          <div className="connection-services" aria-label="服务快捷配置">
            {services.map((service) => (
              <button
                key={service.label}
                type="button"
                className="connection-service"
                onClick={() => {
                  setProvider(service.provider);
                  setBaseUrl(service.baseUrl);
                  setModel(service.model);
                  setParameters({});
                  setApiKey('');
                  setError('');
                }}
              >
                {service.label}
              </button>
            ))}
          </div>
        )}
        <div className="form-columns">
          <label>
            协议
            <select
              aria-label="协议"
              value={provider}
              onChange={(event) => {
                setProvider(event.target.value as ConnectionInput['provider']);
                setParameters({});
                setApiKey('');
              }}
            >
              <option value="openai">OpenAI Responses</option>
              <option value="anthropic">Anthropic</option>
              <option value="google">Google</option>
            </select>
          </label>
          <label>
            模型 ID
            <input
              value={model}
              maxLength={200}
              autoComplete="off"
              placeholder="模型名称"
              onChange={(event) => setModel(event.target.value)}
            />
          </label>
        </div>
        <label>
          API 地址
          <input
            type="url"
            value={baseUrl}
            maxLength={2048}
            autoComplete="off"
            placeholder="留空使用所选协议的官方地址"
            onChange={(event) => setBaseUrl(event.target.value)}
          />
        </label>
        <label>
          API Key
          <input
            type="password"
            value={apiKey}
            maxLength={16384}
            autoComplete="off"
            placeholder={sameCredentialTarget ? '已保存，留空保留' : '输入密钥'}
            onChange={(event) => setApiKey(event.target.value)}
          />
        </label>
        <details className="connection-parameters">
          <summary>
            <Icon name="settings" size={15} />
            模型参数
          </summary>
          <div className="connection-parameter-grid">
            {numeric('temperature', 'Temperature', 0, 2, 0.1)}
            {numeric('topP', 'Top-P', 0, 1, 0.05)}
            {provider !== 'openai' && numeric('topK', 'Top-K', 1, 1_000_000, 1)}
            {provider !== 'openai' && (
              <label>
                思考模式
                <select
                  aria-label="思考模式"
                  value={parameters.thinking ?? ''}
                  onChange={(event) => changeParameter('thinking', event.target.value)}
                >
                  <option value="">模型默认</option>
                  <option value="enabled">开启</option>
                  <option value="disabled">关闭</option>
                  {provider === 'anthropic' && <option value="adaptive">自适应</option>}
                </select>
              </label>
            )}
            {parameters.thinking === 'enabled' &&
              numeric('thinkingBudgetTokens', '思考 token 上限', 1024, 1_000_000, 1)}
            {provider !== 'google' && (
              <label>
                推理强度
                <select
                  aria-label="推理强度"
                  value={parameters.reasoningEffort ?? ''}
                  onChange={(event) => changeParameter('reasoningEffort', event.target.value)}
                >
                  <option value="">模型默认</option>
                  {(provider === 'openai'
                    ? ['minimal', 'low', 'medium', 'high', 'xhigh']
                    : ['low', 'medium', 'high', 'max']
                  ).map((level) => (
                    <option key={level} value={level}>
                      {level}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              显示名称
              <input
                value={label}
                maxLength={100}
                placeholder="与模型相同"
                onChange={(event) => setLabel(event.target.value)}
              />
            </label>
          </div>
          {baseUrl.startsWith('https://api.deepseek.com/anthropic') && (
            <small>DeepSeek 会忽略 Top-K；思考模式下部分采样参数由服务端决定。</small>
          )}
        </details>
        <div className="connection-editor-actions">
          {onCancel && (
            <button className="text-button" type="button" onClick={onCancel}>
              取消
            </button>
          )}
          <button className="primary-button" type="button" onClick={() => void save()}>
            {busy ? '保存中…' : '保存模型'}
          </button>
        </div>
      </fieldset>
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
