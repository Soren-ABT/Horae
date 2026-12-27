import { t } from '../i18n.js';
import { useEffect, useRef, useState } from 'react';
import type { ModelEntrySummary } from '../../../../../packages/contracts/src/model-resources.js';
import { Icon } from '../icons.js';

export function ResourceModelTest({ model }: { model: ModelEntrySummary }) {
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const generation = useRef(0);
  useEffect(() => {
    generation.current++;
    setStatus('');
    return () => {
      generation.current++;
      if (pending.current)
        void window.horae
          .cancelModelEntryTest({ modelEntryId: model.id, expectedRevision: model.revision })
          .catch(() => {});
    };
  }, [model.id, model.revision]);
  const test = async () => {
    if (pending.current) {
      await window.horae
        .cancelModelEntryTest({ modelEntryId: model.id, expectedRevision: model.revision })
        .catch(() => {});
      return;
    }
    pending.current = true;
    setBusy(true);
    setStatus('');
    const current = generation.current;
    try {
      const result = await window.horae.testModelEntry({
        modelEntryId: model.id,
        expectedRevision: model.revision,
      });
      if (current === generation.current)
        setStatus(
          result.status === 'SUCCESS' || result.status === 'REACHABLE'
            ? t('已连通')
            : result.code === 'CANCELLED'
              ? t('已取消')
              : ((
                  {
                    AUTHENTICATION: t('密钥被拒绝，请检查密钥和模型权限'),
                    ACCOUNT_BUSY: t('本地连接配额已占用，请查看同一连接的未结束请求'),
                    RATE_LIMIT: t('服务限流，请稍后再试'),
                    TIMEOUT: t('服务响应超时'),
                    NETWORK: t('无法连接，请检查 API 地址和网络'),
                    INVALID_REQUEST: t('服务拒绝请求，请检查协议和模型 ID'),
                    CONTEXT_WINDOW_EXCEEDED: t(
                      '模型的上下文窗口已满。请减少附带材料，或切换到支持更长上下文的模型。',
                    ),
                    MODEL_MISMATCH: t('服务返回的模型与所选 ID 不符'),
                    CREDENTIAL_UNAVAILABLE: t('缺少可用密钥'),
                    CONNECTION_CHANGED: t('连接已变更，请重试'),
                    EMPTY_RESPONSE: t('服务返回了空回复'),
                    INCOMPLETE_RESPONSE: t('服务未返回完整回复'),
                    SERVER_ERROR: t('模型服务暂时不可用'),
                  } as Partial<Record<typeof result.code, string>>
                )[result.code] ?? t('连接失败')),
        );
    } catch {
      if (current === generation.current) setStatus(t('测试未完成'));
    } finally {
      pending.current = false;
      if (current === generation.current) setBusy(false);
    }
  };
  return (
    <>
      <button
        type="button"
        className="icon-button"
        aria-label={t(busy ? '取消测试 {name}' : '测试 {name}', { name: model.label })}
        title={t(busy ? '取消测试' : '发送一次短请求')}
        onClick={() => void test()}
      >
        <Icon name={busy ? 'stop' : 'plug'} size={16} />
      </button>
      {status && (
        <span className="resource-status" role="status">
          {status}
        </span>
      )}
    </>
  );
}
