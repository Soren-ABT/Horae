import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import { locale, t, useInterfaceLanguage } from '../../i18n.js';
import { Icon } from '../../icons.js';
import { locatedTranscriptMessage, type TranscriptLocation } from '../../message-navigation.js';
import { StoredMessageContent } from './stored-message-content.js';
import { DeliveryNotice } from './delivery-notice.js';

type Message = UserTaskView['messages'][number];
const outputLimit = '回复达到模型输出上限。';
const unexecuted = '这轮回复只给出了工具请求，工具没有执行。';
const partial = '\n\n已收到的部分回复\n\n';

// These attempts are recorded as invalid, but the run can still continue.
export function isRecoveryNotice(message: Message) {
  return (
    message.role === 'assistant' &&
    message.kind === 'invalid' &&
    !message.internal &&
    !message.reasoningWorkUnitId &&
    !message.truncated &&
    (isReadRecheck(message) ||
      isFileRecheck(message) ||
      message.excerpt === '写入请求过长，未执行。将改为分段生成。' ||
      message.excerpt === '模型未返回正文。将重新生成一次。' ||
      message.excerpt === '工具请求格式有误，未执行。将重新生成。')
  );
}

function isReadRecheck(message: Message) {
  return (
    message.excerpt === '还没有完整的读取回执，正在核对源文件。' ||
    message.excerpt === 'Checking the source file for a complete read receipt.'
  );
}

function isFileRecheck(message: Message) {
  return (
    message.fileDelivery?.phase === 'RECHECK' ||
    message.excerpt === '还没有收到目标文件的写入回执，正在重新核对请求。' ||
    message.excerpt === 'No write receipt for the requested file yet. Rechecking the request.'
  );
}

// The ledger stores localized diagnoses alongside the public part of a failed
// reply. Translate only recognized system headings, never the model's text.
const diagnoses = new Set([
  outputLimit,
  '模型的上下文窗口已满。请减少附带材料，或切换到支持更长上下文的模型。',
  '模型服务拒绝生成本次回复。',
  unexecuted,
  '模型响应流未正常结束。',
  '本轮没有收到可用的模型回复。',
  '本次模型请求已中断。',
  '与模型服务的连接中断。请检查网络和 API 地址。',
  '模型服务拒绝了身份验证。请在「API 与模型」中检查此连接的 API Key 和模型权限，然后重新发送。',
  '模型服务限流。请稍后重新发送。',
  '等待模型回复超时。',
  '模型服务要求付款。请检查模型账户余额或计费设置。',
  '模型服务拒绝了请求。请检查模型 ID、API 地址和请求参数。',
  '模型服务发生错误。请稍后再试。',
]);

function diagnosisTitle(title: string) {
  const match = /（HTTP ([1-5]\d\d)）/u.exec(title);
  const key = match ? title.replace(match[0], '') : title;
  if (!diagnoses.has(key)) return;
  return match ? t('HTTP {status} · {message}', { status: match[1]!, message: t(key) }) : t(key);
}

function formatFailure(text: string) {
  if (locale() === 'zh-CN') return text;
  const split = text.indexOf(partial);
  const heading = diagnosisTitle(split === -1 ? text : text.slice(0, split));
  if (!heading) return text;
  if (split === -1) return heading;
  return heading + '\n\n' + t('已收到的部分回复') + '\n\n' + text.slice(split + partial.length);
}

function plainFailure(message: Message) {
  return (
    message.role === 'assistant' &&
    message.kind === 'invalid' &&
    !message.truncated &&
    !message.internal &&
    !message.reasoningWorkUnitId &&
    !message.reasoningSummary &&
    !message.reportRequest &&
    !message.attachments?.length &&
    !!diagnosisTitle(message.excerpt)
  );
}

function sameAttemptGroup(first: Message, next: Message) {
  return (
    plainFailure(next) &&
    first.taskId === next.taskId &&
    first.inputVersion === next.inputVersion &&
    first.contractVersion === next.contractVersion &&
    first.historical === next.historical &&
    first.modelSource?.provider === next.modelSource?.provider &&
    first.modelSource?.model === next.modelSource?.model &&
    first.modelSource?.revision === next.modelSource?.revision &&
    first.failure?.code === next.failure?.code &&
    first.failure?.status === next.failure?.status &&
    first.artifactHash === next.artifactHash &&
    first.excerpt === next.excerpt
  );
}

// Fold only adjacent copies on this page. Keep the selected record as the
// visible anchor when navigating by its exact id, sequence and artifact hash.
export function repeatedFailures(messages: Message[], target?: TranscriptLocation['source']) {
  const counts = new Map<string, number>();
  for (let i = 0; i < messages.length; i++) {
    const first = messages[i]!;
    if (!plainFailure(first)) continue;
    let anchor = first,
      count = 1;
    while (i + 1 < messages.length) {
      const next = messages[i + 1]!;
      if (next.sequence !== messages[i]!.sequence + 1 || !sameAttemptGroup(first, next)) break;
      if (locatedTranscriptMessage(next, target)) {
        counts.set(anchor.id, 0);
        anchor = next;
      } else counts.set(next.id, 0);
      count++;
      i++;
    }
    if (count > 1) counts.set(anchor.id, count);
  }
  return counts;
}

export function TranscriptFailure({
  message,
  count = 1,
  highlighted,
  side,
}: {
  message: Message;
  count?: number | undefined;
  highlighted?: boolean;
  side?: boolean;
}) {
  useInterfaceLanguage();
  if (!count || message.internal) return null;
  if (message.fileDelivery?.phase === 'UNVERIFIED')
    return <DeliveryNotice message={message} highlighted={highlighted} side={side} />;
  const recovery = isRecoveryNotice(message);
  // The live activity owns the current status. A saved recovery record does
  // not prove a particular retry ran, succeeded, or was the first attempt.
  if (recovery && !highlighted) return null;
  const base = side ? 'side-chat-entry from-assistant ' : recovery ? '' : 'composer-feedback ';
  return (
    <div
      className={
        base +
        (recovery ? 'transcript-recovery' : 'transcript-failure') +
        (highlighted ? ' search-message-target' : '')
      }
      role="status"
      aria-atomic="true"
      data-message-id={side ? undefined : message.id}
      data-message-sequence={side ? undefined : message.sequence}
      data-message-hash={side ? undefined : message.artifactHash}
      tabIndex={-1}
    >
      <Icon name={recovery ? 'refresh' : 'alert'} size={16} />
      <div className="transcript-notice-body">
        {recovery ? (
          isReadRecheck(message) ? (
            t('还没有完整的读取回执，正在核对源文件。')
          ) : isFileRecheck(message) ? (
            t('当时尚未确认保存，已请求复核。')
          ) : message.excerpt === '模型未返回正文。将重新生成一次。' ? (
            t('本轮没有收到可用的模型回复。')
          ) : (
            t('这次操作未执行。')
          )
        ) : (
          <StoredMessageContent message={message} formatText={formatFailure} />
        )}
        {(message.excerpt === outputLimit || message.excerpt.startsWith(outputLimit + partial)) && (
          <span className="failure-hint">{t('可分段生成，或在模型参数中调高输出上限。')}</span>
        )}
        {message.excerpt === unexecuted && (
          <span className="failure-hint">{t('可以补充具体要求后继续。')}</span>
        )}
      </div>
      {count > 1 && <small className="failure-count">{t('连续出现 {count} 次', { count })}</small>}
    </div>
  );
}
