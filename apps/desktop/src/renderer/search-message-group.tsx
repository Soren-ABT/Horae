import { t } from './i18n.js';
import type { ReactNode } from 'react';
import { bytes, type MessageGroup, type ResultRow } from './search-palette-types.js';
type MessageProps = {
  combined: boolean;
  messages: MessageGroup;
  messageTaskId: string | null;
  search: string;
  messageNextSequence: number | undefined;
  renderRow: (row: ResultRow) => ReactNode;
  onLoad: (cursor?: string) => void;
};
export function SearchMessageGroup({
  combined,
  messages,
  messageTaskId,
  search,
  messageNextSequence,
  renderRow,
  onLoad,
}: MessageProps) {
  const messagePage = messages.page;
  const newerMessages =
    messagePage &&
    (messagePage.newerMessagesAvailable ||
      (messageNextSequence !== undefined && messageNextSequence - 1 > messagePage.maxSequence));

  if (combined && !search) return null;
  if (search && !messages.loading && !messages.error) {
    // `total` is null while the kernel is still scanning, and that is "unknown",
    // not "no hits": hiding the group then makes a real match disappear.
    if (!messageTaskId) return null;
    if (messagePage?.complete && messagePage.total === 0)
      return combined ? null : (
        <p className="search-group-note" role="status">
          {t('当前对话中没有匹配的正文')}
        </p>
      );
  }
  return (
    <section
      key="messages"
      className="search-result-group search-message-group"
      aria-label={t('当前对话搜索结果')}
    >
      <header>
        <h2>{t('当前对话')}</h2>
        <span>
          {!messageTaskId
            ? t('未选择对话')
            : !search
              ? t('等待输入')
              : messages.error
                ? t('未完成')
                : messagePage?.complete
                  ? t('共 {count} 条匹配消息', {
                      count: messagePage.total ?? messagePage.matchedSoFar,
                    })
                  : messagePage
                    ? t('已发现 {count} 条匹配消息 · 尚未完成', { count: messagePage.matchedSoFar })
                    : t('准备扫描…')}
        </span>
      </header>
      {!messageTaskId ? (
        <p className="search-group-note">{t('请先打开一个已确认的对话；此处不会搜索其他任务。')}</p>
      ) : !search ? (
        <p className="search-group-note">{t('输入关键词查找这段对话的正文。')}</p>
      ) : messages.error ? (
        <div className="search-group-error" role="alert">
          <p>{messages.error}</p>
          <button type="button" onClick={() => onLoad()}>
            {t('重新搜索当前对话')}
          </button>
        </div>
      ) : (
        <>
          {messagePage && <SearchMessageProgress page={messagePage} />}
          {messages.items.map(renderRow)}
          {messages.loading && (
            <p className="search-group-note" role="status">
              {t('正在扫描当前对话…')}
            </p>
          )}
          {!messages.loading && messagePage && !messagePage.complete && !messages.items.length && (
            <p className="search-group-note">{t('已扫描部分暂未发现匹配，剩余正文尚未扫描。')}</p>
          )}
          {messagePage && (
            <div className="search-group-more search-message-more">
              <span>{newerMessages ? t('对话已更新，重新搜索可核对新增正文。') : ''}</span>
              <div>
                <button type="button" disabled={messages.loading} onClick={() => onLoad()}>
                  {t('重新搜索当前对话')}
                </button>
                {messagePage.nextCursor && (
                  <button
                    type="button"
                    disabled={messages.loading}
                    onClick={() => onLoad(messagePage.nextCursor!)}
                  >
                    {messagePage.complete ? t('载入更多匹配消息') : t('继续扫描当前对话')}
                  </button>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function SearchMessageProgress({ page: messagePage }: { page: NonNullable<MessageGroup['page']> }) {
  return (
    <div className="search-message-progress" role="status" aria-live="polite">
      <div>
        <span>
          {t('已扫描')} {messagePage.scannedSources} / {messagePage.totalSources} {t('份正文 ·')}{' '}
          {bytes(messagePage.scannedBytes)}
        </span>
        <span>{messagePage.complete ? t('扫描完成') : t('扫描尚未完成')}</span>
      </div>
      <progress
        aria-label={t('当前对话扫描进度')}
        value={messagePage.scannedSources}
        max={Math.max(1, messagePage.totalSources)}
      />
      <details>
        <summary>{t('搜索范围')}</summary>
        <p>{t('当前对话的初始目标和消息正文')}</p>
        <p>
          {t('搜索开始时：输入 v')}
          {messagePage.snapshot.inputVersion} {t('· 契约 v')}
          {messagePage.snapshot.contractVersion} {t('· 权限 v')}
          {messagePage.snapshot.authorizationVersion} {t('· 所有者')}{' '}
          {messagePage.snapshot.ownerEpoch}
          {messagePage.snapshot.cancelled ? ' ' + t('· 已取消任务的保存正文') : ''}
        </p>
      </details>
    </div>
  );
}
