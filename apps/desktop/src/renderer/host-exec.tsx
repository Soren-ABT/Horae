import { t } from './i18n.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import type { UserHostExecView } from '../../../../packages/contracts/src/host-exec-grant.js';
import { parseHostCommand } from '../../../../packages/contracts/src/host-command.js';
import type {
  BackgroundJobRecord,
  BackgroundJobTail,
  UserBackgroundJobsView,
} from '../../../../packages/contracts/src/background-job.js';
import { Button } from './design/primitives.js';
import './host-exec.css';

const STATUS_LABEL: Record<string, string> = {
  ADMITTED: '已准入',
  RUNNING: '运行中',
  EXITED: '已完成',
  FAILED: '失败',
  CANCELLED: '已取消',
  UNKNOWN: '状态未知',
};

/** Job statuses are a different lifecycle from host execution, so they get their own words. */
const JOB_STATUS_LABEL: Record<string, string> = {
  RUNNING: '运行中',
  STOPPING: '停止中',
  COMPLETED: '已完成',
  FAILED: '失败',
  KILLED: '已停止',
  UNKNOWN: '结果未知',
};

/** A job with no settlement has no end and no verdict; say so instead of guessing. */
function jobDetail(job: BackgroundJobRecord): string {
  if (job.status === 'COMPLETED') return t('退出码 ') + String(job.exitCode ?? 0);
  if (job.status === 'FAILED')
    return job.reason ? t('失败 · ') + job.reason : t('退出码 ') + String(job.exitCode ?? '—');
  if (job.status === 'KILLED') return job.stopCause ? t('已停止 · ') + job.stopCause : t('已停止');
  if (job.status === 'UNKNOWN')
    return job.adopted
      ? t('内核重启后接管；进程结束未被观测到，未写结束时间')
      : t('没有结算记录；进程结束时未被观测到，未写结束时间');
  return job.launchedAt ? t('进程 ') + String(job.pid ?? '') : t('等待进程');
}

const commandErrors = {
  EMPTY: '请输入命令。',
  UNTERMINATED_QUOTE: '引号没有闭合。',
  UNSUPPORTED_OPERATOR: '当前只支持直接命令。可用引号传递管道、重定向等符号。',
  CONTROL_CHARACTER: '请在一行内输入命令。',
};

function commandArgv(input: string, showError: (message: string) => void): string[] | null {
  const parsed = parseHostCommand(input);
  if (!parsed.ok) {
    showError(t(commandErrors[parsed.reason]));
    return null;
  }
  return [parsed.command.executable, ...parsed.command.args];
}

interface JobOutput {
  jobId: string;
  text: string;
  offset: number;
  total: number;
  more: boolean;
  integrity: BackgroundJobTail['integrity'];
}

export function appendJobPage(
  current: JobOutput | null,
  page: BackgroundJobTail,
  append: boolean,
): JobOutput | null {
  if (append && current?.jobId !== page.jobId) return current;
  if (page.integrity === 'MISSING_LOG')
    return {
      jobId: page.jobId,
      text: '',
      offset: 0,
      total: 0,
      more: false,
      integrity: page.integrity,
    };
  if (append && current?.offset !== page.offsetBytes) return current;
  return {
    jobId: page.jobId,
    text: (append && current ? current.text : '') + page.content,
    offset: page.nextOffsetBytes ?? page.totalBytes,
    total: page.totalBytes,
    more: page.nextOffsetBytes !== null,
    integrity: page.integrity,
  };
}

function BackgroundJobOutput({ tail, loadMore }: { tail: JobOutput; loadMore: () => void }) {
  return (
    <div className="host-exec-output-wrap">
      <p className="form-note">
        {t('{id} 的输出（已读 {read} / {total} 字节）', {
          id: tail.jobId,
          read: tail.offset,
          total: tail.total,
        })}
      </p>
      <pre className="host-exec-output">
        {tail.integrity === 'MISSING_LOG' ? t('日志文件缺失') : tail.text || t('（暂无输出）')}
      </pre>
      <Button size="sm" onClick={loadMore}>
        {tail.more ? t('继续读取') : t('刷新输出')}
      </Button>
    </div>
  );
}

export function HostExecution({
  task,
  initiallyOpen,
}: {
  task: UserTaskView;
  initiallyOpen?: boolean;
}) {
  const taskId = task.view.task.id;
  const revision = task.view.task.revision;
  const [state, setState] = useState<UserHostExecView | null>(null);
  const [command, setCommand] = useState('node --version');
  const [busy, setBusy] = useState('');
  const [output, setOutput] = useState<{ recordId: string; text: string; live: boolean } | null>(
    null,
  );
  const [error, setError] = useState('');
  const [jobs, setJobs] = useState<UserBackgroundJobsView | null>(null);
  const [tail, setTail] = useState<JobOutput | null>(null);
  const generation = useRef(0);
  const jobGeneration = useRef(0);
  const outputGeneration = useRef(0);
  const tailGeneration = useRef(0);

  const load = useCallback(async () => {
    const request = ++generation.current;
    try {
      const next = await window.horae.getUserHostExec({ taskId, limit: 20 });
      if (request === generation.current) {
        setState(next);
        setError('');
      }
    } catch (failure) {
      if (request === generation.current)
        setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, [taskId]);

  const loadJobs = useCallback(async () => {
    const request = ++jobGeneration.current;
    try {
      const next = await window.horae.getUserJobs({ taskId, limit: 20 });
      if (request === jobGeneration.current) {
        setJobs(next);
        setError('');
      }
    } catch (failure) {
      if (request === jobGeneration.current)
        setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, [taskId]);

  useEffect(() => {
    void load();
    void loadJobs();
  }, [load, loadJobs, revision]);

  const active = state?.records.some(
    (record) => record.status === 'ADMITTED' || record.status === 'RUNNING',
  );
  const jobsActive = jobs?.jobs.some(
    (job) => job.status === 'RUNNING' || job.status === 'STOPPING',
  );
  useEffect(() => {
    if (!jobsActive) return;
    const timer = setTimeout(() => void loadJobs(), 1_200);
    return () => clearTimeout(timer);
  }, [jobsActive, loadJobs, jobs]);
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => void load(), 800);
    return () => clearTimeout(timer);
  }, [active, load, state]);

  const enable = async () => {
    setBusy('enable');
    try {
      const rootPath = await window.horae.pickHostExecRoot();
      if (!rootPath) return;
      await window.horae.enableUserHostExec({ taskId, expectedRevision: revision, rootPath });
      await load();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy('');
    }
  };

  const revoke = async () => {
    setBusy('revoke');
    try {
      await window.horae.revokeUserHostExec({ taskId, expectedRevision: revision });
      await load();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy('');
    }
  };

  const showOutput = async (recordId: string) => {
    const request = ++outputGeneration.current;
    setOutput(null);
    try {
      const result = await window.horae.hostExecOutput({ taskId, recordId });
      if (request === outputGeneration.current)
        setOutput({ recordId, text: result.text, live: result.live });
    } catch (failure) {
      if (request === outputGeneration.current)
        setError(failure instanceof Error ? failure.message : String(failure));
    }
  };

  const cancel = async (recordId: string) => {
    setBusy(recordId);
    try {
      await window.horae.cancelHostExec({ taskId, recordId });
      await load();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy('');
    }
  };

  const run = async () => {
    const argv = commandArgv(command, setError);
    if (!argv) return;
    setBusy('run');
    try {
      await window.horae.startHostExec({
        taskId,
        operationId: `ui-${crypto.randomUUID()}`,
        argv,
        cwd: '',
      });
      await load();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy('');
    }
  };

  const runBackground = async () => {
    const argv = commandArgv(command, setError);
    if (!argv) return;
    setBusy('background');
    try {
      await window.horae.startBackgroundJob({
        taskId,
        operationId: `ui-job-${crypto.randomUUID()}`,
        argv,
        cwd: '',
      });
      await loadJobs();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy('');
    }
  };

  const stopJob = async (jobId: string) => {
    setBusy(jobId);
    try {
      await window.horae.stopBackgroundJob({ taskId, jobId });
      await loadJobs();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy('');
    }
  };

  const readTail = async (jobId: string, offsetBytes: number, append: boolean) => {
    const request = ++tailGeneration.current;
    if (!append) setTail(null);
    try {
      const page = await window.horae.jobTail({ taskId, jobId, offsetBytes, maxBytes: 16_384 });
      if (request !== tailGeneration.current || page.jobId !== jobId) return;
      setTail((current) => appendJobPage(current, page, append));
    } catch (failure) {
      if (request === tailGeneration.current)
        setError(failure instanceof Error ? failure.message : String(failure));
    }
  };

  const grant = state?.grant ?? null;
  const enabled = grant?.state === 'ACTIVE';

  return (
    <details className="panel-section" open={initiallyOpen}>
      <summary>
        {t('宿主执行')} {enabled ? t('· 已授权') : t('· 未启用')}
      </summary>
      {error && <p role="alert">{error}</p>}
      <HostAccessNote grant={grant} />
      <div className="row-actions">
        {enabled ? (
          <Button onClick={revoke} busy={busy === 'revoke'} disabled={!!busy}>
            {t('撤销授权')}
          </Button>
        ) : (
          <Button variant="primary" onClick={enable} busy={busy === 'enable'} disabled={!!busy}>
            {t('选择目录并授权')}
          </Button>
        )}
        <Button onClick={() => void load()} disabled={!!busy}>
          {t('刷新')}
        </Button>
      </div>
      {enabled ? (
        <div className="host-exec-run">
          <label>
            {t('命令')}
            <input
              aria-label={t('宿主命令')}
              value={command}
              maxLength={4_096}
              onChange={(event) => setCommand(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void run();
              }}
            />
          </label>
          <Button onClick={run} busy={busy === 'run'} disabled={!!busy}>
            {t('运行')}
          </Button>
          <Button onClick={runBackground} busy={busy === 'background'} disabled={!!busy}>
            {t('后台运行')}
          </Button>
        </div>
      ) : null}
      {state?.records.length ? (
        <ul className="host-exec-records">
          {state.records.map((record) => (
            <li key={record.id}>
              <code>{record.argv.join(' ')}</code>
              <span>{t(STATUS_LABEL[record.status] ?? String(record.status))}</span>
              {record.exitCode !== null ? (
                <span>{t('退出码 {code}', { code: record.exitCode })}</span>
              ) : null}
              {record.truncated ? <span>{t('输出已截断')}</span> : null}
              {record.reason ? <span>{record.reason}</span> : null}
              <Button size="sm" onClick={() => void showOutput(record.id)} disabled={!!busy}>
                {t('输出')}
              </Button>
              {record.status === 'RUNNING' || record.status === 'ADMITTED' ? (
                <Button
                  size="sm"
                  onClick={() => void cancel(record.id)}
                  busy={busy === record.id}
                  disabled={!!busy}
                >
                  {t('停止')}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="inline-empty">{t('还没有宿主执行记录。')}</p>
      )}
      {output ? (
        <div className="host-exec-output-wrap">
          <p className="form-note">
            {t('{id} 的输出', { id: output.recordId })}
            {output.live ? t('（实时，未结束）') : t('（已结束）')}
          </p>
          <pre className="host-exec-output">{output.text || t('（暂无输出）')}</pre>
        </div>
      ) : null}
      <section className="host-exec-jobs" aria-label={t('后台作业')}>
        <h3 className="form-note">{t('后台作业')}</h3>
        {jobs?.jobs.length ? (
          <ul className="host-exec-records">
            {jobs.jobs.map((job) => (
              <li key={job.id}>
                <code>{job.argv.join(' ')}</code>
                <span>{t(JOB_STATUS_LABEL[job.status] ?? String(job.status))}</span>
                <span>{jobDetail(job)}</span>
                <Button size="sm" onClick={() => void readTail(job.id, 0, false)} disabled={!!busy}>
                  {t('输出')}
                </Button>
                {job.status === 'RUNNING' || job.status === 'STOPPING' ? (
                  <Button
                    size="sm"
                    onClick={() => void stopJob(job.id)}
                    busy={busy === job.id}
                    disabled={!!busy}
                  >
                    {t('停止')}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="inline-empty">{t('还没有后台作业。后台作业在任务结束时继续运行。')}</p>
        )}
        {tail && (
          <BackgroundJobOutput
            tail={tail}
            loadMore={() => void readTail(tail.jobId, tail.offset, true)}
          />
        )}
      </section>
    </details>
  );
}

function HostAccessNote({ grant }: { grant: UserHostExecView['grant'] | null }) {
  return (
    <>
      <p className="form-note">
        {t(
          '授权一个目录后，可在其中运行允许列表内的命令（git、node、rg、python）。命令不经 shell 解释，管道与重定向不可用。',
        )}
      </p>
      {grant ? (
        <p className="form-note">
          {t('当前目录：')}
          <code>{grant.rootPath}</code>
          {grant.state === 'REVOKED' ? t('（已撤销）') : ''}
        </p>
      ) : null}
    </>
  );
}
