import { useEffect, useState } from 'react';
import { t } from '../../i18n.js';
import { Icon } from '../../icons.js';
import { toast } from '../../ui/toast.js';
import './tool-detail.css';

export function CopyText({
  text,
  label: action,
  hint,
}: {
  text: string;
  label: string;
  hint?: string | undefined;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timeout = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(timeout);
  }, [copied]);
  const label = copied ? t('已复制') : action;
  return (
    <button
      type="button"
      disabled={!text}
      aria-label={label}
      aria-description={hint}
      title={copied ? label : (hint ?? label)}
      onClick={() =>
        void window.horae
          .copyText({ text })
          .then(() => setCopied(true))
          .catch((error) =>
            toast({ title: t('复制失败'), description: String(error), tone: 'error' }),
          )
      }
    >
      <Icon name={copied ? 'check' : 'copy'} size={15} />
      <span className="sr-only" role="status">
        {copied ? label : ''}
      </span>
    </button>
  );
}

export function WrapText({
  wrapped,
  setWrapped,
  target,
  label,
}: {
  wrapped: boolean;
  setWrapped: (wrap: boolean) => void;
  target: string;
  label: string;
}) {
  return (
    <button
      type="button"
      className="command-wrap"
      aria-label={label}
      aria-pressed={wrapped}
      aria-controls={target}
      title={wrapped ? t('取消自动换行') : t('自动换行')}
      onClick={() => setWrapped(!wrapped)}
    >
      <Icon name="wrap" size={15} />
    </button>
  );
}

const reasons = new Map([
  ['TOOL_RULE_VETO', '此操作被工具规则阻止。'],
  ['TOOL_RULE_APPROVAL_DISABLED', '此操作需要审批，当前已关闭审批。'],
  ['TOOL_DENIED_BY_POLICY', '当前策略不允许此操作。'],
  ['SANDBOX_DENIED', '此操作超出沙箱授权范围。'],
  ['APPROVAL_STALE', '审批已过期。'],
  ['APPROVAL_DENIED', '此请求未获批准。'],
  ['AUTHORIZATION_CHANGED', '运行权限已更改。'],
  ['EXECUTION_DEADLINE', '已达到运行时限。'],
  ['ENVIRONMENT_UNAVAILABLE', '运行环境不可用。'],
  ['START_OUTCOME_UNCERTAIN', '无法确认命令是否已启动。'],
  ['STALE_WORKSPACE', '这次请求使用了旧版本的工作副本。'],
  ['EXECUTION_CWD_NOT_IN_SNAPSHOT', '当前工作副本中没有这个工作目录。'],
  ['EXECUTION_BUDGET_EXHAUSTED', '本次任务的运行额度已用完。'],
  ['EXECUTION_NOT_AUTHORIZED', '此任务尚未授权执行'],
  ['EXECUTION_LOCATION_REVOKED', '运行位置已更改。'],
]);

export function readableReason(reason: string) {
  const known = reasons.get(reason);
  return known ? t(known) : reason;
}
