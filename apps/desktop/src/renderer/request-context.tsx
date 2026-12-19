import { useEffect, useState } from 'react';
import type { ContextSummary } from '../../../../packages/contracts/src/global-memory.js';
import { locale, t } from './i18n.js';
import './request-context.css';

export function RequestContext({
  taskId,
  revision,
  branch = false,
}: {
  taskId: string;
  revision: number;
  branch?: boolean;
}) {
  const [summary, setSummary] = useState<ContextSummary | null>(null);
  const [error, setError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let active = true;
    const reload = () => setRefresh((v) => v + 1);
    window.addEventListener('horae-memory-change', reload);
    void window.horae.contextSummary({ taskId }).then(
      (next) => {
        if (active && next.taskId === taskId) {
          setSummary(next);
          setError(false);
        }
      },
      () => {
        if (active) setError(true);
      },
    );
    return () => {
      active = false;
      window.removeEventListener('horae-memory-change', reload);
    };
  }, [taskId, revision, refresh]);
  const current = summary?.taskId === taskId ? summary : null;
  const latest = current?.latest;
  const toggle = async () => {
    if (!current || saving) return;
    setSaving(true);
    try {
      await window.horae.globalMemory({
        action: 'scope',
        taskId,
        expectedRevision: current.scope.revision,
        paused: !current.scope.paused,
      });
      setRefresh((x) => x + 1);
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  };
  const content = (
    <>
      {error ? (
        <p role="alert">
          {t('未能读取最新状态。')}{' '}
          <button type="button" className="text-button" onClick={() => setRefresh((x) => x + 1)}>
            {t('重新读取')}
          </button>
        </p>
      ) : null}
      {!latest ? (
        <p>{current ? t('还没有主模型请求。') : t('读取中…')}</p>
      ) : (
        <RequestContextStats latest={latest} />
      )}
    </>
  );
  if (branch) return <div className="request-context">{content}</div>;
  return (
    <details className="panel-section request-context" open>
      <summary>{t('主模型上下文')}</summary>
      {content}
      {current && (
        <div className="rc-scope">
          <label>
            <input
              type="checkbox"
              checked={!current.scope.paused}
              disabled={saving || error}
              onChange={toggle}
            />
            {t('允许本会话使用全局记忆')}
          </label>
          <small>
            {current.enabled
              ? t('下次请求生效。可在设置中查看或修改全局记忆。')
              : t('全局记忆当前关闭。可在设置中启用。')}
          </small>
        </div>
      )}
    </details>
  );
}

export function RequestContextStats({ latest }: { latest: NonNullable<ContextSummary['latest']> }) {
  const tokens = (n: number) => t('{n} 个 token', { n: n.toLocaleString(locale()) });
  const usage = latest.reported;
  const input = usage?.input ?? latest.inputEstimate;
  const inputLabel = usage ? t('实际输入') : t('输入保守估算');
  return (
    <>
      <header>
        <strong>{latest.model}</strong>
        <small>
          {latest.architecture} · {t('第 {n} 次请求', { n: latest.ordinal })} ·{' '}
          {t(
            (
              {
                ADMITTED: '待发送',
                DISPATCHED: '已发送',
                SETTLED: '已结算',
                SUPERSEDED: '已替换',
              } as Record<string, string>
            )[latest.status] ?? latest.status,
          )}
        </small>
      </header>
      <dl className="rc-meter">
        <dt>{t('上下文预算')}</dt>
        <dd>{tokens(latest.inputCeiling)}</dd>
        <dt>{t('单次输出上限')}</dt>
        <dd>{tokens(latest.outputReserve)}</dd>
        <dt>{inputLabel}</dt>
        <dd>{tokens(input)}</dd>
        {usage?.cachedInput !== undefined && (
          <>
            <dt>{t('其中缓存读取')}</dt>
            <dd>{tokens(usage.cachedInput)}</dd>
          </>
        )}
        {usage && (
          <>
            <dt>{t('实际输出')}</dt>
            <dd>{tokens(usage.output)}</dd>
            {usage.reasoning !== undefined && (
              <>
                <dt>{t('其中思考')}</dt>
                <dd>{tokens(usage.reasoning)}</dd>
              </>
            )}
          </>
        )}
      </dl>
      <progress
        aria-label={inputLabel}
        aria-valuetext={t(
          usage ? '输入 {n} 个 token，预算 {m} 个 token' : '估算 {n} 个 token，预算 {m} 个 token',
          {
            n: input.toLocaleString(locale()),
            m: latest.inputCeiling.toLocaleString(locale()),
          },
        )}
        value={input}
        max={Math.max(1, latest.inputCeiling)}
      />
      <small>
        {latest.contextLimited
          ? t('模型的上下文窗口已满。请减少附带材料，或切换到支持更长上下文的模型。')
          : latest.outputLimited
            ? t('已用完单次输出额度。可分段生成，或在模型设置中调高输出上限。')
            : usage
              ? t('用量来自服务商。进度条显示输入占上下文窗口的比例。')
              : t('实际用量以服务商为准。压缩历史不会提高单次输出上限。')}
      </small>
      <dl>
        {latest.nativeTools !== undefined && (
          <>
            <dt>{t('调用方式')}</dt>
            <dd>{latest.nativeTools ? t('原生工具') : t('文本协议')}</dd>
          </>
        )}
        {usage && (
          <>
            <dt>{t('输入保守估算')}</dt>
            <dd>{tokens(latest.inputEstimate)}</dd>
          </>
        )}
        <dt>{t('基础上下文包')}</dt>
        <dd>
          {(latest.packetBytes / 1024).toFixed(1)} / {(latest.packetLimit / 1024).toFixed(1)} KiB
        </dd>
        <dt>{t('补充与历史消息')}</dt>
        <dd>
          {t('{n} 条全文 · {m} 条未完整载入', {
            n: latest.includedMessages,
            m: latest.omittedMessages,
          })}
        </dd>
        <dt>{t('历史摘要')}</dt>
        <dd>
          {latest.summarizedMessages
            ? t('本地提取 · {n} 条消息', { n: latest.summarizedMessages })
            : t('本次未加入')}
        </dd>
        {!!latest.omittedUsers && (
          <>
            <dt>{t('早期用户消息')}</dt>
            <dd>{t('{n} 条可回读', { n: latest.omittedUsers })}</dd>
          </>
        )}
        <dt>{t('工具结果')}</dt>
        <dd>
          {t('{n} 条全文 · {m} 条未完整载入', { n: latest.includedTools, m: latest.omittedTools })}
        </dd>
        <dt>{t('保留的原生轮次')}</dt>
        <dd>{latest.retainedTurns}</dd>
        <dt>{t('裁剪的工具结果')}</dt>
        <dd>{latest.prunedTools}</dd>
        <dt>{t('指令章节 / 显式回读')}</dt>
        <dd>
          {latest.instructions} / {latest.recalled}
        </dd>
        <dt>{t('全局记忆 / 个人经验')}</dt>
        <dd>
          {latest.globalEntries} / {latest.experienceEntries}
        </dd>
        <dt>{t('任务记忆 / 项目记忆')}</dt>
        <dd>
          {latest.taskEntries} / {latest.projectEntries}
        </dd>
        <dt>{t('额外上下文整理')}</dt>
        <dd>{latest.managed ? t('已加入') : t('未加入')}</dd>
      </dl>
      <small>
        {(latest.omittedMessages > 0 || latest.omittedTools > 0) &&
          t('未完整载入的内容可能只保留摘录或引用，也可能未随请求发送。')}{' '}
        {t(
          '以上记录来自最近一次主模型请求。首条问题作为任务目标单独保留，不计入历史消息。原生历史另计。',
        )}
      </small>
    </>
  );
}
