import {
  DEFAULT_MODEL_CONTEXT_TOKENS,
  MAX_MODEL_CONTEXT_TOKENS,
} from '../../../../packages/contracts/src/limits.js';
import { useId, useRef, useState, type ReactNode } from 'react';
import { t } from './i18n.js';
import './context-token-fields.css';

export const defaultContextTokens = DEFAULT_MODEL_CONTEXT_TOKENS;
const presets = [
  { label: '256K', tokens: defaultContextTokens },
  { label: '1M', tokens: 1_048_576 },
];

export function parseContextTokens(text: string): number | null {
  const raw = text.trim().replaceAll('，', ',');
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(raw)) return null;
  const n = Number(raw.replaceAll(',', ''));
  return n >= 1024 && n <= MAX_MODEL_CONTEXT_TOKENS ? n : null;
}

export function ContextTokenFields({
  value,
  onChange,
  children,
}: {
  value: string;
  onChange: (next: string) => void;
  children?: ReactNode;
}) {
  const field = useRef<HTMLInputElement>(null);
  const hint = useId();
  const [editing, setEditing] = useState(false);
  const tokens = parseContextTokens(value);
  const preset = presets.find((p) => p.tokens === tokens);
  return (
    <div className="context-token-fields">
      <div>
        <label>
          {t('上下文窗口')}
          <select
            aria-label={t('上下文窗口')}
            value={editing ? 'custom' : (preset?.tokens ?? 'custom')}
            aria-describedby={hint}
            onChange={(event) => {
              const next = event.target.value;
              if (next === 'custom') {
                setEditing(true);
                field.current?.focus();
                field.current?.select();
              } else {
                setEditing(false);
                onChange(next);
              }
            }}
          >
            {presets.map(({ label, tokens }) => (
              <option key={tokens} value={tokens}>
                {label}
              </option>
            ))}
            <option value="custom">{t('自定义')}</option>
          </select>
        </label>
        <label>
          {t('上下文 token 上限')}
          <input
            ref={field}
            aria-label={t('上下文 token 上限')}
            inputMode="numeric"
            autoComplete="off"
            required
            value={value}
            aria-describedby={hint}
            aria-invalid={tokens === null}
            onChange={(event) => onChange(event.target.value)}
            onBlur={() => setEditing(false)}
          />
        </label>
        {children}
      </div>
      <small id={hint} data-invalid={tokens === null || undefined}>
        {tokens === null
          ? t('请输入 1,024 到 10,000,000 之间的整数。')
          : t('请按服务商支持的窗口设置。增大上下文不会提高单次输出上限。')}
      </small>
    </div>
  );
}
