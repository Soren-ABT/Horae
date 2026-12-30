import { t } from '../i18n.js';
import { focusResourceEditor } from './resource-presentation.js';
import { ResourceEditorForm } from './resource-editor-form.js';
import { connectionServices } from './connection-services.js';
import {
  backendUsesVault,
  plainOpenAI,
} from '../../../../../packages/contracts/src/model-backend.js';
import {
  LoopbackEndpointSchema,
  modelEndpointAllowed,
} from '../../../../../packages/contracts/src/endpoints.js';
import type { useApiConnectionEditorController } from './api-connection-editor-controller.js';
export type ApiConnectionEditorViewProps = ReturnType<typeof useApiConnectionEditorController>;

export function ApiConnectionEditorView(props: ApiConnectionEditorViewProps) {
  const {
    initial,
    embeddingRole,
    busy,
    error,
    label,
    setLabel,
    endpoint,
    setEndpoint,
    provider,
    setProvider,
    setApiKey,
  } = props;
  const active =
    connectionServices.find(
      (s) => s.endpoint && s.endpoint === endpoint && s.protocol === provider,
    ) ?? connectionServices[0];
  const loopback = LoopbackEndpointSchema.safeParse(endpoint.trim()).success;
  const services = embeddingRole
    ? connectionServices.filter((s) => s.protocol === 'openai' || s.protocol === 'openai-chat')
    : connectionServices;
  return (
    <ResourceEditorForm
      busy={busy}
      onExit={props.onCancel}
      className="resource-form resource-connection-form"
      aria-label={t('API 连接配置')}
      onSubmit={(e) => {
        e.preventDefault();
        void props.save();
      }}
    >
      <fieldset disabled={busy}>
        <h2 ref={props.service ? undefined : focusResourceEditor} tabIndex={-1}>
          {initial ? t('编辑 API') : t('连接 API')}
        </h2>
        {!initial && (
          <div className="connection-services" role="group" aria-label={t('API 服务')}>
            {services.map((service) => (
              <button
                key={service.label}
                type="button"
                className="connection-service"
                data-editor-change={active !== service || undefined}
                aria-pressed={active === service}
                onClick={() => {
                  if (active === service) return;
                  setProvider(service.protocol);
                  setEndpoint(service.endpoint);
                  setLabel(service.endpoint ? t(service.label) : '');
                  setApiKey('');
                }}
              >
                {t(service.label)}
              </button>
            ))}
          </div>
        )}
        <label>
          {t('协议')}
          <select
            aria-label={t('协议')}
            value={provider}
            disabled={
              loopback ||
              (!!initial &&
                (!plainOpenAI(initial.provider, initial.backend) ||
                  !modelEndpointAllowed(initial.endpoint)))
            }
            onChange={(e) => setProvider(e.target.value as typeof provider)}
          >
            <option value="openai-chat">{t('OpenAI 兼容 · Chat Completions')}</option>
            <option value="openai">OpenAI Responses</option>
            {(!initial ? !embeddingRole : initial.provider === 'anthropic') && (
              <option value="anthropic">Anthropic Messages</option>
            )}
            {(!initial ? !embeddingRole : initial.provider === 'google') && (
              <option value="google">Google Gemini</option>
            )}
          </select>
        </label>
        <label>
          {t('API 地址')}
          <input
            type="url"
            required
            readOnly={!!initial}
            value={endpoint}
            autoComplete="off"
            maxLength={2048}
            placeholder="https://api.example.com/v1"
            onChange={(e) => setEndpoint(e.target.value)}
          />
        </label>
        {loopback && backendUsesVault(initial?.backend) && (
          <small className="resource-status">
            {t('本机服务使用 OpenAI 兼容协议。请填写服务的 /v1 地址和专用令牌。请勿使用云端密钥。')}
          </small>
        )}
        {backendUsesVault(initial?.backend) && (
          <label>
            API Key
            <input
              type="password"
              autoFocus={!!props.service?.endpoint && !initial}
              autoComplete="off"
              value={props.apiKey}
              maxLength={16384}
              placeholder={props.sameTarget ? t('已保存，留空保留') : t('输入密钥')}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </label>
        )}
        <label>
          {t('名称')}
          <input
            value={label}
            maxLength={128}
            placeholder={t('可选，默认使用服务域名')}
            onChange={(e) => setLabel(e.target.value)}
          />
        </label>
        <ApiConnectionEditorFormColumns {...props} />
        <div className="resource-form-actions">
          <button type="button" className="text-button" onClick={props.onCancel}>
            {t('取消')}
          </button>
          <button type="submit" className="primary-button">
            {busy ? t('保存中…') : t('保存连接')}
          </button>
        </div>
      </fieldset>
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
    </ResourceEditorForm>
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
        <summary>{t('连接限制')}</summary>
        <div className="form-columns">
          <label>
            {t('并行上限')}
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
            {t('共享限流')}
            <select
              value={quotaGroupId}
              aria-label={t('共享限流')}
              disabled={!!initial}
              onChange={(e) => {
                setQuotaGroupId(e.target.value);
                const shared = connections.find((item) => item.quotaGroupId === e.target.value);
                setConcurrency(shared?.quota.concurrency ?? 2);
                setRpm(shared?.quota.requestsPerMinute?.toString() ?? '');
                setTpm(shared?.quota.tokensPerMinute?.toString() ?? '');
              }}
            >
              <option value={id}>{t('独立连接')}</option>
              {initial &&
                initial.quotaGroupId !== id &&
                !connections.some(
                  (item) => item.id !== initial.id && item.quotaGroupId === initial.quotaGroupId,
                ) && <option value={initial.quotaGroupId}>{t('当前共享组')}</option>}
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
            {t('每分钟请求')}
            <input
              type="number"
              min={1}
              max={100000}
              value={rpm}
              disabled={!initial && quotaGroupId !== id}
              placeholder={t('不限')}
              onChange={(e) => setRpm(e.target.value)}
            />
          </label>
          <label>
            {t('每分钟 token')}
            <input
              type="number"
              min={1}
              max={100000000}
              value={tpm}
              disabled={!initial && quotaGroupId !== id}
              placeholder={t('不限')}
              onChange={(e) => setTpm(e.target.value)}
            />
          </label>
        </div>
      </details>
    </>
  );
}
