import { t } from '../i18n.js';
import { useEffect } from 'react';
import { useRef, useState } from 'react';
import type {
  ApiConnectionSummary,
  SaveApiConnectionInput,
} from '../../../../../packages/contracts/src/model-resources.js';
import { SaveApiConnectionInputSchema } from '../../../../../packages/contracts/src/model-resources.js';
import {
  backendUsesVault,
  plainOpenAI,
} from '../../../../../packages/contracts/src/model-backend.js';
import { resourceError } from './resource-presentation.js';
export type ApiConnectionEditorProps = {
  initial?: ApiConnectionSummary | undefined;
  connections: ApiConnectionSummary[];
  onSave: (value: SaveApiConnectionInput) => Promise<void>;
  onCancel: () => void;
};
export function useApiConnectionEditorController({
  initial,
  connections,
  onSave,
  onCancel,
}: ApiConnectionEditorProps) {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const [id] = useState(() => initial?.id ?? crypto.randomUUID());
  const [label, setLabel] = useState(initial?.label ?? '');
  const [provider, setProvider] = useState<SaveApiConnectionInput['provider'] | 'openai-chat'>(
    initial?.backend?.kind === 'openai-chat' ? 'openai-chat' : (initial?.provider ?? 'openai-chat'),
  );
  const [endpoint, setEndpoint] = useState(initial?.endpoint ?? '');
  const [apiKey, setApiKey] = useState('');
  const [quotaGroupId, setQuotaGroupId] = useState(initial?.quotaGroupId ?? id);
  const [concurrency, setConcurrency] = useState(initial?.quota.concurrency ?? 2);
  const [rpm, setRpm] = useState(initial?.quota.requestsPerMinute?.toString() ?? '');
  const [tpm, setTpm] = useState(initial?.quota.tokensPerMinute?.toString() ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const sameTarget =
    !!initial?.hasCredential &&
    (provider === initial.provider ||
      ((provider === 'openai' || provider === 'openai-chat') &&
        plainOpenAI(initial.provider, initial.backend))) &&
    endpoint.trim().replace(/\/+$/, '') === initial.endpoint.replace(/\/+$/, '');
  const save = async () => {
    if (pending.current) return;
    if (backendUsesVault(initial?.backend) && !apiKey.trim() && !sameTarget)
      return setError(t('填写该服务的 API Key。'));
    const address = endpoint.trim().replace(/\/+$/, '');
    const suffix = {
      'openai-chat': '/chat/completions',
      openai: '/responses',
      anthropic: '/v1/messages',
      google: '/v1beta/models',
    }[provider];
    const baseUrl =
      !initial && address.endsWith(suffix) ? address.slice(0, -suffix.length) : address;
    let defaultLabel: string;
    try {
      defaultLabel = new URL(baseUrl).hostname;
    } catch {
      return setError(t('请填写有效的 API 地址。'));
    }
    const parsed = SaveApiConnectionInputSchema.safeParse({
      id,
      ...(initial ? { expectedRevision: initial.revision } : {}),
      label: label.trim() || defaultLabel,
      provider: provider === 'openai-chat' ? 'openai' : provider,
      ...(provider === 'openai-chat'
        ? { openaiProtocol: 'chat-completions' }
        : provider === 'openai' && (!initial || plainOpenAI(initial.provider, initial.backend))
          ? { openaiProtocol: 'responses' }
          : initial?.backend
            ? { backend: initial.backend }
            : {}),
      endpoint: baseUrl,
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      quotaGroupId,
      quota: {
        concurrency,
        ...(rpm ? { requestsPerMinute: Number(rpm) } : {}),
        ...(tpm ? { tokensPerMinute: Number(tpm) } : {}),
      },
      enabled: initial?.enabled ?? true,
    });
    if (!parsed.success) return setError(t('请检查 API 地址和连接参数。'));
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await onSave(parsed.data);
      if (alive.current) setApiKey('');
    } catch (e) {
      if (alive.current) setError(resourceError(e));
    } finally {
      pending.current = false;
      if (alive.current) setBusy(false);
    }
  };
  return {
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
  };
}
