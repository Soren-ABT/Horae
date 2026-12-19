import { t } from './i18n.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import type { UserNetworkView } from '../../../../packages/contracts/src/net.js';
import { Button } from './design/primitives.js';
import './host-exec.css';

const STATUS_LABEL: Record<number, string> = {
  200: '成功',
  201: '已创建',
  204: '无内容',
  301: '永久重定向',
  302: '临时重定向',
  304: '未修改',
  400: '请求错误',
  401: '未授权',
  403: '禁止访问',
  404: '未找到',
  429: '请求过多',
  500: '服务端错误',
  503: '服务不可用',
};

function useNetworkView(taskId: string, revision: number) {
  const [state, setState] = useState<UserNetworkView | null>(null);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const currentTask = useRef<string | null>(taskId);
  currentTask.current = taskId;

  const load = useCallback(async () => {
    if (currentTask.current !== taskId) return;
    const request = ++generation.current;
    try {
      const next = await window.horae.getUserNetwork({ taskId, limit: 20 });
      if (request === generation.current && currentTask.current === taskId) {
        setState(next);
        setError('');
      }
    } catch (failure) {
      if (request === generation.current && currentTask.current === taskId)
        setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, [taskId]);

  useEffect(() => {
    currentTask.current = taskId;
    setState(null);
    setError('');
    return () => {
      generation.current++;
      if (currentTask.current === taskId) currentTask.current = null;
    };
  }, [taskId]);
  useEffect(() => {
    void load();
  }, [load, revision]);
  return { state, error, setError, load, currentTask };
}

function NetworkAttempts({ attempts }: { attempts: UserNetworkView['attempts'] }) {
  const pending = attempts.filter((attempt) => attempt.state !== 'SUCCEEDED');
  return pending.length ? (
    <ul className="host-exec-records" aria-label={t('网络请求状态')}>
      {pending.map((attempt) => (
        <li key={attempt.id}>
          <code>{attempt.id}</code>
          <span>
            {attempt.state === 'UNKNOWN'
              ? t('结果未确认，保留原请求身份')
              : attempt.state === 'STALE'
                ? t('授权或任务已变化')
                : attempt.state === 'RELEASED'
                  ? t('执行中')
                  : t('尚未派发')}
          </span>
        </li>
      ))}
    </ul>
  ) : null;
}

function NetworkHistory({ fetches }: { fetches: UserNetworkView['fetches'] }) {
  return fetches.length ? (
    <ul className="host-exec-records">
      {fetches.map((record) => (
        <li key={record.id}>
          <code>{record.finalUrl}</code>
          <span>{t(STATUS_LABEL[record.status] ?? String(record.status))}</span>
          <span>{record.contentType}</span>
          <span>{record.bytes} B</span>
          {record.redirects.length ? (
            <span>{t('跳转 {count} 次', { count: record.redirects.length })}</span>
          ) : null}
          <span title={record.artifactHash}>{record.artifactHash.slice(0, 12)}…</span>
        </li>
      ))}
    </ul>
  ) : (
    <p className="inline-empty">{t('还没有抓取记录。')}</p>
  );
}

export function NetworkPanel({ task }: { task: UserTaskView }) {
  const taskId = task.view.task.id;
  const revision = task.view.task.revision;
  const { state, error, setError, load, currentTask } = useNetworkView(taskId, revision);
  const [domains, setDomains] = useState('');
  const [url, setUrl] = useState('https://example.com/');
  const [busy, setBusy] = useState('');
  const [fetching, setFetching] = useState(false);
  useEffect(() => {
    setBusy('');
    setFetching(false);
  }, [taskId]);

  const enable = async () => {
    const parsed = domains
      .split(/[\s,]+/)
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (!parsed.length) {
      setError(t('至少填写一个域名'));
      return;
    }
    setBusy('enable');
    try {
      await window.horae.enableUserNetwork({ taskId, expectedRevision: revision, domains: parsed });
      if (currentTask.current !== taskId) return;
      setDomains('');
      await load();
    } catch (failure) {
      if (currentTask.current === taskId)
        setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (currentTask.current === taskId) setBusy('');
    }
  };

  const revoke = async () => {
    setBusy('revoke');
    try {
      await window.horae.revokeUserNetwork({ taskId, expectedRevision: revision });
      await load();
    } catch (failure) {
      if (currentTask.current === taskId)
        setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (currentTask.current === taskId) setBusy('');
    }
  };

  const run = async () => {
    if (busy || fetching) return;
    setFetching(true);
    let failureMessage = '';
    try {
      // One operation id per click: a retried IPC must not issue a second request.
      await window.horae.startNetFetch({ taskId, url, operationId: `ui-${crypto.randomUUID()}` });
    } catch (failure) {
      failureMessage = failure instanceof Error ? failure.message : String(failure);
    } finally {
      if (currentTask.current === taskId) {
        await load();
        if (currentTask.current !== taskId) return;
        if (failureMessage) setError(failureMessage);
        setFetching(false);
      }
    }
  };

  const grant = state?.grant ?? null;
  const capabilities = task.view.task.allowedCapabilities;
  const searching = grant?.state === 'ACTIVE' && capabilities.includes('net.search');
  const enabled = grant?.state === 'ACTIVE' && capabilities.includes('net.fetch');

  return (
    <details className="panel-section">
      <summary>
        {t('网络访问')} {searching ? t('· 网页搜索已开启') : enabled ? t('· 已授权抓取') : ''}
      </summary>
      {error && <p role="alert">{error}</p>}
      {searching && !enabled && (
        <Button onClick={revoke} busy={busy === 'revoke'} disabled={!!busy}>
          {t('关闭网页搜索')}
        </Button>
      )}
      <NetworkAttempts attempts={state?.attempts ?? []} />
      <p className="form-note">
        {t('只抓取 https；域名须显式授权，支持')} <code>*.example.com</code>
        {t('。私网地址、IP 字面量、跨域跳转和二进制内容一律拒绝。')}
      </p>
      {grant?.domains.length ? (
        <p className="form-note">
          {t('已授权域名：')}
          <code>{grant.domains.join(', ') || t('（空）')}</code>
          {grant.state === 'REVOKED' ? t('（已撤销）') : ''}
        </p>
      ) : null}
      {!enabled ? (
        <div className="host-exec-run">
          <label>
            {t('域名（逗号或空格分隔）')}
            <input
              aria-label={t('授权域名')}
              value={domains}
              maxLength={1_024}
              placeholder="api.example.com, *.docs.example.com"
              onChange={(event) => setDomains(event.target.value)}
            />
          </label>
          <Button variant="primary" onClick={enable} busy={busy === 'enable'} disabled={!!busy}>
            {t('授权')}
          </Button>
        </div>
      ) : (
        <div className="row-actions">
          <Button onClick={revoke} busy={busy === 'revoke'} disabled={!!busy}>
            {searching ? t('关闭搜索与抓取') : t('撤销授权')}
          </Button>
          <Button onClick={() => void load()} disabled={!!busy}>
            {t('刷新')}
          </Button>
        </div>
      )}
      {enabled ? (
        <div className="host-exec-run">
          <label>
            {t('地址')}
            <input
              aria-label={t('抓取地址')}
              value={url}
              maxLength={2_048}
              onChange={(event) => setUrl(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void run();
              }}
            />
          </label>
          <Button onClick={run} busy={fetching} disabled={!!busy || fetching}>
            {t('抓取')}
          </Button>
        </div>
      ) : null}
      <NetworkHistory fetches={state?.fetches ?? []} />
    </details>
  );
}
