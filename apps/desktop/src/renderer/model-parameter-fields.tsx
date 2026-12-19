import { t } from './i18n.js';
import type { ModelParameters } from '../../../../packages/contracts/src/model-parameters.js';

export function ModelParameterFields({
  provider,
  value,
  onChange,
  responses = false,
}: {
  provider: 'openai' | 'anthropic' | 'google';
  value: ModelParameters;
  onChange: (value: ModelParameters) => void;
  responses?: boolean;
}) {
  const change = (key: keyof ModelParameters, raw: string) => {
    const next = { ...value };
    if (!raw) delete next[key];
    else
      Object.assign(next, {
        [key]: key === 'thinking' || key === 'reasoningEffort' ? raw : Number(raw),
      });
    if (key === 'thinking' && raw !== 'enabled') delete next.thinkingBudgetTokens;
    onChange(next);
  };
  const numeric = (
    key: 'temperature' | 'topP' | 'topK' | 'thinkingBudgetTokens',
    label: string,
    min: number,
    max: number,
    step: number | 'any',
  ) => (
    <label>
      {label}
      <input
        aria-label={label}
        type="number"
        min={min}
        max={max}
        step={step}
        placeholder={t('模型默认')}
        value={value[key] ?? ''}
        onChange={(event) => change(key, event.target.value)}
      />
    </label>
  );
  return (
    <div className="connection-parameter-grid">
      {numeric('temperature', 'Temperature', 0, 2, 'any')}
      {numeric('topP', 'Top-P', 0, 1, 'any')}
      {provider !== 'openai' && numeric('topK', 'Top-K', 1, 1000000, 1)}
      {provider !== 'openai' && (
        <label>
          {t('思考模式')}
          <select
            aria-label={t('思考模式')}
            value={value.thinking ?? ''}
            onChange={(e) => change('thinking', e.target.value)}
          >
            <option value="">{t('模型默认')}</option>
            <option value="enabled">{t('开启')}</option>
            <option value="disabled">{t('关闭')}</option>
            {provider === 'anthropic' && <option value="adaptive">{t('自适应')}</option>}
          </select>
        </label>
      )}
      {value.thinking === 'enabled' &&
        numeric('thinkingBudgetTokens', t('思考 token 上限'), 1024, 1000000, 1)}
      {provider !== 'google' && (
        <label>
          {t('推理强度')}
          <select
            aria-label={t('推理强度')}
            value={value.reasoningEffort ?? ''}
            onChange={(e) => change('reasoningEffort', e.target.value)}
          >
            <option value="">{t('模型默认')}</option>
            {(provider === 'openai'
              ? ['minimal', 'low', 'medium', 'high', 'xhigh']
              : ['low', 'medium', 'high', 'max']
            ).map((item) => (
              <option key={item}>{item}</option>
            ))}
          </select>
        </label>
      )}
      {responses && provider === 'openai' && (
        <SummaryRequestField value={value} onChange={onChange} />
      )}
    </div>
  );
}

export function SummaryRequestField({
  value,
  onChange,
}: {
  value: ModelParameters;
  onChange: (value: ModelParameters) => void;
}) {
  return (
    <label>
      {t('请求思考摘要')}
      <select
        aria-label={t('请求思考摘要')}
        value={
          value.requestReasoningSummary === undefined ? '' : String(value.requestReasoningSummary)
        }
        onChange={(event) => {
          const next = { ...value };
          if (event.target.value) next.requestReasoningSummary = event.target.value === 'true';
          else delete next.requestReasoningSummary;
          onChange(next);
        }}
      >
        <option value="">{t('模型默认')}</option>
        <option value="true">{t('自动选择最详细的摘要')}</option>
        <option value="false">{t('不主动请求')}</option>
      </select>
    </label>
  );
}
