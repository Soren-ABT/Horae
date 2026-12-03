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
    <section className="project-card" aria-label="项目快照">
      <div className="project-card-heading">
        <div>
          <span className="eyebrow">本地项目 · 不可变快照</span>
          <h2>{snapshot.label}</h2>
        </div>
        <span className="status neutral">只读</span>
      </div>
      <dl className="project-facts">
        <div>
          <dt>已导入</dt>
          <dd>
            {snapshot.fileCount.toLocaleString()} 个文件 · {projectBytes(snapshot.totalBytes)}
          </dd>
        </div>
        <div>
          <dt>导入范围</dt>
          <dd>
            {snapshot.partial ? '部分导入' : '已完成规则范围内导入'}
            {snapshot.excludedCount > 0
              ? ` · 排除 ${snapshot.excludedCount.toLocaleString()} 项`
              : ''}
          </dd>
        </div>
        <div>
          <dt>工具范围</dt>
          <dd>
            {granted.length
              ? granted
                  .map((capability) => `${projectCapabilities[capability]} · ${capability}`)
                  .join(' / ')
              : '当前无项目工具权限'}
          </dd>
        </div>
      </dl>
      <p className="project-note">快照保留导入时逐文件捕获的内容；原目录之后的修改不会自动同步。</p>
      <p className="project-note project-disclosure">
        仅导入到本地。在你授权模型推进后，文件路径与获准读取、搜索的内容会发送至所选模型 API。
      </p>
      <details className="project-identity">
        <summary>快照标识与策略</summary>
        <dl className="project-facts">
          <div>
            <dt>快照</dt>
            <dd>{snapshot.id}</dd>
          </div>
          <div>
            <dt>清单哈希</dt>
            <dd>{snapshot.manifestHash}</dd>
          </div>
          <div>
            <dt>策略</dt>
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
      <summary>查看已导入文件与排除范围</summary>
      {loading && (
        <p className="project-note" role="status">
          正在读取本地清单…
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
                    aria-label={`查看快照文件 ${entry.path}`}
                    disabled={!!loadingFile || entry.size > 256 * 1024}
                    title={entry.size > 256 * 1024 ? '本地预览最多支持 256 KiB' : undefined}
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
                    {loadingFile === entry.path ? '读取中…' : '查看'}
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
              回到首批文件
            </button>
            <span>每页最多 50 项</span>
            <button
              className="text-button"
              disabled={loading || !page.hasMore || !page.nextAfterPath}
              onClick={() => setAfterPath(page.nextAfterPath ?? undefined)}
            >
              后 50 项 →
            </button>
          </div>
          {page.exclusions.length > 0 && (
            <div className="project-exclusions">
              <h3>未导入的范围</h3>
              <ul>
                {page.exclusions.map((entry, index) => (
                  <li key={index}>
                    <span>
                      {entry.reason}
                      {entry.path ? ` · ${entry.path}` : ''}
                    </span>
                    <small>{entry.count} 项</small>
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
          title={`快照文件 · ${artifact.path}`}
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
            ? '待绑定 · 尚未授予此快照访问权限'
            : grant?.state === 'ACTIVE'
              ? closed
                ? '任务已结束，项目读取不可执行'
                : currentCapabilities.length
                  ? '此任务的项目读取已授权'
                  : '当前能力清单未授予项目工具'
              : '项目读取权限已撤销'}
        </strong>
        {grant && !pending && <span>权限版本 v{grant.authorizationVersion}</span>}
      </div>
      <div className="project-actions">
        {pending && (
          <>
            <button
              className="primary-button"
              disabled={!!busy || !allowedActions.bindProject}
              onClick={() => bind(pending.id)}
            >
              绑定此只读快照
            </button>
            <button className="text-button" disabled={!!busy} onClick={() => setPending(null)}>
              取消本次选择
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
              选择其他项目
            </button>
            {grant?.state === 'REVOKED' && (
              <button
                className="text-button"
                disabled={!!busy || !allowedActions.bindProject}
                onClick={() => bind(shown.id)}
              >
                重新绑定此快照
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
                撤销项目访问
              </button>
            )}
          </>
        )}
      </div>
      <p className="project-note">
        绑定或撤销会更新输入版本并停止旧推进，不自动调用模型。撤销停止后续项目读取；已发送的内容不能撤回，历史记录保留。
      </p>
    </ProjectSnapshotCard>
  ) : (
    <section className="project-card project-empty">
      <div>
        <h2>尚未绑定项目</h2>
        <p>可选择本地项目，导入后明确绑定只读快照。选择与导入不发起网络请求。</p>
      </div>
      <button
        className="text-button"
        disabled={!!busy || !allowedActions.bindProject}
        onClick={select}
      >
        选择并导入项目 ↗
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
          ? `检查 ${payload.checkId}\n检查原件 ${payload.checkArtifactHash}\n有限覆盖可交付：${payload.deliveryEligible ? '是' : '否'}\n未验证：${payload.unknownCoverage.join('、')}`
          : payload.kind === 'dossier'
            ? `证据包 ${payload.dossier.id} · v${payload.dossier.revision}\n原件 ${payload.dossier.artifactHash}`
            : JSON.stringify(payload.page, null, 2);
    return `科研证据操作 ${result.status}\n策略 v${result.research.policyRevision}\n来源核验扫描 ${result.scannedBytes} B · ${result.physicalReads} 次读取${result.pdfOriginalBytes === undefined ? '' : `\nPDF 原件 ${result.pdfOriginalBytes} B · ${result.pdfOriginalReads} 次读取`}\n此结果只表示记录或有限检查，不是科学结论或人工接受。\n\n${body}`;
  }
  if ('collectionId' in result) {
    const payload = result.payload;
    const body =
      payload.kind === 'search'
        ? `查询：${payload.query}\n共 ${payload.totalMatches} 项匹配${result.truncated ? ' · 返回页未包含全部匹配' : ''}\n\n${payload.hits.map((hit) => `${hit.title}\n${hit.path}:${hit.startLine}–${hit.endLine}\n${hit.excerpt}\n文档 ${hit.documentId}\n原件 ${hit.artifactHash}`).join('\n\n')}`
        : payload.kind === 'read'
          ? `${payload.path}:${payload.startLine}–${payload.endLine}\n字节 ${payload.offsetBytes} 起 · 本页 ${payload.bytesRead} / 已保存 ${payload.totalBytes} 字节\n\n${payload.content}`
          : `${payload.code}\n${payload.message}`;
    return `资料集合 ${result.collectionId}\n资料版本 ${result.generationHash}\n结果 ${result.status}\n本地资料库返回的来源材料，尚不构成独立验证。\n\n${body}\n\n来源\n${result.sourceRefs.map((ref) => `${ref.path} · ${ref.artifactHash}${ref.startLine ? ` · 行 ${ref.startLine}–${ref.endLine}` : ''}`).join('\n')}`;
  }
  const payload = result.payload;
  const body =
    payload.kind === 'execution_log'
      ? `读取已保存日志 · 未重新执行命令\n运行 ${payload.jobId}\n${payload.stream === 'stdout' ? '标准输出' : '标准错误'} · 字节 ${payload.offsetBytes} 起 · 本页 ${payload.bytesRead} / 已保存 ${payload.totalBytes} 字节\n来源副本 ${payload.sourceWorkspaceRevisionHash}\n来源输入 v${payload.sourceInputVersion} · 契约 v${payload.sourceContractVersion} · 权限 v${payload.sourceAuthorizationVersion}\n日志原件 ${payload.artifactHash}\nUTF-8 替换解码 · 完整性未独立证明（${payload.completeness}）${payload.truncated ? ' · 原始捕获已截断' : ''}\n${payload.nextOffsetBytes === null ? '已到保存字节末尾' : `下一段起点 ${payload.nextOffsetBytes}`}\n\n${payload.content}`
      : payload.kind === 'execution'
        ? `运行 ${payload.jobId}\n结果 ${payload.outcome} · 退出码 ${payload.exitCode ?? '未知'}\n日志完整性未独立证明；此回执不是验证通过证据。\n\n标准输出\n${payload.stdout}\n\n标准错误\n${payload.stderr}`
        : payload.kind === 'edit'
          ? `新版本 ${payload.nextRevisionHash}\n写入 ${payload.writtenBytes} bytes\n${payload.changes.map((change) => `${change.path} · ${change.beforeHash ?? '不存在'} → ${change.afterHash ?? '已删除'}`).join('\n')}`
          : payload.kind === 'read'
            ? `${payload.path} · 字节 ${payload.offsetBytes} 起 · ${payload.bytesRead} 字节\n\n${payload.text}`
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
                : `${toolName === 'workspace.run' && ['INVALID_REQUEST', 'CONFLICT'].includes(result.status) ? '请求未执行 · 可修正\n没有创建运行任务。修正参数后可在剩余授权内再次提出请求。\n\n' : ''}${payload.code}\n${payload.message}`;
  return `快照 ${result.snapshotId}\n清单 ${result.manifestHash}\n结果 ${result.status}${result.truncated ? ' · 返回内容已截断' : ''}\n\n${body}\n\n来源\n${result.sourceRefs.map((ref) => `${ref.path} · ${ref.artifactHash}`).join('\n')}`;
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
    <section className="project-tool-history" aria-label="工具回执">
      <div className="section-heading">
        <h2>工具回执</h2>
        <span>
          最近 {task.toolRequests.length} / {task.totalTools} 次
        </span>
      </div>
      {task.toolRequests.map((request) => (
        <details className="tool-receipt" key={request.id}>
          <summary className="tool-receipt-heading">
            <strong>{toolLabels[request.call.name]}</strong>
            <span>
              {request.call.name === 'workspace.run' &&
              ['INVALID_REQUEST', 'CONFLICT'].includes(request.resultStatus ?? '')
                ? '请求未执行 · 可修正'
                : (toolStates[request.state] ?? request.state)}
              {request.historical ? ' · 历史版本' : ''}
            </span>
          </summary>
          <p>
            {request.call.name === 'knowledge.read'
              ? `文档 ${request.call.arguments.documentId} · 字节 ${request.call.arguments.offsetBytes} 起`
              : request.call.name === 'workspace.log'
                ? `${request.call.arguments.stream === 'stdout' ? '标准输出' : '标准错误'} · 字节 ${request.call.arguments.offsetBytes} 起 · ${request.call.arguments.jobId}`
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
                            ? (request.call.arguments.pathPrefix ?? '快照根目录')
                            : request.call.name === 'research.read'
                              ? `证据包 ${request.call.arguments.section} · 从第 ${request.call.arguments.offset + 1} 项读取`
                              : '当前根任务的科研证据包'}
          </p>
          <p className="project-note">
            输入 v{request.inputVersion} · 权限 v{request.authorizationVersion}
            {request.resultStatus ? ` · 结果 ${request.resultStatus}` : ''}
            {request.truncated ? ' · 预览已截断' : ''}
          </p>
          {request.reason && (
            <details className="tool-diagnostic">
              <summary>请求诊断</summary>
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
                    content: renderToolResult(
                      request.call.name.startsWith('research.')
                        ? ResearchToolResultSchema.parse(JSON.parse(result.content))
                        : request.call.name.startsWith('knowledge.')
                          ? KnowledgeToolResultSchema.parse(JSON.parse(result.content))
                          : request.call.name === 'workspace.log'
                            ? WorkspaceLogToolResultSchema.parse(JSON.parse(result.content))
                            : request.call.name === 'workspace.run'
                              ? ['INVALID_REQUEST', 'CONFLICT'].includes(request.resultStatus ?? '')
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
              查看工具产物 ↗
            </button>
          )}
        </details>
      ))}
      <p className="project-note">
        本地工具实际分配 {task.toolBudget.callsAllocated} 次 · 已扫描{' '}
        {projectBytes(task.toolBudget.scannedBytesUsed)} · 已记录结果{' '}
        {projectBytes(task.toolBudget.resultBytesUsed)}。工具回执不代表模型结论已验证。
      </p>
      {artifact && (
        <ArtifactDialog
          artifact={artifact}
          sourceText={artifact.sourceText}
          returnFocus={artifact.trigger}
          title="工具产物"
          onClose={() => setArtifact(null)}
        />
      )}
    </section>
  );
}
