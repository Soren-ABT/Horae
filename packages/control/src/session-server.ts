import {
  HttpFailure,
  HttpServerRequests,
  MAX_BODY_BYTES,
  body,
  cursor,
  errorResponse,
  json,
} from './control-http.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { ArtifactHashSchema, IdentifierSchema } from '../../contracts/src/index.js';
import {
  DEFAULT_SESSION_PORT,
  MAX_SESSION_EVENT_BYTES,
  type SessionStreamEvent,
} from '../../contracts/src/session-api.js';
import {
  assistantPreviewAdvanced,
  clearsAssistantPreview,
} from '../../contracts/src/assistant-preview.js';
import { ProjectPathSchema } from '../../contracts/src/project.js';
import type { WorkspaceWatchEvent } from '../../contracts/src/workspace-watch.js';
import { MAX_SESSION_ARCHIVE_BYTES } from '../../contracts/src/session-archive.js';
import { PLUGIN_PACKAGE_BYTES } from '../../contracts/src/extensions.js';
import { VIDEO_UPLOAD_LIMIT } from '../../contracts/src/video.js';
import { WORKFLOW_DEFINITION_BYTES } from '../../kernel/src/workflow-definition.js';
import { HISTORY_UPLOAD_CHARS } from '../../contracts/src/history-import.js';
import { REMOTE_FILE_BYTES } from '../../contracts/src/execution-location.js';
import { SessionCommands, type SessionControl } from './session-commands.js';
import { checkQuery } from './session-directory.js';
import { exportSessionBundleHttp, importSessionBundleHttp } from './session-bundle-http.js';

const HOST = '127.0.0.1';
export { DEFAULT_SESSION_PORT };
const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;
const MAX_REQUESTS = 64;
const POLL_MS = 250;
const HEARTBEAT_MS = 10_000;
const BODY_TIMEOUT_MS = 15_000;
const BUNDLE_TIMEOUT_MS = 15 * 60_000;
const sessionContentResources = new Set([
  'messages',
  'archive',
  'bundle',
  'workspace-changes',
  'history-import',
  'history-attachments',
]);

function digest(text: string) {
  return createHash('sha256').update(text).digest();
}

function boundBodyReceive(request: IncomingMessage, response: ServerResponse) {
  if (request.complete) return;
  // The server-level timeout also covers large loopback bundle uploads. Keep the
  // shorter deadline for the existing JSON routes and unauthenticated clients.
  const timer = setTimeout(() => {
    if (request.complete || response.destroyed || response.writableEnded) return;
    if (response.headersSent) {
      response.destroy();
      return;
    }
    response.setHeader('Connection', 'close');
    json(response, 408, {
      error: { code: 'REQUEST_TIMEOUT', message: 'The request body timed out.' },
    });
  }, BODY_TIMEOUT_MS).unref();
  response.once('close', () => clearTimeout(timer));
  request.once('end', () => clearTimeout(timer));
  return timer;
}

async function terminalRoute(
  commands: SessionCommands,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  sessionId: string,
  item?: string,
  action?: string,
) {
  if (request.method === 'GET' && item === 'grant' && action === undefined)
    return json(response, 200, await commands.terminal({ action: 'grant', sessionId }));
  if (request.method === 'GET' && item && action === undefined)
    return json(
      response,
      200,
      await commands.terminal({
        action: 'read',
        sessionId,
        terminalId: decodeURIComponent(item),
        after: cursor(url),
      }),
    );
  if (request.method === 'POST' && item === undefined && action === undefined)
    return json(
      response,
      201,
      await commands.terminal({
        ...z.record(z.string(), z.unknown()).parse(await body(request)),
        action: 'open',
        sessionId,
      }),
    );
  if (
    request.method === 'POST' &&
    item &&
    action &&
    ['attach', 'write', 'resize', 'close'].includes(action)
  )
    return json(
      response,
      200,
      await commands.terminal({
        ...z.record(z.string(), z.unknown()).parse(await body(request)),
        action,
        sessionId,
        terminalId: decodeURIComponent(item),
      }),
    );
  throw new HttpFailure(404, 'ROUTE_NOT_FOUND', 'Unknown terminal route.');
}

async function frame(
  response: ServerResponse,
  event: SessionStreamEvent | WorkspaceWatchEvent,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const line = JSON.stringify(event);
  if (Buffer.byteLength(line) > MAX_SESSION_EVENT_BYTES)
    throw new HttpFailure(
      502,
      'EVENT_FRAME_TOO_LARGE',
      'The event exceeds the version-one frame limit.',
    );
  if (!response.write(line + '\n')) await once(response, 'drain', { signal });
}

async function streamWorkspace(
  commands: SessionCommands,
  response: ServerResponse,
  taskId: string,
  url: URL,
) {
  const [scope, ...duplicates] = url.searchParams.getAll('path');
  if (duplicates.length)
    throw new HttpFailure(400, 'INVALID_REQUEST', 'Provide at most one workspace path.');
  const path = scope === undefined ? undefined : ProjectPathSchema.parse(scope);
  const listener = new AbortController();
  const { signal } = listener;
  const closed = () => listener.abort();
  response.once('close', closed);
  try {
    for await (const event of commands.workspaceChanges(taskId, path, signal)) {
      if (!response.headersSent)
        response.writeHead(200, {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Cache-Control': 'no-store, no-transform',
          'X-Content-Type-Options': 'nosniff',
        });
      await frame(response, event, signal);
    }
    response.end();
  } catch (error) {
    if (signal.aborted) return;
    if (!response.headersSent) throw error;
    const { code, message } = errorResponse(error);
    response.end(`${JSON.stringify({ type: 'stream.error', code, message })}\n`);
  } finally {
    response.off('close', closed);
  }
}

function previewSubscription(url: URL) {
  const [setting, ...extra] = url.searchParams.getAll('includePreview');
  if (extra.length || (setting !== undefined && setting !== '0' && setting !== '1'))
    throw new HttpFailure(
      400,
      'INVALID_PREVIEW_OPTION',
      'Use includePreview=0 or includePreview=1 once.',
    );
  const [operation, ...duplicates] = url.searchParams.getAll('previewOperation');
  const enabled = setting !== '0';
  if (!enabled && (operation !== undefined || url.searchParams.has('afterPreview')))
    throw new HttpFailure(
      400,
      'INVALID_CURSOR',
      'A preview cursor requires an enabled preview subscription.',
    );
  if (duplicates.length || url.searchParams.has('afterPreview') !== (operation !== undefined))
    throw new HttpFailure(
      400,
      'INVALID_CURSOR',
      'Provide the preview operation and cursor together.',
    );
  return {
    enabled,
    cursor:
      operation === undefined
        ? undefined
        : {
            operationId: IdentifierSchema.parse(operation),
            nextSequence: cursor(url, 'afterPreview'),
          },
  };
}

async function streamRun(
  commands: SessionCommands,
  response: ServerResponse,
  taskId: string,
  runId: string,
  after: number,
  subscription: ReturnType<typeof previewSubscription>,
) {
  const listener = new AbortController();
  const signal = listener.signal;
  const closed = () => listener.abort();
  response.once('close', closed);
  try {
    let page = await commands.events(taskId, runId, after);
    signal.throwIfAborted();
    response.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Content-Type-Options': 'nosniff',
    });
    await frame(
      response,
      { type: 'stream.ready', sessionId: taskId, runId, cursor: after },
      signal,
    );
    let latestStatus: string | undefined;
    let preview = subscription.cursor;
    let nextHeartbeat = Date.now() + HEARTBEAT_MS;
    while (!signal.aborted) {
      for (const event of page.events) await frame(response, event, signal);
      if (page.cursor !== after)
        await frame(response, { type: 'stream.cursor', cursor: page.cursor }, signal);
      after = page.cursor;
      if (!page.hasMore) {
        const status = JSON.stringify(page.run);
        if (latestStatus !== status) {
          latestStatus = status;
          await frame(response, { type: 'run.status', cursor: after, run: page.run }, signal);
        }
        if (page.run.outcome !== 'RUNNING') {
          response.end();
          return;
        }
        if (subscription.enabled) {
          const current = await commands.preview({
            taskId,
            runId,
            ...(preview && { operationId: preview.operationId }),
            afterSequence: preview?.nextSequence ?? 0,
          });
          if (current && assistantPreviewAdvanced(current, preview)) {
            await frame(response, { type: 'output.preview', ...current }, signal);
            preview = clearsAssistantPreview(current) ? undefined : current;
          }
        }
        if (Date.now() >= nextHeartbeat) {
          await frame(response, { type: 'stream.heartbeat' }, signal);
          nextHeartbeat = Date.now() + HEARTBEAT_MS;
        }
        await delay(POLL_MS, undefined, { signal });
      }
      page = await commands.events(taskId, runId, after);
    }
  } catch (error) {
    if (signal.aborted) return;
    if (!response.headersSent) throw error;
    const { code, message } = errorResponse(error);
    response.end(`${JSON.stringify({ type: 'stream.error', code, message })}\n`);
  } finally {
    response.off('close', closed);
  }
}

async function integrationRoute(
  commands: SessionCommands,
  request: IncomingMessage,
  response: ServerResponse,
  id: string | undefined,
  resource: string | undefined,
  item: string | undefined,
  action: string | undefined,
) {
  if (id === 'companion' && resource === undefined && request.method === 'POST')
    return json(response, 200, await commands.companionAdmin(await body(request)));
  if (id === 'gateway' && resource === undefined && request.method === 'POST')
    return json(response, 200, await commands.gatewayAdmin(await body(request)));
  if (id === 'locations' && resource === undefined && request.method === 'POST')
    return json(
      response,
      200,
      await commands.locations(await body(request, Math.ceil(REMOTE_FILE_BYTES / 3) * 4 + 8192)),
    );
  if (id === 'extensions' && resource === undefined && request.method === 'POST')
    return json(
      response,
      200,
      await commands.manageExtensions(await body(request, PLUGIN_PACKAGE_BYTES + 16 * 1024)),
    );
  if (id === 'skills' && resource === undefined && request.method === 'POST')
    return json(response, 200, await commands.manageSkills(await body(request)));
  if (id === 'reviews' && resource === undefined && request.method === 'POST')
    return json(response, 200, await commands.review(await body(request)));
  if (id === 'models' && resource === undefined && request.method === 'POST')
    return json(response, 200, await commands.manageModels(await body(request)));
  if (id === 'video' && resource === undefined && request.method === 'POST')
    return json(response, 201, await commands.stageVideo(await body(request, VIDEO_UPLOAD_LIMIT)));
  if (id === 'mcp-apps' && request.method === 'POST') {
    if (resource === undefined)
      return json(response, 201, await commands.openMcpApp(await body(request)));
    if (item === 'close' && action === undefined)
      return json(response, 200, await commands.closeMcpApp(resource));
  }
  if (id === 'web-search' && resource === undefined) {
    if (request.method === 'GET') return json(response, 200, await commands.webSearchSettings());
    if (request.method === 'POST')
      return json(response, 200, await commands.configureWebSearch(await body(request)));
  }
  if (id === 'mcp') {
    if (resource === undefined && request.method === 'GET')
      return json(response, 200, await commands.mcpServers());
    if (resource === undefined && request.method === 'POST')
      return json(response, 200, await commands.saveMcpServer(await body(request)));
    if (resource) {
      const serverId = IdentifierSchema.parse(decodeURIComponent(resource));
      if (item === 'authorization') {
        if (action === undefined && request.method === 'GET')
          return json(response, 200, await commands.mcpAuthorization(serverId));
        if (action === undefined && request.method === 'POST')
          return json(
            response,
            201,
            await commands.authorizeMcpServer(serverId, await body(request)),
          );
        if (action === 'cancel' && request.method === 'POST')
          return json(
            response,
            200,
            await commands.cancelMcpAuthorization(serverId, await body(request)),
          );
      }
      if (item === undefined && action === undefined && request.method === 'GET')
        return json(response, 200, await commands.mcpServer(serverId));
      if (
        (item === 'refresh' || item === 'disable') &&
        action === undefined &&
        request.method === 'POST'
      )
        return json(
          response,
          200,
          await commands.changeMcpServer(serverId, item, await body(request)),
        );
    }
  }
  throw new HttpFailure(404, 'ROUTE_NOT_FOUND', 'Unknown integration route.');
}

async function sessionContent(
  commands: SessionCommands,
  response: ServerResponse,
  url: URL,
  taskId: string,
  resource: string,
  item?: string,
  action?: string,
) {
  if (resource === 'messages' && item === undefined) {
    checkQuery(url, ['limit', 'after', 'cursor']);
    return json(
      response,
      200,
      await commands.messages({
        taskId,
        ...(url.searchParams.has('after') && { afterSequence: cursor(url) }),
        ...(url.searchParams.has('limit') && { limit: cursor(url, 'limit') }),
        ...(url.searchParams.has('cursor') && { cursor: url.searchParams.get('cursor') }),
      }),
    );
  }
  if (resource === 'archive' && item === undefined)
    return json(response, 200, await commands.archive(taskId));
  if (resource === 'bundle') {
    if (item === undefined) return exportSessionBundleHttp(commands, response, taskId);
    if (item === 'manifest' && action === undefined)
      return exportSessionBundleHttp(commands, response, taskId, 'manifest');
    if (item === 'artifacts' && action)
      return exportSessionBundleHttp(
        commands,
        response,
        taskId,
        'artifact',
        ArtifactHashSchema.parse(action),
      );
  }
  if (resource === 'workspace-changes' && item === undefined)
    return streamWorkspace(commands, response, taskId, url);
  if (resource === 'history-import' && item === undefined)
    return json(response, 200, await commands.historyReport(taskId));
  if (resource === 'history-attachments' && item && action === undefined)
    return json(
      response,
      200,
      await commands.historyAttachment(
        taskId,
        IdentifierSchema.parse(decodeURIComponent(item)),
        cursor(url),
      ),
    );
  throw new HttpFailure(404, 'ROUTE_NOT_FOUND', 'Unknown session content route.');
}

async function route(
  commands: SessionCommands,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
) {
  const notFound = () => new HttpFailure(404, 'ROUTE_NOT_FOUND', 'Unknown control API route.');
  const [version, collection, id, resource, item, action, ...tail] = url.pathname
    .slice(1)
    .split('/');
  if (version !== 'v1' || tail.length) throw notFound();
  if (collection === 'integrations')
    return integrationRoute(commands, request, response, id, resource, item, action);
  if (collection === 'orchestration' && id && resource === undefined && request.method === 'POST')
    return json(
      response,
      200,
      await commands.orchestration(
        id,
        await body(request, id === 'workflow' ? WORKFLOW_DEFINITION_BYTES + 8192 : MAX_BODY_BYTES),
      ),
    );
  if (collection !== 'sessions') throw notFound();
  if (request.method === 'GET' && id === undefined && url.searchParams.has('name')) {
    checkQuery(url, ['name']);
    return json(response, 200, await commands.sessionByName(url.searchParams.get('name')!));
  }
  if (request.method === 'GET' && id === undefined)
    return json(response, 200, await commands.listSessions(url));
  if (request.method === 'POST' && id === undefined)
    return json(response, 202, await commands.start(await body(request)));
  if (request.method === 'POST' && id === 'import' && resource === undefined)
    return json(
      response,
      201,
      await commands.importArchive(await body(request, MAX_SESSION_ARCHIVE_BYTES + 4096)),
    );
  if (request.method === 'POST' && id === 'import-history' && resource === undefined)
    return json(
      response,
      201,
      await commands.importHistory(await body(request, HISTORY_UPLOAD_CHARS + 8192)),
    );
  if (request.method === 'POST' && id === 'import-bundle' && resource === undefined)
    return importSessionBundleHttp(commands, request, response, url);
  if (id === undefined) throw notFound();
  const taskId = IdentifierSchema.parse(decodeURIComponent(id));
  if (resource === 'terminals')
    return terminalRoute(commands, request, response, url, taskId, item, action);
  if (request.method === 'GET') {
    if (resource === undefined) return json(response, 200, await commands.session(taskId));
    if (resource === 'mcp' && item === undefined)
      return json(response, 200, await commands.mcpTaskGrants(taskId));
    if (resource === 'network' && item === undefined)
      return json(response, 200, await commands.network(taskId));
    if (sessionContentResources.has(resource))
      return sessionContent(commands, response, url, taskId, resource, item, action);
    if (resource === 'checkpoints' && item === undefined)
      return json(
        response,
        200,
        await commands.checkpoints(taskId, url.searchParams.has('after') ? cursor(url) : undefined),
      );
    if (resource === 'approvals' && item === undefined)
      return json(response, 200, await commands.approvals(taskId, cursor(url)));
    if (resource === 'approval-reviewer' && item === undefined)
      return json(response, 200, await commands.approvalReviewerPolicy(taskId));
    if (resource === 'approvals' && item && action === 'review')
      return json(
        response,
        200,
        await commands.approvalReview(taskId, IdentifierSchema.parse(decodeURIComponent(item))),
      );
    if (resource === 'submissions' && item && action === undefined)
      return json(
        response,
        200,
        await commands.submission(taskId, IdentifierSchema.parse(decodeURIComponent(item))),
      );
    if (resource === 'runs' && item) {
      const runId = IdentifierSchema.parse(decodeURIComponent(item));
      if (action === undefined) return json(response, 200, await commands.result(taskId, runId));
      if (action === 'events')
        return streamRun(commands, response, taskId, runId, cursor(url), previewSubscription(url));
    }
  }
  if (request.method === 'POST') {
    if (resource === 'rename' && item === undefined)
      return json(response, 200, await commands.rename(taskId, await body(request)));
    if (resource === 'mcp' && item === undefined)
      return json(response, 200, await commands.changeMcpGrant(taskId, await body(request)));
    if (resource === 'execution' && item === undefined)
      return json(response, 200, await commands.execution(taskId, await body(request)));
    if (resource === 'network' && (item === 'grant' || item === 'revoke') && action === undefined)
      return json(response, 200, await commands.changeNetwork(taskId, item, await body(request)));
    if (resource === 'language' && item === undefined)
      return json(response, 200, await commands.workspaceLanguage(taskId, await body(request)));
    if (resource === 'sandbox' && item === 'run' && action === undefined)
      return json(response, 200, await commands.runSandbox(taskId, await body(request)));
    if (resource === 'messages' && item === undefined)
      return json(response, 202, await commands.submit(taskId, await body(request)));
    if (resource === 'fork' && item === undefined)
      return json(response, 201, await commands.fork(taskId, await body(request)));
    if (resource === 'rewind-files' && item === undefined)
      return json(response, 200, await commands.rewindFiles(taskId, await body(request)));
    if (resource === 'rewind' && item === undefined)
      return json(response, 200, await commands.rewind(taskId, await body(request)));
    if (resource === 'approval-reviewer' && item === undefined)
      return json(
        response,
        200,
        await commands.configureApprovalReviewer(taskId, await body(request)),
      );
    if (resource === 'approvals' && item && action === 'review')
      return json(
        response,
        202,
        await commands.startApprovalReview(
          taskId,
          IdentifierSchema.parse(decodeURIComponent(item)),
          await body(request),
        ),
      );
    if (resource === 'approvals' && item && action === 'decision')
      return json(
        response,
        200,
        await commands.decide(
          taskId,
          IdentifierSchema.parse(decodeURIComponent(item)),
          await body(request),
        ),
      );
    if (resource === 'runs' && item && (action === 'stop' || action === 'resume')) {
      const runId = IdentifierSchema.parse(decodeURIComponent(item));
      const input = await body(request);
      if (action === 'stop') await commands.stop(taskId, runId, input);
      else await commands.resume(taskId, runId, input);
      response.writeHead(204, { 'Cache-Control': 'no-store' }).end();
      return;
    }
  }
  throw notFound();
}

export async function openSessionServer(
  control: SessionControl,
  options: { token: string; port?: number },
): Promise<{ url: string; close(): Promise<void> }> {
  if (!TOKEN.test(options.token))
    throw new Error('HORAE_SERVER_TOKEN must be a random base64url token of 32–128 characters.');
  const token = digest(options.token);
  const commands = new SessionCommands(control);
  const requests = new HttpServerRequests();
  const server = createServer(
    { requestTimeout: BUNDLE_TIMEOUT_MS, headersTimeout: 8_000, maxHeaderSize: 8192 },
    (request, response) => {
      if (requests.closing) {
        request.resume();
        response.setHeader('Connection', 'close');
        return json(response, 503, {
          error: { code: 'SERVER_CLOSING', message: 'The control API is closing.' },
        });
      }
      const bodyDeadline = boundBodyReceive(request, response);
      const authority = `${HOST}:${(server.address() as AddressInfo).port}`;
      const authorization = request.headers.authorization;
      if (
        request.headers.host !== authority ||
        (request.headers.origin && request.headers.origin !== `http://${authority}`)
      ) {
        request.resume();
        return json(response, 403, {
          error: { code: 'ORIGIN_DENIED', message: 'Invalid loopback origin.' },
        });
      }
      if (
        !authorization?.startsWith('Bearer ') ||
        !timingSafeEqual(digest(authorization.slice(7)), token)
      ) {
        request.resume();
        return json(response, 401, {
          error: { code: 'UNAUTHORIZED', message: 'Valid bearer credentials are required.' },
        });
      }
      if (requests.size >= MAX_REQUESTS) {
        request.resume();
        return json(response, 503, {
          error: { code: 'BACKPRESSURE', message: 'The control API is busy.' },
        });
      }
      const work = Promise.resolve()
        .then(() => {
          if (!request.url?.startsWith('/') || request.url.startsWith('//'))
            throw new HttpFailure(400, 'INVALID_URL', 'Expected a local request path.');
          const url = new URL(request.url, `http://${authority}`);
          if (request.method === 'POST' && url.pathname === '/v1/sessions/import-bundle')
            clearTimeout(bodyDeadline);
          return route(commands, request, response, url);
        })
        .catch((error: unknown) => {
          if (response.destroyed || response.writableEnded) return;
          const failure = errorResponse(
            error instanceof URIError
              ? new HttpFailure(400, 'INVALID_URL', 'Invalid path encoding.')
              : error,
          );
          request.resume();
          if (failure.status === 413) response.setHeader('Connection', 'close');
          json(response, failure.status, {
            error: { code: failure.code, message: failure.message },
          });
        });
      requests.track(work);
    },
  );
  server.maxConnections = 128;
  server.listen(options.port ?? DEFAULT_SESSION_PORT, HOST);
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://${HOST}:${port}`,
    close() {
      if (!requests.closing) token.fill(0);
      return requests.close(server);
    },
  };
}
