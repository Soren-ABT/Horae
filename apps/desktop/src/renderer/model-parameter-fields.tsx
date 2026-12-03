import type { ModelParameters } from '../../../../packages/contracts/src/model-parameters.js';

export function ModelParameterFields({
  provider,
  value,
  onChange,
}: {
  provider: 'openai' | 'anthropic' | 'google';
  value: ModelParameters;
  onChange: (value: ModelParameters) => void;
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
    step: number,
  ) => (
    <label>
      {label}
      <input
        aria-label={label}
        type="number"
        min={min}
        max={max}
        step={step}
        placeholder="模型默认"
        value={value[key] ?? ''}
        onChange={(event) => change(key, event.target.value)}
      />
    </label>
  );
  return (
    <div className="connection-parameter-grid">
      {numeric('temperature', 'Temperature', 0, 2, 0.1)}
      {numeric('topP', 'Top-P', 0, 1, 0.05)}
      {provider !== 'openai' && numeric('topK', 'Top-K', 1, 1000000, 1)}
      {provider !== 'openai' && (
        <label>
          思考模式
          <select
            aria-label="思考模式"
            value={value.thinking ?? ''}
            onChange={(e) => change('thinking', e.target.value)}
          >
            <option value="">模型默认</option>
            <option value="enabled">开启</option>
            <option value="disabled">关闭</option>
            {provider === 'anthropic' && <option value="adaptive">自适应</option>}
          </select>
        </label>
      )}
      {value.thinking === 'enabled' &&
        numeric('thinkingBudgetTokens', '思考 token 上限', 1024, 1000000, 1)}
      {provider !== 'google' && (
        <label>
          推理强度
          <select
            aria-label="推理强度"
            value={value.reasoningEffort ?? ''}
            onChange={(e) => change('reasoningEffort', e.target.value)}
          >
            <option value="">模型默认</option>
            {(provider === 'openai'
              ? ['minimal', 'low', 'medium', 'high', 'xhigh']
              : ['low', 'medium', 'high', 'max']
            ).map((item) => (
              <option key={item}>{item}</option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}
