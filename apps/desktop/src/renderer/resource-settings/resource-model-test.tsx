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
            ? '已连通'
            : result.code === 'CANCELLED'
              ? '已取消'
              : result.code === 'AUTHENTICATION'
                ? '检查密钥'
                : '连接失败',
        );
    } catch {
      if (current === generation.current) setStatus('测试未完成');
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
        aria-label={busy ? `取消测试 ${model.label}` : `测试 ${model.label}`}
        title="发送一次短请求"
        onClick={() => void test()}
      >
        {busy ? '■' : <Icon name="activity" size={16} />}
      </button>
      {status && (
        <span className="resource-status" role="status">
          {status}
        </span>
      )}
    </>
  );
}
