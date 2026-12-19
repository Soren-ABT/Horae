import { setTimeout as delay } from 'node:timers/promises';
import type { WebContents } from 'electron';
import {
  observeCondition,
  type BrowserObservation,
} from '../../../browser-assets/connector/observe.js';
import {
  browserOriginAllowed,
  type BrowserCommand,
  type BrowserCommandEnvelope,
} from '../../../../../packages/contracts/src/browser.js';
import { browserResult } from './browser-result.js';
import type { BrowserRuntime, OwnedPage } from './browser-runtime.js';

type WaitCommand = Extract<BrowserCommand, { command: 'wait' }>;

export function sharedTabObservation(
  value: Record<string, unknown>,
  origin: string,
): BrowserObservation | null {
  const { matched, detail, documentId, url } = value;
  if (typeof url !== 'string' || !browserOriginAllowed(url, [origin])) return null;
  if (typeof matched !== 'boolean' || typeof detail !== 'string' || typeof documentId !== 'string')
    throw Error('请重新加载浏览器连接扩展以使用条件等待');
  return { matched, detail: detail.slice(0, 600), documentId: documentId.slice(0, 200), url };
}

/** The observer reads one committed document. A navigation resets the stability window. */
export async function waitForCondition(
  command: WaitCommand,
  deadline: number,
  observe: (signal: AbortSignal) => Promise<BrowserObservation | null>,
  signal?: AbortSignal,
) {
  const started = Date.now();
  const end = Math.min(started + (command.timeoutMs ?? 10000), deadline);
  let detail = '尚未观察到页面状态',
    previousDocument = '',
    since: number | undefined;
  const finish = (status: 'OK' | 'TIMEOUT' | 'DENIED' | 'ERROR', message: string) =>
    browserResult(command, {
      status,
      tabId: command.tabId,
      text: message,
      message: status === 'OK' ? null : message,
      elapsedMs: Date.now() - started,
    });
  const stop = new AbortController();
  const abort = () => stop.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, Math.max(0, end - Date.now()));
  const stopped = new Promise<null>((resolve) => {
    if (stop.signal.aborted) resolve(null);
    else stop.signal.addEventListener('abort', () => resolve(null), { once: true });
  });
  try {
    while (!stop.signal.aborted && Date.now() < end) {
      const observed = await Promise.race([observe(stop.signal), stopped]);
      if (stop.signal.aborted || Date.now() >= end) break;
      if (observed === null) return finish('DENIED', '页面或控制权已改变，等待已结束');
      const now = Date.now();
      detail = observed.detail;
      const key = observed.documentId + '|' + observed.url;
      if (key !== previousDocument || !observed.matched) since = undefined;
      previousDocument = key;
      if (observed.matched) {
        since ??= now;
        if (now - since >= (command.stableForMs ?? 0)) return finish('OK', detail);
      }
      await delay(Math.min(100, Math.max(0, end - now)), undefined, { signal: stop.signal });
    }
  } catch (error) {
    if (!stop.signal.aborted)
      return finish('ERROR', error instanceof Error ? error.message.slice(0, 512) : '无法观察页面');
  } finally {
    clearTimeout(timer);
    stop.abort();
    signal?.removeEventListener('abort', abort);
  }
  return signal?.aborted
    ? finish('DENIED', '浏览器等待已取消')
    : finish('TIMEOUT', '等待超时。最后观察：' + detail);
}

export function waitInBuiltin(
  runtime: BrowserRuntime,
  page: OwnedPage,
  envelope: BrowserCommandEnvelope,
  command: WaitCommand,
  validate: () => Promise<boolean>,
  signal?: AbortSignal,
) {
  const contents: WebContents = page.contents;
  const control = runtime.waitSignal(page);
  const lifetime = signal ? AbortSignal.any([control, signal]) : control;
  let navigation = 0;
  const onNavigate = () => {
    navigation++;
  };
  contents.on('did-navigate', onNavigate);
  const navigating: BrowserObservation = {
    matched: false,
    detail: '页面正在导航',
    documentId: '',
    url: '',
  };
  const allowed = () =>
    !page.paused &&
    runtime.library.preferences.control &&
    runtime.pages.get(page.id) === page &&
    !contents.isDestroyed() &&
    browserOriginAllowed(contents.getURL(), envelope.origins) &&
    !runtime.library.blocked(page.profile, contents.getURL(), 'browse');
  return waitForCondition(
    command,
    Date.parse(envelope.deadlineAt),
    async (stop) => {
      if (stop.aborted || !allowed() || !(await validate()) || stop.aborted || !allowed())
        return null;
      const version = navigation;
      const origin = new URL(contents.getURL()).origin;
      const code =
        '(' +
        observeCondition.toString() +
        ')(' +
        JSON.stringify(origin) +
        ',' +
        JSON.stringify(command.condition) +
        ')';
      let value: BrowserObservation;
      try {
        value = await contents.executeJavaScriptInIsolatedWorld(801, [{ code }]);
      } catch (error) {
        if (stop.aborted || !allowed()) return null;
        if (version !== navigation || contents.isLoadingMainFrame()) return navigating;
        throw error;
      }
      if (stop.aborted || !allowed()) return null;
      if (version !== navigation || value.url !== contents.getURL()) return navigating;
      // Recheck the task grant before delivering a successful observation.
      if (value.matched && (!(await validate()) || stop.aborted || !allowed())) return null;
      if (version !== navigation || value.url !== contents.getURL()) return navigating;
      return value;
    },
    lifetime,
  ).finally(() => {
    contents.off('did-navigate', onNavigate);
  });
}
