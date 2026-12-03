import { apiDefaults } from './resource-presentation.js';
import type { useApiConnectionEditorController } from './api-connection-editor-controller.js';
export type ApiConnectionEditorViewProps = ReturnType<typeof useApiConnectionEditorController>;
export function ApiConnectionEditorView({
  initial,
  connections,
  onCancel,
  id,
  label,
  setLabel,
  provider,
  setProvider,
  endpoint,
  setEndpoint,
  apiKey,
  setApiKey,
  quotaGroupId,
  setQuotaGroupId,
  concurrency,
  setConcurrency,
  rpm,
  setRpm,
  tpm,
  setTpm,
  busy,
  error,
  sameTarget,
  save,
}: ApiConnectionEditorViewProps) {
  return (
    <ApiConnectionEditorResourceForm
      {...{
        initial,
        connections,
        onCancel,
        id,
        label,
        setLabel,
        provider,
        setProvider,
        endpoint,
        setEndpoint,
        apiKey,
        setApiKey,
        quotaGroupId,
        setQuotaGroupId,
        concurrency,
        setConcurrency,
        rpm,
        setRpm,
        tpm,
        setTpm,
        busy,
        error,
        sameTarget,
        save,
      }}
    />
  );
}

type ApiConnectionEditorFormColumnsProps = Pick<
  ApiConnectionEditorViewProps,
  | 'initial'
  | 'connections'
  | 'id'
  | 'label'
  | 'quotaGroupId'
  | 'setQuotaGroupId'
  | 'concurrency'
  | 'setConcurrency'
  | 'rpm'
  | 'setRpm'
  | 'tpm'
  | 'setTpm'
>;
function ApiConnectionEditorFormColumns({
  initial,
  connections,
  id,
  quotaGroupId,
  setQuotaGroupId,
  concurrency,
  setConcurrency,
  rpm,
  setRpm,
  tpm,
  setTpm,
}: ApiConnectionEditorFormColumnsProps) {
  return (
    <>
      <details>
        <summary>连接限制</summary>
        <div className="form-columns">
          <label>
            并行上限
            <input
              type="number"
              min={1}
              max={32}
              value={concurrency}
              disabled={!initial && quotaGroupId !== id}
              onChange={(e) => setConcurrency(Number(e.target.value))}
            />
          </label>
          <label>
            共享限流
            <select
              value={quotaGroupId}
              aria-label="共享限流"
              disabled={!!initial}
              onChange={(e) => {
                setQuotaGroupId(e.target.value);
                const shared = connections.find((item) => item.quotaGroupId === e.target.value);
                setConcurrency(shared?.quota.concurrency ?? 2);
                setRpm(shared?.quota.requestsPerMinute?.toString() ?? '');
                setTpm(shared?.quota.tokensPerMinute?.toString() ?? '');
              }}
            >
              <option value={id}>独立连接</option>
              {initial &&
                initial.quotaGroupId !== id &&
                !connections.some(
                  (item) => item.id !== initial.id && item.quotaGroupId === initial.quotaGroupId,
                ) && <option value={initial.quotaGroupId}>当前共享组</option>}
              {connections
                .filter(
                  (item, index, all) =>
                    item.id !== initial?.id &&
                    item.quotaGroupId !== id &&
                    all.findIndex((candidate) => candidate.quotaGroupId === item.quotaGroupId) ===
                      index,
                )
                .map((item) => (
                  <option key={item.id} value={item.quotaGroupId}>
                    {item.label}
                  </option>
                ))}
            </select>
          </label>
          <label>
            每分钟请求
            <input
              type="number"
              min={1}
              max={100000}
              value={rpm}
              disabled={!initial && quotaGroupId !== id}
              placeholder="不限"
              onChange={(e) => setRpm(e.target.value)}
            />
          </label>
          <label>
            每分钟 token
            <input
              type="number"
              min={1}
              max={100000000}
              value={tpm}
              disabled={!initial && quotaGroupId !== id}
              placeholder="不限"
              onChange={(e) => setTpm(e.target.value)}
            />
          </label>
        </div>
      </details>
    </>
  );
}

type ApiConnectionEditorResourceFormProps = Pick<
  ApiConnectionEditorViewProps,
  | 'initial'
  | 'connections'
  | 'onCancel'
  | 'id'
  | 'label'
  | 'setLabel'
  | 'provider'
  | 'setProvider'
  | 'endpoint'
  | 'setEndpoint'
  | 'apiKey'
  | 'setApiKey'
  | 'quotaGroupId'
  | 'setQuotaGroupId'
  | 'concurrency'
  | 'setConcurrency'
  | 'rpm'
  | 'setRpm'
  | 'tpm'
  | 'setTpm'
  | 'busy'
  | 'error'
  | 'sameTarget'
  | 'save'
>;
function ApiConnectionEditorResourceForm({
  initial,
  connections,
  onCancel,
  id,
  label,
  setLabel,
  provider,
  setProvider,
  endpoint,
  setEndpoint,
  apiKey,
  setApiKey,
  quotaGroupId,
  setQuotaGroupId,
  concurrency,
  setConcurrency,
  rpm,
  setRpm,
  tpm,
  setTpm,
  busy,
  error,
  sameTarget,
  save,
}: ApiConnectionEditorResourceFormProps) {
  return (
    <>
      <form
        className="resource-form"
        aria-label="API 连接配置"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <fieldset disabled={busy}>
          <ApiProviderShortcuts {...{ initial, setLabel, setProvider, setEndpoint, setApiKey }} />
          <div className="form-columns">
            <label>
              名称
              <input
                value={label}
                maxLength={128}
                placeholder="连接名称"
                onChange={(e) => setLabel(e.target.value)}
              />
            </label>
            <label>
              协议
              <select
                aria-label="协议"
                value={provider}
                onChange={(e) => {
                  const next = e.target.value as typeof provider;
                  setProvider(next);
                  setEndpoint(apiDefaults[next]);
                  setApiKey('');
                }}
              >
                <option value="anthropic">Anthropic</option>
                <option value="openai">OpenAI Responses</option>
                <option value="google">Google</option>
              </select>
            </label>
          </div>
          <label>
            API 地址
            <input
              type="url"
              required
              value={endpoint}
              autoComplete="off"
              maxLength={2048}
              onChange={(e) => setEndpoint(e.target.value)}
            />
          </label>
          <label>
            API Key
            <input
              type="password"
              autoComplete="off"
              value={apiKey}
              maxLength={16384}
              placeholder={sameTarget ? '已保存，留空保留' : '输入密钥'}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </label>
          <ApiConnectionEditorFormColumns
            {...{
              initial,
              connections,
              id,
              label,
              quotaGroupId,
              setQuotaGroupId,
              concurrency,
              setConcurrency,
              rpm,
              setRpm,
              tpm,
              setTpm,
            }}
          />
          <div className="resource-form-actions">
            <button type="button" className="text-button" onClick={onCancel}>
              取消
            </button>
            <button className="primary-button" type="submit">
              {busy ? '保存中…' : '保存连接'}
            </button>
          </div>
        </fieldset>
        {error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </>
  );
}

type ApiProviderShortcutsProps = Pick<
  ApiConnectionEditorViewProps,
  'initial' | 'setLabel' | 'setProvider' | 'setEndpoint' | 'setApiKey'
>;
function ApiProviderShortcuts({
  initial,
  setLabel,
  setProvider,
  setEndpoint,
  setApiKey,
}: ApiProviderShortcutsProps) {
  return (
    <>
      {!initial && (
        <div className="connection-services">
          {[
            {
              label: 'DeepSeek',
              provider: 'anthropic' as const,
              endpoint: 'https://api.deepseek.com/anthropic',
            },
            {
              label: 'Anthropic',
              provider: 'anthropic' as const,
              endpoint: apiDefaults.anthropic,
            },
            { label: 'OpenAI', provider: 'openai' as const, endpoint: apiDefaults.openai },
            { label: 'Google', provider: 'google' as const, endpoint: apiDefaults.google },
          ].map((service) => (
            <button
              key={service.label}
              type="button"
              className="connection-service"
              onClick={() => {
                setLabel(service.label);
                setProvider(service.provider);
                setEndpoint(service.endpoint);
                setApiKey('');
              }}
            >
              {service.label}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
