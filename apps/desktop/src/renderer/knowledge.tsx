import { locale, t } from './i18n.js';
import { useEffect, useRef, useState } from 'react';
import type { KnowledgeSummary } from '../../../../packages/contracts/src/knowledge.js';
import type {
  KnowledgeCollectionPage,
  KnowledgeCollectionsPage,
} from '../../../../packages/contracts/src/user-knowledge.js';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import { projectBytes } from './project.js';
import { KnowledgeDocumentPreview } from './features/library/knowledge-document-preview.js';
import { PdfImportControl, type KnowledgeReaderScope } from './features/library/pdf-reader.js';

type Perform = (label: string, job: () => Promise<unknown>) => Promise<void>;
export function UserKnowledge({
  task,
  busy,
  perform,
}: {
  task: UserTaskView;
  busy: string;
  perform: Perform;
}) {
  const [pending, setPending] = useState<KnowledgeSummary | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const chooseButton = useRef<HTMLButtonElement>(null);
  const current = task.knowledgeCollection,
    grant = task.knowledgeGrant,
    shown = pending ?? current;
  const closed = ['ACCEPTED', 'CANCELLED'].includes(task.view.task.status);
  const active = grant?.state === 'ACTIVE' && !closed;
  const importFolder = () =>
    void perform('knowledge-import', async () => {
      const imported = await window.horae.importKnowledgeCollection();
      if (imported) {
        setPending(imported);
        setExpanded(true);
      }
    });
  const bind = (summary: KnowledgeSummary) =>
    void perform('knowledge-bind', async () => {
      await window.horae.bindUserKnowledge({
        taskId: task.view.task.id,
        expectedRevision: task.view.task.revision,
        collectionId: summary.id,
        generationHash: summary.generationHash,
      });
      setPending(null);
    });
  return (
    <section className="execution-card knowledge-card" aria-label={t('本地资料库')}>
      <details
        className="execution-disclosure"
        open={expanded}
        onToggle={(event) => setExpanded(event.currentTarget.open)}
      >
        <summary className="execution-summary">
          <div className="execution-summary-copy">
            <span className="eyebrow">{t('知识库 · 本地只读')}</span>
            <h2>{shown?.label ?? t('本地资料库')}</h2>
          </div>
          <div className="execution-summary-state">
            <span className="status neutral">
              {pending
                ? t('待绑定')
                : active
                  ? t('读取已授权')
                  : grant?.state === 'REVOKED'
                    ? t('权限已撤销')
                    : closed && grant
                      ? t('任务已结束')
                      : t('未绑定')}
            </span>
            <span className="execution-summary-meta">
              {shown
                ? t('{count} 篇资料', { count: shown.documentCount }) +
                  (shown.partial ? t(' · 部分导入') : '')
                : t('文本、Markdown 与 PDF')}
            </span>
          </div>
          <span className="execution-chevron" aria-hidden="true">
            ›
          </span>
        </summary>
        <div className="execution-details">
          <p className="project-note">
            {t(
              '独立于代码项目，供当前任务搜索与读取本地资料。支持 UTF-8 文本、Markdown 与 PDF 提取文本；不包含 OCR，也不会自动联网补充资料。',
            )}
          </p>
          {shown && (
            <>
              <dl className="project-facts">
                <div>
                  <dt>{t('已保存')}</dt>
                  <dd>
                    {t('{count} 篇', { count: shown.documentCount })} ·{' '}
                    {projectBytes(shown.totalBytes)}
                  </dd>
                </div>
                <div>
                  <dt>{t('导入范围')}</dt>
                  <dd>
                    {shown.partial ? t('部分导入') : t('已完成规则范围内导入')} ·{' '}
                    {t('排除 {count} 项', { count: shown.excludedCount })}
                  </dd>
                </div>
                <div>
                  <dt>{t('读取权限')}</dt>
                  <dd>
                    {pending
                      ? t('此资料库尚未绑定，不授予模型访问')
                      : active
                        ? t('仅搜索与分页读取已保存资料')
                        : t('当前无资料读取权限')}
                  </dd>
                </div>
              </dl>
              <KnowledgeIdentity shown={shown} />
              <KnowledgeDocuments
                key={shown.generationHash}
                summary={shown}
                scope={
                  pending
                    ? { kind: 'LIBRARY' }
                    : {
                        kind: 'TASK',
                        taskId: task.view.task.id,
                        expectedAuthorizationVersion: task.view.task.authorizationVersion,
                      }
                }
              />
            </>
          )}
          <div className="project-actions">
            {pending ? (
              <>
                <button
                  className="primary-button"
                  disabled={!!busy || !task.allowedActions.bindKnowledge}
                  onClick={() => bind(pending)}
                >
                  {t('绑定此只读资料库')}
                </button>
                <button className="text-button" disabled={!!busy} onClick={() => setPending(null)}>
                  {t('取消本次选择')}
                </button>
              </>
            ) : (
              <>
                <button
                  ref={chooseButton}
                  className="text-button"
                  disabled={!!busy || !task.allowedActions.bindKnowledge}
                  aria-expanded={choosing}
                  onClick={() => setChoosing((value) => !value)}
                >
                  {shown ? t('选择其他资料库') : t('选择已导入资料库')}
                </button>
                <button
                  className="text-button"
                  disabled={!!busy || !task.allowedActions.bindKnowledge}
                  onClick={importFolder}
                >
                  {t('导入资料文件夹')}
                </button>
                {shown && grant?.state === 'REVOKED' && (
                  <button
                    className="text-button"
                    disabled={!!busy || !task.allowedActions.bindKnowledge}
                    onClick={() => bind(shown)}
                  >
                    {t('重新绑定此资料库')}
                  </button>
                )}
                {grant?.state === 'ACTIVE' && (
                  <button
                    className="text-button"
                    disabled={!!busy || !task.allowedActions.revokeKnowledge}
                    onClick={() =>
                      void perform('knowledge-revoke', () =>
                        window.horae.revokeUserKnowledge({
                          taskId: task.view.task.id,
                          expectedRevision: task.view.task.revision,
                          expectedAuthorizationVersion: grant.authorizationVersion,
                        }),
                      )
                    }
                  >
                    {t('撤销资料访问')}
                  </button>
                )}
              </>
            )}
          </div>
          {choosing && !pending && (
            <KnowledgeCollectionPicker
              disabled={!!busy || !task.allowedActions.bindKnowledge}
              onChoose={(summary) => {
                setPending(summary);
                setChoosing(false);
              }}
              onClose={() => {
                setChoosing(false);
                chooseButton.current?.focus();
              }}
            />
          )}
          <PdfImportControl
            disabled={!!busy || !task.allowedActions.bindKnowledge}
            onSelectCollection={(summary) => {
              setPending(summary);
              setChoosing(false);
              setExpanded(true);
            }}
          />
          <p className="project-note project-disclosure">
            {t(
              '导入只保存到本机，不调用模型。绑定后，在你授权模型推进时，获准检索、读取的内容和来源信息会发送至所选模型 API。',
            )}
          </p>
          <p className="project-note">
            {t('绑定或撤销会更新任务输入并停止旧推进。撤销阻止后续读取；已发送的内容无法撤回。')}
          </p>
        </div>
      </details>
    </section>
  );
}

function KnowledgeCollectionPicker({
  disabled,
  onChoose,
  onClose,
}: {
  disabled: boolean;
  onChoose: (summary: KnowledgeSummary) => void;
  onClose: () => void;
}) {
  const [page, setPage] = useState<KnowledgeCollectionsPage | null>(null);
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    setLoading(true);
    setPage(null);
    setError('');
    void window.horae
      .listKnowledgeCollections({ offset, limit: 20 })
      .then((result) => {
        if (active) setPage(result);
      })
      .catch((failure: unknown) => {
        if (active)
          setError(failure instanceof Error ? failure.message : t('暂时无法读取资料库。'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [offset, retry]);
  return (
    <section
      className="knowledge-collection-picker"
      aria-label={t('选择已导入资料库')}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      <div className="project-pagination">
        <span>{t('选择后仍需明确绑定，不会自动开始任务。')}</span>
        <button className="text-button" onClick={onClose}>
          {t('关闭资料库选择')}
        </button>
      </div>
      {loading && <p role="status">{t('正在读取已导入资料库…')}</p>}
      {error && (
        <p role="alert">
          {error}{' '}
          <button className="text-button" onClick={() => setRetry((value) => value + 1)}>
            {t('重新读取')}
          </button>
        </p>
      )}
      {!loading && !error && page?.total === 0 && (
        <p>{t('还没有已导入资料库。可以先导入资料文件夹或 PDF。')}</p>
      )}
      {page && (
        <>
          <ul className="project-file-list">
            {page.collections.map((summary) => (
              <li key={summary.id + summary.generationHash}>
                <button
                  className="text-button"
                  disabled={disabled}
                  onClick={() => onChoose(summary)}
                >
                  {summary.label}
                </button>
                <small>
                  {t('{count} 篇', { count: summary.documentCount })} ·{' '}
                  {summary.partial ? t('部分导入') : t('已导入')} ·{' '}
                  {new Date(summary.createdAt).toLocaleString(locale())}
                </small>
              </li>
            ))}
          </ul>
          <div className="project-pagination">
            <button
              className="text-button"
              disabled={loading || offset === 0}
              onClick={() => setOffset(Math.max(0, offset - 20))}
            >
              {t('上一批资料库')}
            </button>
            <span>{t('{count} 个资料库', { count: page.total })}</span>
            <button
              className="text-button"
              disabled={loading || page.nextOffset === null}
              onClick={() => setOffset(page.nextOffset!)}
            >
              {t('下一批资料库')}
            </button>
          </div>
        </>
      )}
    </section>
  );
}

export function KnowledgeDocuments({
  summary,
  scope,
  initiallyOpen = false,
}: {
  summary: KnowledgeSummary;
  scope: KnowledgeReaderScope;
  initiallyOpen?: boolean;
}) {
  const [open, setOpen] = useState(initiallyOpen),
    [afterDocumentId, setAfter] = useState<string | undefined>();
  const [page, setPage] = useState<KnowledgeCollectionPage | null>(null),
    [loading, setLoading] = useState(false),
    [error, setError] = useState('');
  const [opened, setOpened] = useState<{
    document: KnowledgeCollectionPage['documents'][number];
    trigger: HTMLButtonElement;
  } | null>(null);
  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    void window.horae
      .getKnowledgeCollection({
        collectionId: summary.id,
        generationHash: summary.generationHash,
        limit: 50,
        ...(afterDocumentId ? { afterDocumentId } : {}),
      })
      .then((result) => {
        if (active) {
          setPage(result);
          setError('');
        }
      })
      .catch((failure: Error) => {
        if (active) setError(failure.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, summary.id, summary.generationHash, afterDocumentId]);
  return (
    <details
      className="project-manifest"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{t('查看已保存资料')}</summary>
      {loading && (
        <p className="project-note" role="status">
          {t('正在读取资料清单…')}
        </p>
      )}
      {error && (
        <p className="model-reason" role="alert">
          {error}
        </p>
      )}
      {page && (
        <>
          <ul className="project-file-list">
            {page.documents.map((document) => (
              <li key={document.id}>
                <span>{document.path}</span>
                <div className="project-file-actions">
                  <small>
                    {projectBytes(
                      document.mediaType === 'application/pdf'
                        ? document.origin.originalSize
                        : document.size,
                    )}
                  </small>
                  <button
                    className="text-button"
                    aria-label={t('查看资料 {path}', { path: document.path })}
                    onClick={(event) => {
                      setOpened({ document, trigger: event.currentTarget });
                    }}
                  >
                    {t('查看')}
                  </button>
                </div>
              </li>
            ))}
          </ul>
          <div className="project-pagination">
            <button
              className="text-button"
              disabled={loading || !afterDocumentId}
              onClick={() => setAfter(undefined)}
            >
              {t('回到首批资料')}
            </button>
            <span>{t('每页最多 50 篇')}</span>
            <button
              className="text-button"
              disabled={loading || !page.hasMore || !page.nextAfterDocumentId}
              onClick={() => setAfter(page.nextAfterDocumentId ?? undefined)}
            >
              {t('后 50 篇 →')}
            </button>
          </div>
        </>
      )}
      {opened && (
        <KnowledgeDocumentPreview
          key={JSON.stringify([summary.generationHash, opened.document.id, scope])}
          document={opened.document}
          collection={summary}
          scope={scope}
          returnFocus={opened.trigger}
          onClose={() => setOpened(null)}
        />
      )}
    </details>
  );
}

function KnowledgeIdentity({ shown }: { shown: KnowledgeSummary }) {
  return (
    <details className="project-identity">
      <summary>{t('资料版本与来源')}</summary>
      <dl className="project-facts">
        <div>
          <dt>{t('集合')}</dt>
          <dd>{shown.id}</dd>
        </div>
        <div>
          <dt>{t('资料版本')}</dt>
          <dd>{shown.generationHash}</dd>
        </div>
        <div>
          <dt>{t('创建')}</dt>
          <dd>{new Date(shown.createdAt).toLocaleString(locale())}</dd>
        </div>
        <div>
          <dt>{t('来源')}</dt>
          <dd>{t('用户本机导入 · 原件与资料版本分别保存')}</dd>
        </div>
      </dl>
      <p className="project-note">
        {t('原目录的后续修改不会自动同步；检索命中是来源线索，不能代替证据检查。')}
      </p>
    </details>
  );
}
