import type { FileDeliveryStatus } from '../../../../../../packages/contracts/src/file-delivery.js';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import { Icon } from '../../icons.js';
import { t, useInterfaceLanguage } from '../../i18n.js';
import { StoredMessageContent } from './stored-message-content.js';

type Target = NonNullable<FileDeliveryStatus['targets']>[number];

function stateLabel(target: Target) {
  switch (target.state) {
    case 'confirmed':
      return t('已核对保存');
    case 'unverified':
      return t('未确认保存');
    case 'present_without_receipt':
      return t('文件已存在，本轮未确认写入');
    case 'changed':
      return t('文件已变更，需重新核对');
    case 'content_mismatch':
      return target.appendOnly ? t('仅保存了开头部分') : t('与指定内容不符');
  }
}

// The first paragraph is a kernel notice. Keep any actual explanation in its
// original language and preserve the full, expandable stored message.
function explanation(text: string) {
  const at = text.indexOf('\n\n');
  return at < 0 ? text : text.slice(at + 2);
}

export function DeliveryNotice({
  message,
  highlighted,
  side,
}: {
  message: UserTaskView['messages'][number];
  highlighted?: boolean | undefined;
  side?: boolean | undefined;
}) {
  useInterfaceLanguage();
  const delivery = message.fileDelivery!;
  const targets = delivery.targets ?? [];
  const confirmed = targets.filter((target) => target.state === 'confirmed').length;
  const single = targets.length === 1 ? targets[0] : undefined;
  return (
    <div
      className={
        (side ? 'side-chat-entry from-assistant ' : '') +
        'delivery-notice' +
        (highlighted ? ' search-message-target' : '')
      }
      data-message-id={side ? undefined : message.id}
      data-message-sequence={side ? undefined : message.sequence}
      data-message-hash={side ? undefined : message.artifactHash}
      tabIndex={-1}
    >
      <details open={highlighted || undefined}>
        <summary>
          <Icon name="file-search" size={16} />
          {single?.path ? <bdi title={single.path}>{single.path}</bdi> : null}
          <span role="status">
            {single
              ? stateLabel(single)
              : targets.length
                ? t('已核对保存 {done} / {total} 个文件', {
                    done: confirmed,
                    total: targets.length,
                  })
                : t('未确认保存')}
          </span>
          <Icon name="chevron" size={13} />
        </summary>
        <div className="delivery-notice-details">
          {targets.length > 1 ? (
            <ul>
              {targets.map((target, index) => (
                <li key={target.path ?? index}>
                  <bdi>{target.path ?? t('目标文件')}</bdi>
                  <span>
                    {target.state === 'confirmed' && <Icon name="check" size={13} />}
                    {stateLabel(target)}
                  </span>
                </li>
              ))}
            </ul>
          ) : single?.path ? (
            <bdi>{single.path}</bdi>
          ) : null}
          <p>
            {single?.appendOnly
              ? t('已保存的开头与要求一致。继续时请从缺失处补写。')
              : single?.state === 'present_without_receipt'
                ? t('请先核对同名文件，再决定是否修改。')
                : single?.state === 'content_mismatch' || single?.state === 'changed'
                  ? t('请核对当前文件和本轮变更，再继续修改。')
                  : delivery.resumeAtAuthorization !== undefined
                    ? t('继续任务时会先核对已保存的文件，再处理剩余内容。')
                    : t('请先核对工具记录和目标目录，再继续未完成的写入。')}
          </p>
        </div>
      </details>
      {(delivery.explanation || message.reasoningSummary) && (
        <StoredMessageContent
          message={message}
          formatText={delivery.explanation ? explanation : () => ''}
        />
      )}
    </div>
  );
}
