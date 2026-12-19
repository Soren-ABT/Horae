import { locale, t } from './i18n.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import type { ExecutionProbe } from '../../../../packages/contracts/src/execution.js';
import type {
  UserExecutionsView,
  ExecutionLogPage,
} from '../../../../packages/contracts/src/user-execution.js';

type ExecutionJob = UserExecutionsView['jobs'][number];

type Perform = (label: string, job: () => Promise<unknown>) => Promise<void>;
const environmentLabels: Record<ExecutionProbe['reasonCode'], string> = {
  READY: '隔离环境可用',
  ENGINE_UNREACHABLE: '无法连接本机 Docker Engine',
  UNSUPPORTED_ENGINE: '当前容器引擎不符合执行要求',
  IMAGE_MISSING: '所需固定镜像尚未就绪',
  IMAGE_MISMATCH: '本机镜像与固定版本不匹配',
  RUNTIME_UNAVAILABLE: '具名运行位置不可用',
};
const jobLabels: Record<ExecutionJob['state'], string> = {
  PREPARED: '等待派发',
  PREPARING: '准备隔离副本',
  READY: '准备就绪',
  STARTING: '正在启动',
  RUNNING: '执行中',
  EXITED: '进程已退出',
  COLLECTED: '输出已保存',
  UNKNOWN: '等待对账',
  CLEANED: '运行已收束',
};
const outcomeLabels: Record<NonNullable<ExecutionJob['outcome']>, string> = {
  EXITED: '进程已结束',
  CANCELLED: '已取消',
  ENVIRONMENT_UNAVAILABLE: '环境不可用',
  HARNESS_ERROR: '执行基础设施异常',
};

function ExecutionEnvironmentProof({ probe }: { probe: ExecutionProbe }) {
  const { environment } = probe;
  const location = environment.profile === 'named-isolated-v1' ? environment : null;
  return (
    <details className="project-identity">
      <summary>{t('环境版本与检测结果')}</summary>
      <dl className="project-facts">
        <div>
          <dt>{t('固定环境')}</dt>
          <dd>
            {environment.id} · v{environment.revision}
          </dd>
        </div>
        <div>
          <dt>{location ? t('位置配置摘要') : t('镜像摘要')}</dt>
          <dd>
            {environment.profile === 'named-isolated-v1'
              ? environment.configHash
              : environment.imageDigest}
          </dd>
        </div>
        <div>
          <dt>{t('执行策略')}</dt>
          <dd>{environment.profile}</dd>
        </div>
        <div>
          <dt>{location ? t('运行位置') : 'Docker Engine'}</dt>
          <dd>
            {location?.backend ?? probe.engineVersion ?? t('未读取')} · API{' '}
            {probe.apiVersion ?? t('未读取')}
          </dd>
        </div>
        <div>
          <dt>{t('检测时间')}</dt>
          <dd>{new Date(probe.checkedAt).toLocaleString(locale())}</dd>
        </div>
      </dl>
      <p className="execution-guard-note">{probe.reason}</p>
    </details>
  );
}

export function UserExecution({
  task,
  busy,
  perform,
}: {
  task: UserTaskView;
  busy: string;
  perform: Perform;
}) {
  const [environment, setEnvironment] = useState<ExecutionProbe | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const [execution, setExecution] = useState<UserExecutionsView | null>(null);
  const [jobsError, setJobsError] = useState('');
  const [afterJobId, setAfterJobId] = useState<string | undefined>();
  const [loadingJobs, setLoadingJobs] = useState(false);
  const [log, setLog] = useState<{ job: ExecutionJob; trigger: HTMLButtonElement } | null>(null);
  const [expanded, setExpanded] = useState(false);
  const generation = useRef(0);
  const taskId = task.view.task.id;
  const loadJobs = useCallback(async () => {
    const request = ++generation.current;
    setLoadingJobs(true);
    try {
      const result = await window.horae.getUserExecutions({
        taskId,
        limit: 20,
        ...(afterJobId ? { afterJobId } : {}),
      });
      if (request === generation.current) {
        setExecution(result);
        setJobsError('');
      }
    } catch (failure) {
      if (request === generation.current)
        setJobsError(failure instanceof Error ? failure.message : t('无法读取运行记录'));
    } finally {
      if (request === generation.current) setLoadingJobs(false);
    }
  }, [taskId, afterJobId]);
  const hasUnsettled = execution?.allowedActions.reconcile ?? false;
  useEffect(() => {
    if (hasUnsettled) setExpanded(true);
  }, [hasUnsettled]);
  useEffect(() => {
    void loadJobs();
    const timer = hasUnsettled ? setInterval(() => void loadJobs(), 3000) : undefined;
    return () => {
      generation.current++;
      if (timer) clearInterval(timer);
    };
  }, [loadJobs, task.view.task.revision, hasUnsettled]);
  const mutate = (label: string, job: () => Promise<unknown>) =>
    void perform(label, async () => {
      await job();
      await loadJobs();
    });
  const ref = { taskId, expectedRevision: task.view.task.revision };
  const probe = async () => {
    setChecking(true);
    setError('');
    try {
      setEnvironment(await window.horae.getExecutionEnvironment());
    } catch (failure) {
      setEnvironment(null);
      setError(failure instanceof Error ? failure.message : t('环境检测失败'));
    } finally {
      setChecking(false);
    }
  };
  useEffect(() => {
    let active = true;
    setChecking(true);
    void window.horae
      .getExecutionEnvironment()
      .then((value) => {
        if (active) {
          setEnvironment(value);
          setError('');
        }
      })
      .catch((failure: Error) => {
        if (active) setError(failure.message);
      })
      .finally(() => {
        if (active) setChecking(false);
      });
    return () => {
      active = false;
    };
  }, []);
  return (
    <section className="execution-card" aria-label={t('构建与测试')}>
      <details
        className="execution-disclosure"
        open={expanded}
        onToggle={(event) => setExpanded(event.currentTarget.open)}
      >
        <summary className="execution-summary">
          <div className="execution-summary-copy">
            <span className="eyebrow">{t('受控执行')}</span>
            <h2>{t('构建与测试')}</h2>
          </div>
          <div className="execution-summary-state">
            <span
              className={`status ${environment?.status === 'AVAILABLE' ? 'positive' : 'neutral'}`}
            >
              {checking
                ? t('检测中')
                : environment?.status === 'AVAILABLE'
                  ? t('环境就绪')
                  : environment
                    ? t('环境不可用')
                    : error
                      ? t('检测未完成')
                      : t('尚未检测')}
            </span>
            <span className="execution-summary-meta">
              {!execution
                ? t('读取授权')
                : execution.grant?.state === 'ACTIVE'
                  ? t('已授权')
                  : execution.grant
                    ? t('权限已撤销')
                    : t('尚未授权')}{' '}
              · {t('{count} 次运行', { count: execution?.totalJobs ?? '—' })}
              {hasUnsettled ? t(' · 仍有待收束运行') : ''}
            </span>
          </div>
          <span className="execution-chevron" aria-hidden="true">
            ›
          </span>
        </summary>
        <div className="execution-details">
          <div className="execution-environment">
            <div>
              <strong>
                {environment
                  ? t(environmentLabels[environment.reasonCode])
                  : checking
                    ? t('正在确认本机隔离环境')
                    : t('本机隔离环境暂未确认')}
              </strong>
              <p>{t('执行从冻结的工作副本开始；容器不联网，不挂载原目录、任务库或模型凭证。')}</p>
            </div>
            <button
              className="text-button"
              disabled={checking || !!busy}
              onClick={() => void probe()}
            >
              {checking ? t('正在检测…') : t('重新检测环境 ↻')}
            </button>
          </div>
          {environment && <ExecutionEnvironmentProof probe={environment} />}
          <div className="execution-authorization">
            <span
              className={`status ${execution?.grant?.state === 'ACTIVE' ? 'positive' : 'neutral'}`}
            >
              {!execution
                ? t('正在读取任务授权')
                : execution.grant?.state === 'ACTIVE'
                  ? t('此任务已授权隔离执行')
                  : execution.grant
                    ? t('执行权限已撤销')
                    : t('此任务尚未授权执行')}
            </span>
            {execution?.grant?.state === 'ACTIVE' ? (
              <button
                className="text-button"
                disabled={!!busy || !execution.allowedActions.revoke}
                onClick={() =>
                  mutate('execution-revoke', () =>
                    window.horae.revokeUserExecution({
                      ...ref,
                      expectedAuthorizationVersion: task.view.task.authorizationVersion,
                    }),
                  )
                }
              >
                {t('撤销执行权限')}
              </button>
            ) : (
              <button
                className="text-button"
                disabled={
                  !!busy ||
                  checking ||
                  !!jobsError ||
                  environment?.status !== 'AVAILABLE' ||
                  !execution?.allowedActions.enable
                }
                onClick={() => {
                  if (environment)
                    mutate('execution-enable', () =>
                      window.horae.enableUserExecution({
                        ...ref,
                        environmentId: environment.environment.id,
                        environmentRevision: environment.environment.revision,
                      }),
                    );
                }}
              >
                {t('授权此任务使用隔离环境')}
              </button>
            )}
          </div>
          <p className="execution-guard-note">
            {task.workspace?.state !== 'ACTIVE'
              ? t('先启用工作副本，再为此任务授权执行。')
              : t('授权后，模型可以请求在固定环境中运行工作副本。')}{' '}
            {t('退出码与日志只说明执行事实；测试是否满足任务要求仍需独立检查。')}
          </p>
          <div className="execution-jobs">
            <div className="execution-job-heading execution-records-heading">
              <strong>
                {t('运行记录')} <span className="muted">{execution?.totalJobs ?? '—'}</span>
              </strong>
              <button
                className="text-button"
                disabled={loadingJobs}
                onClick={() => void loadJobs()}
              >
                {loadingJobs ? t('读取中…') : t('刷新运行记录 ↻')}
              </button>
            </div>
            {execution?.jobs.length ? (
              execution.jobs.map((job) => {
                const live =
                  job.state === 'RUNNING' || job.state === 'STARTING' || job.state === 'PREPARING';
                const historical =
                  job.inputVersion !== task.view.task.inputVersion ||
                  job.contractVersion !== task.view.task.contractVersion ||
                  job.authorizationVersion !== task.view.task.authorizationVersion ||
                  job.workspaceRevisionHash !== task.workspace?.revisionHash;
                return (
                  <article
                    key={job.id}
                    className={`execution-job ${live ? 'execution-job-live' : ''}`}
                  >
                    <div className="execution-job-heading">
                      <strong>
                        <span className="execution-phase-dot" aria-hidden="true" />
                        {t(jobLabels[job.state])}
                      </strong>
                      <span className="status neutral">
                        {historical ? t('历史版本 · ') : ''}
                        {t('副本')} {job.workspaceRevisionHash.slice(0, 12)}
                      </span>
                    </div>
                    <code>{JSON.stringify(job.descriptor.request.argv)}</code>
                    <div className="execution-job-facts">
                      <span>{job.descriptor.request.cwdRelative ?? t('工作副本根目录')}</span>
                      <span>
                        {t('时限 {seconds} 秒', { seconds: Math.round(job.timeoutMs / 1000) })}
                      </span>
                      <span>
                        {job.observation?.exitCode === null ||
                        job.observation?.exitCode === undefined
                          ? t('尚无退出码')
                          : t('退出码 {code}', { code: job.observation.exitCode })}
                      </span>
                      {job.observation?.oomKilled && <span>{t('达到内存限制')}</span>}
                      {job.outcome && <span>{t(outcomeLabels[job.outcome])}</span>}
                      {job.stopRequested && job.state !== 'CLEANED' && (
                        <span>{t('已请求停止，等待确认')}</span>
                      )}
                    </div>
                    {job.reason && <p className="execution-guard-note">{job.reason}</p>}
                    {job.output && (
                      <p className="execution-guard-note">
                        {job.output.truncated
                          ? t('输出已截断 · 完整性未独立证明')
                          : t('输出已捕获 · 完整性未独立证明')}
                      </p>
                    )}
                    <details className="execution-job-identity">
                      <summary>{t('运行身份与时间')}</summary>
                      <dl className="project-facts">
                        <div>
                          <dt>{t('运行 ID')}</dt>
                          <dd>{job.id}</dd>
                        </div>
                        <div>
                          <dt>{t('固定环境')}</dt>
                          <dd>
                            {job.environmentId} · v{job.environmentRevision}
                          </dd>
                        </div>
                        <div>
                          <dt>{t('工作副本')}</dt>
                          <dd>{job.workspaceRevisionHash}</dd>
                        </div>
                        <div>
                          <dt>{t('创建')}</dt>
                          <dd>{new Date(job.createdAt).toLocaleString(locale())}</dd>
                        </div>
                        <div>
                          <dt>{t('最后核对')}</dt>
                          <dd>
                            {new Date(job.observation?.observedAt ?? job.updatedAt).toLocaleString(
                              locale(),
                            )}
                          </dd>
                        </div>
                        <div>
                          <dt>{t('进程状态')}</dt>
                          <dd>{job.observation?.state ?? t('尚未观测')}</dd>
                        </div>
                      </dl>
                    </details>
                    <div className="review-actions">
                      <button
                        className="text-button"
                        disabled={!job.output}
                        onClick={(event) => setLog({ job, trigger: event.currentTarget })}
                      >
                        {t('查看执行日志 ↗')}
                      </button>
                      {job.state !== 'CLEANED' && (
                        <>
                          <button
                            className="text-button"
                            disabled={!!busy || !execution.allowedActions.reconcile}
                            onClick={() =>
                              mutate('execution-reconcile', () =>
                                window.horae.reconcileUserExecution({ taskId, jobId: job.id }),
                              )
                            }
                          >
                            {t('对账并收束')}
                          </button>
                          <button
                            className="text-button"
                            disabled={
                              !!busy || job.stopRequested || !execution.allowedActions.cancel
                            }
                            onClick={() =>
                              mutate('execution-cancel', () =>
                                window.horae.cancelUserExecution({ ...ref, jobId: job.id }),
                              )
                            }
                          >
                            {t('停止此次执行')}
                          </button>
                        </>
                      )}
                    </div>
                  </article>
                );
              })
            ) : (
              <p className="execution-guard-note">
                {execution
                  ? t('尚无执行记录。已保存的任务和工作副本可以继续查看。')
                  : t('正在读取已保存的运行记录…')}
              </p>
            )}
            {(afterJobId || execution?.hasMore) && (
              <div className="pagination">
                <button
                  className="text-button"
                  disabled={!afterJobId || loadingJobs}
                  onClick={() => setAfterJobId(undefined)}
                >
                  {t('回到最新运行')}
                </button>
                <button
                  className="text-button"
                  disabled={loadingJobs || !execution?.hasMore || !execution.nextAfterJobId}
                  onClick={() => setAfterJobId(execution?.nextAfterJobId ?? undefined)}
                >
                  {t('更早 20 项 →')}
                </button>
              </div>
            )}
            {execution && (
              <p className="execution-guard-note">
                {t('已分配 {count} 次执行 · 已计入 {used} 秒 · 已预留 {reserved} 秒', {
                  count: execution.budget.jobsAllocated,
                  used: Math.ceil(execution.budget.timeMsUsed / 1000),
                  reserved: Math.ceil(execution.budget.timeMsReserved / 1000),
                })}
              </p>
            )}
          </div>
          {error && (
            <p className="model-reason" role="alert">
              {error}
            </p>
          )}
          {jobsError && (
            <p className="model-reason" role="alert">
              {jobsError}
            </p>
          )}
        </div>
      </details>
      {log && (
        <ExecutionLogDialog
          taskId={taskId}
          job={log.job}
          trigger={log.trigger}
          onClose={() => setLog(null)}
        />
      )}
    </section>
  );
}

function ExecutionLogDialog({
  taskId,
  job,
  trigger,
  onClose,
}: {
  taskId: string;
  job: ExecutionJob;
  trigger: HTMLButtonElement;
  onClose: () => void;
}) {
  const [stream, setStream] = useState<'stdout' | 'stderr'>('stdout');
  const [offset, setOffset] = useState(0);
  const [previous, setPrevious] = useState<number[]>([]);
  const [page, setPage] = useState<ExecutionLogPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('keydown', escape);
      trigger.focus();
    };
  }, []);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    void window.horae
      .getExecutionLog({ taskId, jobId: job.id, stream, offsetBytes: offset, maxBytes: 16384 })
      .then((result) => {
        if (active) setPage(result);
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
  }, [taskId, job.id, stream, offset]);
  const current = page?.stream === stream && page.offsetBytes === offset ? page : null;
  return (
    <aside
      className="artifact-modal reader-dock execution-log-modal"
      aria-labelledby="execution-log-title"
    >
      <header>
        <div>
          <span className="eyebrow">{t('隔离执行 · 保存的输出')}</span>
          <h2 id="execution-log-title">{t('执行日志')}</h2>
          <p>
            {job.id}
            <br />
            {t('日志完整性未独立证明；退出码不等于任务验证通过。')}
            {job.output?.truncated ? t(' 输出已达到保存上限。') : ''}
            <br />
            {t('文本以 UTF-8 替换解码显示；字节分页对应保存原件。')}
          </p>
        </div>
        <button className="icon-button" autoFocus aria-label={t('关闭执行日志')} onClick={onClose}>
          ×
        </button>
      </header>
      <div className="detail-tabs" role="tablist" aria-label={t('输出流')}>
        {(['stdout', 'stderr'] as const).map((value) => (
          <button
            key={value}
            id={`execution-log-${value}`}
            role="tab"
            aria-controls="execution-log-content"
            aria-selected={stream === value}
            tabIndex={stream === value ? 0 : -1}
            onKeyDown={(event) => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
              event.preventDefault();
              const next =
                event.key === 'Home'
                  ? 'stdout'
                  : event.key === 'End'
                    ? 'stderr'
                    : stream === 'stdout'
                      ? 'stderr'
                      : 'stdout';
              setStream(next);
              setOffset(0);
              setPrevious([]);
              document.getElementById(`execution-log-${next}`)?.focus();
            }}
            onClick={() => {
              setStream(value);
              setOffset(0);
              setPrevious([]);
            }}
          >
            {value === 'stdout' ? t('标准输出') : t('标准错误')}
          </button>
        ))}
      </div>
      <div className="pagination">
        <span className="muted">
          {current
            ? t('字节 {start}–{end} / {total}', {
                start: current.offsetBytes,
                end: current.offsetBytes + current.bytesRead,
                total: current.totalBytes,
              })
            : t('正在读取原件')}
        </span>
        <button
          className="text-button"
          disabled={loading || !previous.length}
          onClick={() => {
            setOffset(previous.at(-1)!);
            setPrevious((values) => values.slice(0, -1));
          }}
        >
          {t('上一段')}
        </button>
        <button
          className="text-button"
          disabled={
            loading || current?.nextOffsetBytes === null || current?.nextOffsetBytes === undefined
          }
          onClick={() => {
            if (current?.nextOffsetBytes !== null && current?.nextOffsetBytes !== undefined) {
              setPrevious((values) => [...values, offset]);
              setOffset(current.nextOffsetBytes);
            }
          }}
        >
          {t('下一段')}
        </button>
      </div>
      <div
        id="execution-log-content"
        role="tabpanel"
        aria-labelledby={`execution-log-${stream}`}
        aria-busy={loading}
      >
        {error ? (
          <p className="model-reason" role="alert">
            {error}
          </p>
        ) : (
          <pre tabIndex={0}>
            {loading ? t('正在读取…') : current?.content || t('此输出流为空。')}
          </pre>
        )}
      </div>
    </aside>
  );
}
