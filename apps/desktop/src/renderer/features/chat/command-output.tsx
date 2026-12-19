import {
  ACTIVITY_LIMITS,
  type ActivityEntry,
} from '../../../../../../packages/contracts/src/activity.js';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { t } from '../../i18n.js';
import { Icon } from '../../icons.js';
import { activityDisplayState, activityStatusLabel } from './activity-format.js';
import { highlightCode } from './code-highlight.js';
import {
  findCommand,
  initialChannel,
  LOG_BYTES,
  readSavedLog,
  type CommandJob,
  type Channel,
} from './command-log.js';
import { CopyText, WrapText, readableReason } from './tool-detail-controls.js';

function useCommand(entry: ActivityEntry) {
  const [job, setJob] = useState<CommandJob | null>();
  const [error, setError] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    setError(false);
    void findCommand(window.horae, entry.taskId, entry.id, abort.signal)
      .then((found) => {
        if (!abort.signal.aborted) setJob(found);
      })
      .catch(() => {
        if (!abort.signal.aborted) setError(true);
      });
    return () => abort.abort();
  }, [entry.id, entry.taskId, entry.status, entry.pendingState, attempt]);
  return { job, error, reload: () => retry((n) => n + 1) };
}

function Pagination({
  offset,
  total,
  go,
  target,
}: {
  offset: number;
  total: number;
  go: (offset: number) => void;
  target: string;
}) {
  const current = 1 + offset / LOG_BYTES;
  const count = Math.ceil(total / LOG_BYTES);
  if (count <= 1) return null;
  const button = (index: number, label: string, edge: boolean, prev: boolean) => {
    const disabled = index < 1 || index > count || index === current;
    return (
      <button
        type="button"
        aria-label={label}
        title={label}
        aria-controls={target}
        aria-disabled={disabled}
        onClick={() => {
          if (!disabled) go((index - 1) * LOG_BYTES);
        }}
      >
        <Icon
          name={edge ? 'move-first' : 'chevron'}
          size={14}
          style={{ transform: 'rotate(' + (edge ? (prev ? -90 : 90) : prev ? 180 : 0) + 'deg)' }}
        />
      </button>
    );
  };
  return (
    <div className="log-pagination">
      {count > 2 && button(1, t('回到开头'), true, true)}
      {button(current - 1, t('前一段输出'), false, true)}
      <span
        role="status"
        aria-label={t('第 {current} 段，共 {count} 段', { current, count })}
        title={t('字节 {start}–{end} / {total}', {
          start: offset + 1,
          end: Math.min(offset + LOG_BYTES, total),
          total,
        })}
      >
        {current} / {count}
      </span>
      {button(current + 1, t('后续输出'), false, false)}
      {count > 2 && button(count, t('最后一段输出'), true, false)}
    </div>
  );
}

type Position = { offset: number; x: number; y: number };

export function CommandOutput({ entry }: { entry: ActivityEntry }) {
  // A request awaiting approval has no execution log yet.
  if (activityDisplayState(entry) === 'WAITING_APPROVAL') {
    return (
      <div className="command-output">
        <header>Shell</header>
        {entry.target && <CommandLine target={entry.target} />}
        <footer>
          <CommandResult entry={entry} output={undefined} />
        </footer>
      </div>
    );
  }
  // Never show a previous task's log while loading a different receipt.
  return <SavedCommand key={JSON.stringify([entry.taskId, entry.id])} entry={entry} />;
}

function useLogPage(entry: ActivityEntry, job: CommandJob | null | undefined) {
  const output = job?.output;
  const [height, setHeight] = useState<number>();
  const [chosen, choose] = useState<Channel>();
  const stream = chosen ?? initialChannel(entry.status, output ?? null);
  const total = (stream === 'stdout' ? output?.stdoutBytes : output?.stderrBytes) ?? 0;
  const [positions, setPositions] = useState<Record<Channel, Position>>({
    stdout: { offset: 0, x: 0, y: 0 },
    stderr: { offset: 0, x: 0, y: 0 },
  });
  const position = positions[stream];
  const offset = position.offset;
  const [attempt, retry] = useState(0);
  const log = useRef<HTMLPreElement>(null);
  const [loaded, setLoaded] = useState<{
    job: CommandJob;
    stream: Channel;
    offset: number;
    text: string | null;
  }>();
  const current =
    loaded && loaded.job === job && loaded.stream === stream && loaded.offset === offset
      ? loaded
      : null;

  useEffect(() => {
    if (!job?.output || !total) return;
    const abort = new AbortController();
    setLoaded(undefined);
    void readSavedLog(window.horae, entry.taskId, job, stream, offset, abort.signal)
      .then((text) => {
        if (!abort.signal.aborted) setLoaded({ job, stream, offset, text });
      })
      .catch(() => {
        if (!abort.signal.aborted) setLoaded({ job, stream, offset, text: null });
      });
    return () => abort.abort();
  }, [entry.taskId, job, total, stream, offset, attempt]);

  useLayoutEffect(() => {
    if (current && log.current) {
      log.current.scrollLeft = position.x;
      log.current.scrollTop = position.y;
    }
  }, [current, position]);

  function select(next: Channel) {
    if (next === stream) return;
    if (current?.text && log.current) {
      setHeight(log.current.offsetHeight);
      const { scrollLeft: x, scrollTop: y } = log.current;
      setPositions((previous) => ({ ...previous, [stream]: { offset, x, y } }));
    }
    choose(next);
  }

  function go(next: number) {
    setHeight(log.current?.offsetHeight);
    setPositions((previous) => ({ ...previous, [stream]: { offset: next, x: 0, y: 0 } }));
  }

  return {
    stream,
    total,
    offset,
    log,
    height,
    current,
    select,
    go,
    retryPage: () => retry((n) => n + 1),
  };
}

function CommandLine({ target }: { target: string }) {
  const command = useMemo(() => highlightCode(target, 'shell'), [target]);
  return (
    <div className="command-line">
      <code>{command}</code>
      {target.length === ACTIVITY_LIMITS.target ? (
        <span
          className="command-caution"
          title={t('命令可能已截短。')}
          role="img"
          aria-label={t('命令可能已截短。')}
        >
          <Icon name="alert" size={15} />
        </span>
      ) : (
        <CopyText text={target} label={t('复制命令')} />
      )}
    </div>
  );
}

function CommandResult({
  entry,
  output,
}: {
  entry: ActivityEntry;
  output: CommandJob['output'] | undefined;
}) {
  const exit = output?.observation.exitCode;
  const oom = output?.observation.oomKilled;
  const succeeded = entry.status === 'OK' && exit === 0 && !oom;
  const hasExitError =
    (entry.status === 'OK' || entry.status === 'FAILED') && exit != null && exit !== 0;
  const failed = hasExitError || oom || entry.status === 'FAILED';
  const state = activityDisplayState(entry);
  const status = activityStatusLabel(entry.status, state);
  return (
    <>
      {output?.truncated && <span className="command-caution">{t('输出已截断')}</span>}
      {oom && <span className="command-caution">{t('命令因内存不足而终止。')}</span>}
      <span
        className="command-outcome"
        data-status={failed ? 'FAILED' : state === 'WAITING_APPROVAL' ? state : entry.status}
        title={exit == null ? undefined : t('退出码 {code}', { code: exit })}
      >
        {succeeded ? (
          <Icon name="check" size={14} />
        ) : failed ? (
          <Icon name="alert" size={14} />
        ) : null}
        {succeeded
          ? t('成功')
          : hasExitError
            ? t('退出码 {code}', { code: exit })
            : oom
              ? t('失败')
              : status}
      </span>
    </>
  );
}

function SavedCommand({ entry }: { entry: ActivityEntry }) {
  const id = useId();
  const { job, error, reload } = useCommand(entry);
  const output = job?.output;
  const [wrapped, setWrapped] = useState(false);
  const { stream, total, offset, log, height, current, select, go, retryPage } = useLogPage(
    entry,
    job,
  );
  const reason = entry.reason && readableReason(entry.reason);
  const unreadable = error || current?.text === null;
  const waiting = !unreadable && (job === undefined || (total > 0 && !current));
  const hint = total > LOG_BYTES ? t('复制输出（仅当前段）') : undefined;
  let message = t('（无输出）');
  if (error) message = t('无法加载这次命令的记录。');
  else if (current?.text === null) message = t('无法加载这段输出。');
  else if (waiting) message = t('正在读取…');
  else if (!output)
    message =
      reason ||
      (entry.status === 'RUNNING' ? t('尚无已保存的输出。') : t('没有已保存的命令输出。'));

  return (
    <div className="command-output">
      <header>
        <span>
          Shell
          {output && !output.stdoutBytes && output.stderrBytes > 0 ? ' · ' + t('标准错误') : ''}
        </span>
        {output &&
          output.stdoutBytes > 0 &&
          output.stderrBytes > 0 &&
          (['stdout', 'stderr'] as const).map((s) => (
            <button
              type="button"
              key={s}
              aria-pressed={s === stream}
              title={s === 'stdout' ? t('标准输出') : t('标准错误')}
              aria-controls={id}
              onClick={() => select(s)}
            >
              {s === 'stdout' ? t('输出') : t('错误')}
            </button>
          ))}
        {total > 0 && (
          <>
            <WrapText
              target={id}
              label={t('输出自动换行')}
              wrapped={wrapped}
              setWrapped={setWrapped}
            />
            <CopyText
              key={stream + offset}
              text={current?.text ?? ''}
              label={t('复制输出')}
              hint={hint}
            />
          </>
        )}
      </header>
      {entry.target && <CommandLine target={entry.target} />}
      <pre
        id={id}
        ref={log}
        style={waiting && height ? { height } : undefined}
        data-wrap={wrapped || !current?.text || undefined}
        data-placeholder={!current?.text || undefined}
        title={entry.reason && !output ? entry.reason : undefined}
        aria-busy={waiting}
        tabIndex={0}
        role="region"
        aria-label={t('命令输出')}
      >
        {current?.text || message}
      </pre>
      {unreadable && (
        <button type="button" className="log-retry" onClick={error ? reload : retryPage}>
          {t('重新读取')}
        </button>
      )}
      {output && reason && entry.status !== 'OK' && (
        <p className="command-caution" title={entry.reason ?? undefined}>
          {reason}
        </p>
      )}
      <footer>
        <Pagination offset={offset} total={total} target={id} go={go} />
        <CommandResult entry={entry} output={output} />
      </footer>
    </div>
  );
}
