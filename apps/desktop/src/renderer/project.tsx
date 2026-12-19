import { t } from './i18n.js';
import { useEffect, useState, type ReactNode } from 'react';
import type { ProjectSnapshotSummary } from '../../../../packages/contracts/src/project.js';
import {
  ProjectToolResultSchema,
  type ProjectToolResult,
} from '../../../../packages/contracts/src/project.js';
import type {
  ProjectSnapshotPage,
  UserTaskView,
} from '../../../../packages/contracts/src/user-task.js';
import {
  WorkspaceToolResultSchema,
  type WorkspaceToolResult,
} from '../../../../packages/contracts/src/workspace.js';
import {
  ExecutionToolResultSchema,
  ExecutionRequestErrorResultSchema,
  WorkspaceLogToolResultSchema,
  type ExecutionToolResult,
  type WorkspaceLogToolResult,
} from '../../../../packages/contracts/src/user-execution.js';
import { ArtifactDialog } from './workspace.js';
import {
  ResearchToolResultSchema,
  type ResearchToolResult,
} from '../../../../packages/contracts/src/research-tool.js';
import {
  KnowledgeToolResultSchema,
  type KnowledgeToolResult,
} from '../../../../packages/contracts/src/knowledge.js';

export const projectBytes = (value: number) =>
  value < 1024
    ? `${value} B`
    : value < 1024 * 1024
      ? `${(value / 1024).toFixed(1)} KiB`
      : `${(value / (1024 * 1024)).toFixed(1)} MiB`;

const projectCapabilities = {
  'project.list': '列目录',
  'project.read': '读文本',
  'project.search': '搜索',
} as const;
export function ProjectSnapshotCard({
  snapshot,
  children,
  capabilities,
}: {
  snapshot: ProjectSnapshotSummary;
  children?: ReactNode;
  capabilities?: string[];
}) {
  const granted = (
    Object.keys(projectCapabilities) as Array<keyof typeof projectCapabilities>
  ).filter((capability) => capabilities === undefined || capabilities.includes(capability));
  return (
    <section className="project-card" aria-label={t('项目快照')}>
      <div className="project-card-heading">
        <div>
          <span className="eyebrow">{t('本地项目 · 不可变快照')}</span>
          <h2>{snapshot.label}</h2>
        </div>
        <span className="status neutral">{t('只读')}</span>
      </div>
      <dl className="project-facts">
        <div>
          <dt>{t('已导入')}</dt>
          <dd>
            {snapshot.fileCount.toLocaleString()} {t('个文件 ·')}{' '}
            {projectBytes(snapshot.totalBytes)}
          </dd>
        </div>
        <div>
          <dt>{t('导入范围')}</dt>
          <dd>
            {snapshot.partial ? t('部分导入') : t('已完成规则范围内导入')}
            {snapshot.excludedCount > 0
              ? t(' · 排除 {value1} 项', {
                  value1: String(snapshot.excludedCount.toLocaleString()),
                })
              : ''}
          </dd>
        </div>
        <div>
          <dt>{t('工具范围')}</dt>
          <dd>
            {granted.length
              ? granted
                  .map((capability) => `${t(projectCapabilities[capability]!)} · ${capability}`)
                  .join(' / ')
              : t('当前无项目工具权限')}
          </dd>
        </div>
      </dl>
      <p className="project-note">
        {t('快照保留导入时逐文件捕获的内容；原目录之后的修改不会自动同步。')}
      </p>
      <p className="project-note project-disclosure">
        {t(
          '仅导入到本地。在你授权模型推进后，文件路径与获准读取、搜索的内容会发送至所选模型 API。',
        )}
      </p>
      <details className="project-identity">
        <summary>{t('快照标识与策略')}</summary>
        <dl className="project-facts">
          <div>
            <dt>{t('快照')}</dt>
            <dd>{snapshot.id}</dd>
          </div>
          <div>
            <dt>{t('清单哈希')}</dt>
            <dd>{snapshot.manifestHash}</dd>
          </div>
          <div>
            <dt>{t('策略')}</dt>
            <dd>{snapshot.policyVersion}</dd>
          </div>
        </dl>
      </details>
      <ProjectManifest key={snapshot.id} snapshotId={snapshot.id} />
      {children}
    </section>
  );
}

export function taskProjectCapabilities({ projectGrant, view }: UserTaskView) {
  if (projectGrant?.state !== 'ACTIVE' || ['ACCEPTED', 'CANCELLED'].includes(view.task.status))
    return [];
  return view.task.allowedCapabilities.filter((capability) =>
    Object.hasOwn(projectCapabilities, capability),
  );
}

function ProjectManifest({ snapshotId }: { snapshotId: string }) {
  const [open, setOpen] = useState(false);
  const [afterPath, setAfterPath] = useState<string | undefined>();
  const [page, setPage] = useState<ProjectSnapshotPage | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadingFile, setLoadingFile] = useState('');
  const [artifact, setArtifact] = useState<{
    path: string;
    trigger: HTMLButtonElement;
    content: string;
    hash: string;
    size: number;
  } | null>(null);
  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    void window.horae
      .getProjectSnapshot({ snapshotId, ...(afterPath ? { afterPath } : {}), limit: 50 })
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
  }, [snapshotId, afterPath, open]);
  return (
    <details className="project-manifest" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{t('查看已导入文件与排除范围')}</summary>
      {loading && (
        <p className="project-note" role="status">
          {t('正在读取本地清单…')}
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
            {page.entries.map((entry) => (
              <li key={entry.path}>
                <span>{entry.path}</span>
                <div className="project-file-actions">
                  <small>{projectBytes(entry.size)}</small>
                  <button
                    className="text-button"
                    aria-label={t('查看快照文件 {path}', { path: String(entry.path) })}
                    disabled={!!loadingFile || entry.size > 256 * 1024}
                    title={entry.size > 256 * 1024 ? t('本地预览最多支持 256 KiB') : undefined}
                    onClick={(event) => {
                      const trigger = event.currentTarget;
                      setLoadingFile(entry.path);
                      setError('');
                      void window.horae
                        .getArtifact(entry.artifactHash)
                        .then((result) => setArtifact({ ...result, path: entry.path, trigger }))
                        .catch((failure: Error) => setError(failure.message))
                        .finally(() => setLoadingFile(''));
                    }}
                  >
                    {loadingFile === entry.path ? t('读取中…') : t('查看')}
                  </button>
                </div>
              </li>
            ))}
          </ul>
          <div className="project-pagination">
            <button
              className="text-button"
              disabled={loading || !afterPath}
              onClick={() => setAfterPath(undefined)}
            >
              {t('回到首批文件')}
            </button>
            <span>{t('每页最多 50 项')}</span>
            <button
              className="text-button"
              disabled={loading || !page.hasMore || !page.nextAfterPath}
              onClick={() => setAfterPath(page.nextAfterPath ?? undefined)}
            >
              {t('后 50 项 →')}
            </button>
          </div>
          {page.exclusions.length > 0 && (
            <div className="project-exclusions">
              <h3>{t('未导入的范围')}</h3>
              <ul>
                {page.exclusions.map((entry, index) => (
                  <li key={index}>
                    <span>
                      {entry.reason}
                      {entry.path ? ` · ${entry.path}` : ''}
                    </span>
                    <small>
                      {entry.count} {t('项')}
                    </small>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
      {artifact && (
        <ArtifactDialog
          artifact={artifact}
          title={t('快照文件 · {path}', { path: String(artifact.path) })}
          path={artifact.path}
          returnFocus={artifact.trigger}
          onClose={() => setArtifact(null)}
        />
      )}
    </details>
  );
}

type Perform = (label: string, job: () => Promise<unknown>) => Promise<void>;

export function UserProject({
  task,
  busy,
  perform,
}: {
  task: UserTaskView;
  busy: string;
  perform: Perform;
}) {
  const [pending, setPending] = useState<ProjectSnapshotSummary | null>(null);
  const { projectGrant: grant, projectSnapshot: current, allowedActions, view } = task;
  const closed = ['ACCEPTED', 'CANCELLED'].includes(view.task.status);
  const currentCapabilities = taskProjectCapabilities(task);
  const shown = pending ?? current;
  const select = () =>
    void perform('project-import', async () => {
      const imported = await window.horae.importProjectSnapshot();
      if (imported) setPending(imported);
    });
  const bind = (snapshotId: string) =>
    void perform('project-bind', async () => {
      await window.horae.bindUserProject({
        taskId: view.task.id,
        expectedRevision: view.task.revision,
        snapshotId,
      });
      setPending(null);
    });
  return shown ? (
    <ProjectSnapshotCard
      snapshot={shown}
      {...(!pending ? { capabilities: currentCapabilities } : {})}
    >
      <div className="project-grant" role="status">
        <strong>
          {pending
            ? t('待绑定 · 尚未授予此快照访问权限')
            : grant?.state === 'ACTIVE'
              ? closed
                ? t('任务已结束，项目读取不可执行')
                : currentCapabilities.length
                  ? t('此任务的项目读取已授权')
                  : t('当前能力清单未授予项目工具')
              : t('项目读取权限已撤销')}
        </strong>
        {grant && !pending && (
          <span>
            {t('权限版本 v')}
            {grant.authorizationVersion}
          </span>
        )}
      </div>
      <div className="project-actions">
        {pending && (
          <>
            <button
              className="primary-button"
              disabled={!!busy || !allowedActions.bindProject}
              onClick={() => bind(pending.id)}
            >
              {t('绑定此只读快照')}
            </button>
            <button className="text-button" disabled={!!busy} onClick={() => setPending(null)}>
              {t('取消本次选择')}
            </button>
          </>
        )}
        {!pending && (
          <>
            <button
              className="text-button"
              disabled={!!busy || !allowedActions.bindProject}
              onClick={select}
            >
              {t('选择其他项目')}
            </button>
            {grant?.state === 'REVOKED' && (
              <button
                className="text-button"
                disabled={!!busy || !allowedActions.bindProject}
                onClick={() => bind(shown.id)}
              >
                {t('重新绑定此快照')}
              </button>
            )}
            {grant?.state === 'ACTIVE' && (
              <button
                className="text-button revoke-project"
                disabled={!!busy || !allowedActions.revokeProject}
                onClick={() =>
                  void perform('project-revoke', () =>
                    window.horae.revokeUserProject({
                      taskId: view.task.id,
                      expectedRevision: view.task.revision,
                      expectedAuthorizationVersion: grant.authorizationVersion,
                    }),
                  )
                }
              >
                {t('撤销项目访问')}
              </button>
            )}
          </>
        )}
      </div>
      <p className="project-note">
        {t(
          '绑定或撤销会更新输入版本并停止旧推进，不自动调用模型。撤销停止后续项目读取；已发送的内容不能撤回，历史记录保留。',
        )}
      </p>
    </ProjectSnapshotCard>
  ) : (
    <section className="project-card project-empty">
      <div>
        <h2>{t('尚未绑定项目')}</h2>
        <p>{t('可选择本地项目，导入后明确绑定只读快照。选择与导入不发起网络请求。')}</p>
      </div>
      <button
        className="text-button"
        disabled={!!busy || !allowedActions.bindProject}
        onClick={select}
      >
        {t('选择并导入项目 ↗')}
      </button>
    </section>
  );
}

const toolLabels = {
  'tools.discover': '查看可用工具',
  'context.inspect': '检查当前上下文',
  'objects.list': '查看已保存对象',
  'objects.read': '读取已保存对象',
  'objects.assess': '分析条件变化',
  'objects.transform': '计算与处理数据',
  'procedures.read': '读取过程经验',
  'procedures.apply': '应用过程经验',
  'research.view.read': '读取分配的研究材料',
  'research.patch.propose': '提出研究修改',
  'research.read': '读取科研证据包',
  'research.propose': '提交科研证据包',
  'research.patch': '更新科研证据包',
  'research.check': '核验科研证据',
  'project.list': '列出项目文件',
  'project.read': '读取项目文本',
  'project.search': '搜索项目内容',
  'workspace.list': '列出工作副本文件',
  'workspace.read': '读取工作副本文本',
  'workspace.search': '搜索工作副本',
  'workspace.edit': '修改工作副本',
  'workspace.run': '隔离执行工作副本',
  'workspace.log': '读取已保存日志',
  'knowledge.search': '检索本地资料',
  'knowledge.read': '读取资料原件',
  'net.search': '网页搜索',
  'mcp.catalog': '查看 MCP 工具',
  'mcp.call': '调用 MCP 工具',
};
const toolStates: Record<string, string> = {
  QUEUED: '等待执行',
  DISPATCHED: '执行已派发',
  RECOVERY_REQUIRED: '等待恢复',
  SUCCEEDED: '已返回结果',
  FAILED: '工具返回错误',
  CANCELLED: '已取消',
  STALE: '旧权限或输入版本',
};
function renderKnowledgeResult(result: KnowledgeToolResult): string {
  const payload = result.payload;
  const body =
    payload.kind === 'search'
      ? t('查询：{query}\n共 {totalMatches} 项匹配{value3}\n\n{value4}', {
          query: String(payload.query),
          totalMatches: String(payload.totalMatches),
          value3: String(result.truncated ? ' ' + t('· 返回页未包含全部匹配') : ''),
          value4: String(
            payload.hits
              .map((hit) =>
                t(
                  '{title}\n{path}:{startLine}–{endLine}\n{excerpt}\n文档 {documentId}\n原件 {artifactHash}',
                  {
                    title: String(hit.title),
                    path: String(hit.path),
                    startLine: String(hit.startLine),
                    endLine: String(hit.endLine),
                    excerpt: String(hit.excerpt),
                    documentId: String(hit.documentId),
                    artifactHash: String(hit.artifactHash),
                  },
                ),
              )
              .join('\n\n'),
          ),
        })
      : payload.kind === 'read'
        ? t(
            '{path}:{startLine}–{endLine}\n字节 {offsetBytes} 起 · 本页 {bytesRead} / 已保存 {totalBytes} 字节\n\n{content}',
            {
              path: String(payload.path),
              startLine: String(payload.startLine),
              endLine: String(payload.endLine),
              offsetBytes: String(payload.offsetBytes),
              bytesRead: String(payload.bytesRead),
              totalBytes: String(payload.totalBytes),
              content: String(payload.content),
            },
          )
        : `${payload.code}\n${payload.message}`;
  return t(
    '资料集合 {collectionId}\n资料版本 {generationHash}\n结果 {status}\n本地资料库返回的来源材料，尚不构成独立验证。\n\n{body}\n\n来源\n{value5}',
    {
      collectionId: String(result.collectionId),
      generationHash: String(result.generationHash),
      status: String(result.status),
      body: String(body),
      value5: String(
        result.sourceRefs
          .map(
            (ref) =>
              `${ref.path} · ${ref.artifactHash}${ref.startLine ? t(' · 行 {startLine}–{endLine}', { startLine: String(ref.startLine), endLine: String(ref.endLine) }) : ''}`,
          )
          .join('\n'),
      ),
    },
  );
}

function renderToolResult(
  result:
    | ProjectToolResult
    | WorkspaceToolResult
    | ExecutionToolResult
    | WorkspaceLogToolResult
    | KnowledgeToolResult
    | ResearchToolResult,
  toolName: string,
): string {
  if ('research' in result) {
    const payload = result.payload;
    const body =
      payload.kind === 'error'
        ? `${payload.code}\n${payload.message}`
        : payload.kind === 'check'
          ? t(
              '检查 {checkId}\n检查原件 {checkArtifactHash}\n有限覆盖可交付：{value3}\n未验证：{value4}',
              {
                checkId: String(payload.checkId),
                checkArtifactHash: String(payload.checkArtifactHash),
                value3: String(payload.deliveryEligible ? t('是') : t('否')),
                value4: String(payload.unknownCoverage.join(t('、'))),
              },
            )
          : payload.kind === 'dossier'
            ? t('证据包 {id} · v{revision}\n原件 {artifactHash}', {
                id: String(payload.dossier.id),
                revision: String(payload.dossier.revision),
                artifactHash: String(payload.dossier.artifactHash),
              })
            : JSON.stringify(payload.page, null, 2);
    return t(
      '科研证据操作 {status}\n策略 v{policyRevision}\n来源核验扫描 {scannedBytes} B · {physicalReads} 次读取{value5}\n此结果只表示记录或有限检查，不是科学结论或人工接受。\n\n{body}',
      {
        status: String(result.status),
        policyRevision: String(result.research.policyRevision),
        scannedBytes: String(result.scannedBytes),
        physicalReads: String(result.physicalReads),
        value5: String(
          result.pdfOriginalBytes === undefined
            ? ''
            : t('\nPDF 原件 {pdfOriginalBytes} B · {pdfOriginalReads} 次读取', {
                pdfOriginalBytes: String(result.pdfOriginalBytes),
                pdfOriginalReads: String(result.pdfOriginalReads),
              }),
        ),
        body: String(body),
      },
    );
  }
  if ('collectionId' in result) return renderKnowledgeResult(result);
  const payload = result.payload;
  const body =
    payload.kind === 'execution_log'
      ? t(
          '读取已保存日志 · 未重新执行命令\n运行 {jobId}\n{value2} · 字节 {offsetBytes} 起 · 本页 {bytesRead} / 已保存 {totalBytes} 字节\n来源副本 {sourceWorkspaceRevisionHash}\n来源输入 v{sourceInputVersion} · 契约 v{sourceContractVersion} · 权限 v{sourceAuthorizationVersion}\n日志原件 {artifactHash}\nUTF-8 替换解码 · 完整性未独立证明（{completeness}）{value12}\n{value13}\n\n{content}',
          {
            jobId: String(payload.jobId),
            value2: String(payload.stream === 'stdout' ? t('标准输出') : t('标准错误')),
            offsetBytes: String(payload.offsetBytes),
            bytesRead: String(payload.bytesRead),
            totalBytes: String(payload.totalBytes),
            sourceWorkspaceRevisionHash: String(payload.sourceWorkspaceRevisionHash),
            sourceInputVersion: String(payload.sourceInputVersion),
            sourceContractVersion: String(payload.sourceContractVersion),
            sourceAuthorizationVersion: String(payload.sourceAuthorizationVersion),
            artifactHash: String(payload.artifactHash),
            completeness: String(payload.completeness),
            value12: String(payload.truncated ? ' ' + t('· 原始捕获已截断') : ''),
            value13: String(
              payload.nextOffsetBytes === null
                ? t('已到保存字节末尾')
                : t('下一段起点 {nextOffsetBytes}', {
                    nextOffsetBytes: String(payload.nextOffsetBytes),
                  }),
            ),
            content: String(payload.content),
          },
        )
      : payload.kind === 'execution'
        ? t(
            '运行 {jobId}\n结果 {outcome} · 退出码 {value3}\n日志完整性未独立证明；此回执不是验证通过证据。\n\n标准输出\n{stdout}\n\n标准错误\n{stderr}',
            {
              jobId: String(payload.jobId),
              outcome: String(payload.outcome),
              value3: String(payload.exitCode ?? t('未知')),
              stdout: String(payload.stdout),
              stderr: String(payload.stderr),
            },
          )
        : payload.kind === 'edit'
          ? t('工具生成的修订 {nextRevisionHash}\n修订包含 {writtenBytes} 字节\n{value3}', {
              nextRevisionHash: String(payload.nextRevisionHash),
              writtenBytes: String(payload.writtenBytes),
              value3: String(
                payload.changes
                  .map(
                    (change) =>
                      `${change.path} · ${change.beforeHash ?? t('不存在')} → ${change.afterHash ?? t('已删除')}`,
                  )
                  .join('\n'),
              ),
            })
          : payload.kind === 'read'
            ? t('{path} · 字节 {offsetBytes} 起 · {bytesRead} 字节\n\n{text}', {
                path: String(payload.path),
                offsetBytes: String(payload.offsetBytes),
                bytesRead: String(payload.bytesRead),
                text: String(payload.text),
              })
            : payload.kind === 'list'
              ? payload.entries
                  .map(
                    (entry) =>
                      `${entry.path} · ${projectBytes(entry.size)} · ${entry.artifactHash}`,
                  )
                  .join('\n')
              : payload.kind === 'search'
                ? payload.matches
                    .map((match) => `${match.path}:${match.line}\n${match.excerpt}`)
                    .join('\n\n')
                : `${toolName === 'workspace.run' && ['INVALID_REQUEST', 'CONFLICT'].includes(result.status) ? t('请求未执行 · 可修正 没有创建运行任务。修正参数后可在剩余授权内再次提出请求。') + '\n\n' : ''}${payload.code}\n${payload.message}`;
  return t(
    '快照 {snapshotId}\n清单 {manifestHash}\n结果 {status}{value4}\n\n{body}\n\n来源\n{value6}',
    {
      snapshotId: String(result.snapshotId),
      manifestHash: String(result.manifestHash),
      status: String(result.status),
      value4: String(result.truncated ? ' ' + t('· 返回内容已截断') : ''),
      body: String(body),
      value6: String(
        result.sourceRefs.map((ref) => `${ref.path} · ${ref.artifactHash}`).join('\n'),
      ),
    },
  );
}
function receiptStatus(request: UserTaskView['toolRequests'][number]) {
  if (request.call.name === 'workspace.edit') {
    if (request.state === 'STALE') return t('已过期 · 编辑未应用');
    if (request.resultStatus && request.resultStatus !== 'OK')
      return t('编辑未应用 ·') + ' ' + request.resultStatus;
  }
  if (
    request.call.name === 'workspace.run' &&
    ['INVALID_REQUEST', 'CONFLICT'].includes(request.resultStatus ?? '')
  )
    return t('请求未执行 · 可修正');
  const label = toolStates[request.state];
  return label ? t(label) : request.state;
}

export function ProjectToolHistory({
  task,
  busy,
  perform,
}: {
  task: UserTaskView;
  busy: string;
  perform: Perform;
}) {
  const [artifact, setArtifact] = useState<{
    content: string;
    sourceText: string;
    trigger: HTMLButtonElement;
    hash: string;
    size: number;
  } | null>(null);
  if (!task.totalTools) return null;
  return (
    <section className="project-tool-history" aria-label={t('工具回执')}>
      <div className="section-heading">
        <h2>{t('工具回执')}</h2>
        <span>
          {t('最近')} {task.toolRequests.length} / {task.totalTools} {t('次')}
        </span>
      </div>
      {task.toolRequests.map((request) => (
        <details className="tool-receipt" key={request.id}>
          <summary className="tool-receipt-heading">
            <strong>{t(toolLabels[request.call.name]!)}</strong>
            <span>
              {receiptStatus(request)}
              {request.historical ? ' ' + t('· 历史版本') : ''}
            </span>
          </summary>
          <p>
            {request.call.name === 'knowledge.read'
              ? t('文档 {documentId} · 字节 {offsetBytes} 起', {
                  documentId: String(request.call.arguments.documentId),
                  offsetBytes: String(request.call.arguments.offsetBytes),
                })
              : request.call.name === 'workspace.log'
                ? t('{value1} · 字节 {offsetBytes} 起 · {jobId}', {
                    value1: String(
                      request.call.arguments.stream === 'stdout' ? t('标准输出') : t('标准错误'),
                    ),
                    offsetBytes: String(request.call.arguments.offsetBytes),
                    jobId: String(request.call.arguments.jobId),
                  })
                : request.call.name === 'workspace.run'
                  ? JSON.stringify(request.call.arguments.argv)
                  : request.call.name === 'workspace.edit'
                    ? request.call.arguments.edits.map((edit) => edit.path).join(' · ')
                    : request.call.name === 'project.read' || request.call.name === 'workspace.read'
                      ? request.call.arguments.path
                      : request.call.name === 'knowledge.search' ||
                          request.call.name === 'net.search'
                        ? `“${request.call.arguments.query}”`
                        : request.call.name === 'project.search' ||
                            request.call.name === 'workspace.search'
                          ? `“${request.call.arguments.query}”${request.call.arguments.pathPrefix ? ` · ${request.call.arguments.pathPrefix}` : ''}`
                          : request.call.name === 'project.list' ||
                              request.call.name === 'workspace.list'
                            ? (request.call.arguments.pathPrefix ?? t('快照根目录'))
                            : request.call.name === 'research.read'
                              ? t('证据包 {section} · 从第 {value2} 项读取', {
                                  section: String(request.call.arguments.section),
                                  value2: String(request.call.arguments.offset + 1),
                                })
                              : t('当前根任务的科研证据包')}
          </p>
          <p className="project-note">
            {t('输入 v')}
            {request.inputVersion} {t('· 权限 v')}
            {request.authorizationVersion}
            {request.resultStatus
              ? t(' · 结果 {resultStatus}', { resultStatus: String(request.resultStatus) })
              : ''}
            {request.truncated ? ' ' + t('· 预览已截断') : ''}
          </p>
          {request.reason && (
            <details className="tool-diagnostic">
              <summary>{t('请求诊断')}</summary>
              <p>{request.reason}</p>
            </details>
          )}
          {request.resultArtifactHash && (
            <button
              className="text-button"
              disabled={!!busy}
              onClick={(event) => {
                const trigger = event.currentTarget;
                void perform('project-result', async () => {
                  const result = await window.horae.getArtifact(request.resultArtifactHash!);
                  setArtifact({
                    ...result,
                    trigger,
                    sourceText: result.content,
                    content:
                      (request.call.name === 'workspace.edit' && request.state === 'STALE'
                        ? t('历史执行回执，候选编辑未应用。') + '\n\n'
                        : '') +
                      renderToolResult(
                        request.call.name.startsWith('research.')
                          ? ResearchToolResultSchema.parse(JSON.parse(result.content))
                          : request.call.name.startsWith('knowledge.')
                            ? KnowledgeToolResultSchema.parse(JSON.parse(result.content))
                            : request.call.name === 'workspace.log'
                              ? WorkspaceLogToolResultSchema.parse(JSON.parse(result.content))
                              : request.call.name === 'workspace.run'
                                ? ['INVALID_REQUEST', 'CONFLICT'].includes(
                                    request.resultStatus ?? '',
                                  )
                                  ? ExecutionRequestErrorResultSchema.parse(
                                      JSON.parse(result.content),
                                    )
                                  : ExecutionToolResultSchema.parse(JSON.parse(result.content))
                                : request.call.name.startsWith('workspace.')
                                  ? WorkspaceToolResultSchema.parse(JSON.parse(result.content))
                                  : ProjectToolResultSchema.parse(JSON.parse(result.content)),
                        request.call.name,
                      ),
                  });
                });
              }}
            >
              {t('查看工具产物 ↗')}
            </button>
          )}
        </details>
      ))}
      <p className="project-note">
        {t('本地工具实际分配')} {task.toolBudget.callsAllocated} {t('次 · 已扫描')}{' '}
        {projectBytes(task.toolBudget.scannedBytesUsed)} {t('· 已记录结果')}{' '}
        {projectBytes(task.toolBudget.resultBytesUsed)}
        {t('。工具回执不代表模型结论已验证。')}
      </p>
      {artifact && (
        <ArtifactDialog
          artifact={artifact}
          sourceText={artifact.sourceText}
          returnFocus={artifact.trigger}
          title={t('工具产物')}
          onClose={() => setArtifact(null)}
        />
      )}
    </section>
  );
}
