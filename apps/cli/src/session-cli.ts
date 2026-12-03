import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { open, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { publish } from './output-file.js';
import { previousSession, rememberSession } from './session-history.js';
import { forkForPrint, printSessionIds, resumedSession } from './session-identity.js';
import { printRun, submittedRun, submitPrintMessage, writeFrame } from './session-print-run.js';
import { parseArgs } from 'node:util';
import { HoraeError, IdentifierSchema, ModeSchema } from '../../../packages/contracts/src/index.js';
import { WorkspaceLanguageQuerySchema } from '../../../packages/contracts/src/workspace-language.js';
import { NativeSandboxQuerySchema } from '../../../packages/contracts/src/native-sandbox.js';
import {
  ImportSessionArchiveSchema,
  MAX_SESSION_ARCHIVE_BYTES,
} from '../../../packages/contracts/src/session-archive.js';
import { SESSION_BUNDLE_MAGIC } from '../../../packages/contracts/src/session-bundle.js';
import {
  DEFAULT_SESSION_PORT,
  openSessionServer,
} from '../../../packages/control/src/session-server.js';
import { HoraeClient, type RunRef } from '../../../packages/sdk/src/index.js';
import { openCompanionServer } from '../../../packages/control/src/companion-server.js';
import { connectProfile, selectedProfileDirectory } from './profile-cli.js';
import { sessionClient, sessionConnection, sessionCredential } from './session-client.js';
export { sessionClient };

const serverOption = { server: { type: 'string' } } as const;
const requestOption = { 'request-id': { type: 'string' } } as const;
const writeJson = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');

function integer(raw: string | undefined, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d{1,16}$/.test(raw) || !Number.isSafeInteger(value) || value > max)
    throw new Error(`Expected an integer between 0 and ${max}.`);
  return value;
}

function signals() {
  const abort = new AbortController();
  const interrupt = () => abort.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  return {
    signal: abort.signal,
    dispose() {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
    },
  };
}

export async function serveSessions(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      'data-dir': { type: 'string' },
      profile: { type: 'string' },
      port: { type: 'string' },
      'companion-port': { type: 'string' },
      'companion-host': { type: 'string' },
      'companion-origin': { type: 'string' },
      'companion-cert': { type: 'string' },
      'companion-key': { type: 'string' },
    },
  });
  const token = sessionCredential();
  delete process.env.HORAE_SERVER_TOKEN;
  const port = integer(values.port, DEFAULT_SESSION_PORT, 65535);
  const companionPort = values['companion-port'];
  const host = values['companion-host'];
  const origin = values['companion-origin'];
  const certFile = values['companion-cert'];
  const keyFile = values['companion-key'];
  if (
    (companionPort === undefined && (host || origin || certFile || keyFile)) ||
    !!certFile !== !!keyFile
  )
    throw new Error('Specify --companion-port and provide both TLS files for HTTPS.');
  const tls =
    certFile && keyFile
      ? { cert: await readFile(certFile), key: await readFile(keyFile) }
      : undefined;
  const control = await connectProfile(
    await selectedProfileDirectory(values.profile, values['data-dir']),
  );
  const stop = signals();
  try {
    const server = await openSessionServer(control, { token, port });
    let companion: Awaited<ReturnType<typeof openCompanionServer>> | undefined;
    try {
      if (companionPort !== undefined)
        companion = await openCompanionServer(control, {
          port: integer(companionPort, 0, 65535),
          ...(host ? { host } : {}),
          ...(origin ? { origin } : {}),
          ...(tls ? { tls } : {}),
        });
      writeJson({
        url: server.url,
        apiVersion: 1,
        ...(companion && { companionUrl: new URL('/attach', companion.origin).href }),
      });
      if (!stop.signal.aborted)
        await new Promise<void>((done) =>
          stop.signal.addEventListener('abort', () => done(), { once: true }),
        );
    } finally {
      await Promise.all([server.close(), companion?.close()]);
    }
  } finally {
    stop.dispose();
    await control.close();
  }
}

async function promptFrom(args: string[]): Promise<string | undefined> {
  if (args.length !== 1 || args[0] !== '-') return args.length ? args.join(' ') : undefined;
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > 65536) throw new Error('The prompt exceeds 64 KiB.');
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes));
}

const execOptions = {
  ...serverOption,
  ...requestOption,
  json: { type: 'boolean' },
  'input-format': { type: 'string' },
  'replay-user-messages': { type: 'boolean' },
  'output-format': { type: 'string' },
  'include-partial-messages': { type: 'boolean' },
  'no-partial-messages': { type: 'boolean' },
  session: { type: 'string' },
  'session-id': { type: 'string' },
  name: { type: 'string', short: 'n' },
  resume: { type: 'string', short: 'r' },
  continue: { type: 'boolean', short: 'c' },
  'fork-session': { type: 'boolean' },
  print: { type: 'boolean', short: 'p' },
  run: { type: 'string' },
  after: { type: 'string' },
  project: { type: 'string' },
  model: { type: 'string' },
  mode: { type: 'string' },
  'max-steps': { type: 'string' },
  'max-turns': { type: 'string' },
  'output-schema': { type: 'string' },
  'json-schema': { type: 'string' },
  'output-last-message': { type: 'string' },
} as const;

function parseExecArgs(args: string[]) {
  return parseArgs({ args, options: execOptions, allowPositionals: true });
}

async function printRunOptions(values: ReturnType<typeof parseExecArgs>['values']) {
  if (values['output-schema'] !== undefined && values['json-schema'] !== undefined)
    throw new Error('Choose one schema source with --output-schema or --json-schema.');
  const schema = values['json-schema'] ?? values['output-schema'];
  const output =
    schema === undefined
      ? undefined
      : await (
          await import('./structured-output.js')
        ).structuredOutput(schema, values['json-schema'] !== undefined ? 'inline' : 'file');
  const limit = values['max-turns'] ?? values['max-steps'];
  const maxSteps = limit === undefined ? undefined : integer(limit, 16, 200);
  if (
    values['max-turns'] !== undefined &&
    values['max-steps'] !== undefined &&
    integer(values['max-steps'], 16, 200) !== maxSteps
  )
    throw new Error('--max-turns and --max-steps must agree.');
  return { output, maxSteps };
}

function printOutputMode(values: ReturnType<typeof parseExecArgs>['values']) {
  const format = values['output-format'] ?? (values.json ? 'stream-json' : 'text');
  if (
    (format !== 'text' && format !== 'json' && format !== 'stream-json') ||
    (values.json && format !== 'stream-json')
  )
    throw new Error(
      'Choose --output-format text, json or stream-json. --json selects stream-json.',
    );
  const stream = format === 'stream-json';
  if (values['include-partial-messages'] && values['no-partial-messages'])
    throw new Error('Choose either --include-partial-messages or --no-partial-messages.');
  if (!stream && (values['include-partial-messages'] || values['no-partial-messages']))
    throw new Error('Partial-message options require --output-format stream-json or --json.');
  return { format, stream, includePreview: stream && !values['no-partial-messages'] } as const;
}

export async function execSession(args: string[], printMode = false): Promise<void> {
  const { values, positionals } = parseExecArgs(args);
  const { format, stream, includePreview } = printOutputMode(values);
  const inputFormat = values['input-format'] ?? 'text';
  if (!['text', 'stream-json'].includes(inputFormat))
    throw new Error('Choose --input-format text or stream-json.');
  const framed = inputFormat === 'stream-json';
  if (values['replay-user-messages'] && !(framed && stream))
    throw new Error(
      '--replay-user-messages requires --input-format stream-json and --output-format stream-json.',
    );
  if (
    framed &&
    (values.run !== undefined ||
      (positionals.length && !(positionals.length === 1 && positionals[0] === '-')))
  )
    throw new Error(
      '--input-format stream-json reads new messages from stdin. Omit a positional prompt and --run.',
    );
  const { source, destination } = printSessionIds(values);
  if (
    values.name !== undefined &&
    (source !== undefined || values.continue) &&
    !values['fork-session']
  )
    throw new Error('Use --name when creating a conversation or with --fork-session.');
  const connection = sessionConnection(values.server);
  const api = new HoraeClient(connection);
  let sessionId = values.continue ? await previousSession(connection) : source;
  if (values['fork-session'] && (!sessionId || values.run !== undefined))
    throw new Error('Use --fork-session with --resume or --continue and omit --run.');
  const trackHistory = printMode || values.print || values.continue || values['fork-session'];
  const saveHistory = (id: string) =>
    rememberSession(connection, id).catch(() => {
      process.stderr.write(
        `Could not save local CLI history. Resume this session with --resume ${id}.\n`,
      );
    });
  const fromPipe =
    (printMode || values.print) && !sessionId && positionals.length === 0 && !process.stdin.isTTY;
  const prompt = framed ? undefined : await promptFrom(fromPipe ? ['-'] : positionals);
  const requestId = IdentifierSchema.parse(values['request-id'] ?? randomUUID());
  const { output, maxSteps } = await printRunOptions(values);
  if (
    (values.run && (!sessionId || prompt !== undefined)) ||
    (sessionId && (values.project || values.model || values.mode)) ||
    (maxSteps !== undefined && (maxSteps === 0 || (prompt === undefined && !framed)))
  )
    throw new Error(
      'Invalid combination of session, run, prompt, project, model, mode or step limit.',
    );
  const after = integer(values.after, 0);
  if (
    values['fork-session'] &&
    prompt === undefined &&
    !framed &&
    (output || values['output-last-message'] !== undefined || values.after !== undefined)
  )
    throw new Error('A fork needs a prompt to produce a final message or stream run events.');
  const stop = signals();
  const signal = stop.signal;
  try {
    const resumed =
      values.resume !== undefined ? await resumedSession(api, values.resume, signal) : undefined;
    if (resumed) sessionId = resumed.id;
    const start = {
      ...(destination && { sessionId: destination }),
      ...(values.name !== undefined && { title: values.name }),
      ...(values.mode && { mode: ModeSchema.parse(values.mode) }),
      ...(values.project && { projectId: values.project }),
      ...(values.model && { modelEntryId: values.model }),
      ...(maxSteps !== undefined && { maxSteps }),
      ...(output && { finalInstruction: output.instruction }),
    };
    const runOptions = {
      format,
      includePreview,
      after,
      output,
      lastMessagePath: values['output-last-message'],
    };
    const fork =
      sessionId && values['fork-session']
        ? (id: string) =>
            forkForPrint(api, sessionId!, id, !!values.continue, signal, destination, values.name)
        : undefined;
    if (framed) {
      const { printInputStream } = await import('./session-print-input.js');
      return await printInputStream(
        api,
        process.stdin,
        {
          start,
          sessionId,
          requestId: values['request-id'],
          runOptions,
          replay: !!values['replay-user-messages'],
          saveSession: trackHistory ? saveHistory : undefined,
          fork: fork ? async (id) => (await fork(id)).sessionId : undefined,
        },
        signal,
      );
    }
    if (fork) {
      const branch = await fork(requestId);
      sessionId = branch.sessionId;
      await saveHistory(sessionId);
      if (prompt === undefined) {
        if (format === 'text') process.stdout.write(sessionId + '\n');
        else writeJson({ type: 'session.forked', ...branch });
        return;
      }
    }
    let ref: RunRef;
    if (sessionId) {
      const session = resumed?.id === sessionId ? resumed : await api.session(sessionId, signal);
      let runId = values.run ?? session.run?.id;
      if (prompt !== undefined) {
        const message = output ? `${prompt}\n\n${output.instruction}` : prompt;
        const submission = await submitPrintMessage(
          api,
          session,
          {
            requestId,
            prompt: message,
            maxSteps,
            retry: !!values['request-id'],
          },
          signal,
        );
        runId = (await submittedRun(api, submission, signal)).runId;
      }
      if (!runId) throw new HoraeError('RUN_NOT_FOUND', 'This session has no run to attach to.');
      ref = { sessionId: session.id, runId };
    } else {
      if (prompt === undefined)
        throw new Error('Provide a prompt, - for stdin, or --session to resume listening.');
      ref = await api.start({ ...start, requestId, prompt }, signal);
    }
    if (trackHistory && !values['fork-session']) await saveHistory(ref.sessionId);
    const result = await printRun(api, ref, runOptions, signal);
    if (format === 'json') await writeFrame(result, signal);
  } catch (error) {
    if (!signal.aborted) throw error;
    process.exitCode = 130;
  } finally {
    stop.dispose();
  }
}

const reviewerOptions = {
  model: { type: 'string' },
  'expected-revision': { type: 'string' },
  'disable-reviewer': { type: 'boolean' },
  'max-reviews': { type: 'string' },
  'auto-approve-create': { type: 'string', multiple: true },
} as const;

const languageOptions = {
  operation: { type: 'string' },
  'revision-hash': { type: 'string' },
  line: { type: 'string' },
  character: { type: 'string' },
  offset: { type: 'string' },
  limit: { type: 'string' },
} as const;

function languageQuery(path: string, options: { [K in keyof typeof languageOptions]?: string }) {
  const operation = options.operation ?? 'diagnostics';
  return WorkspaceLanguageQuerySchema.parse({
    path,
    operation,
    revisionHash: options['revision-hash'],
    ...(operation === 'diagnostics'
      ? { offset: integer(options.offset, 0, 2000), limit: integer(options.limit, 50, 100) }
      : {
          position: { line: integer(options.line, -1), character: integer(options.character, -1) },
        }),
  });
}

async function configureReviewer(
  api: HoraeClient,
  id: string,
  values: {
    model?: string;
    'expected-revision'?: string;
    'disable-reviewer'?: boolean;
    'max-reviews'?: string;
    'auto-approve-create'?: string[];
  },
) {
  if (Boolean(values.model) === Boolean(values['disable-reviewer']))
    throw new Error('Specify either --model or --disable-reviewer.');
  return api.configureApprovalReviewer(id, {
    expectedRevision:
      values['expected-revision'] === undefined
        ? (await api.approvalReviewerPolicy(id)).revision
        : integer(values['expected-revision'], 0),
    modelEntryId: values.model ?? null,
    maxReviews: integer(values['max-reviews'], 5, 20),
    autoApproveNewFiles: values['auto-approve-create'] ?? [],
  });
}

async function webSearchCommand(api: HoraeClient, action: string): Promise<void> {
  if (!['status', 'configure', 'disable'].includes(action))
    throw new Error('Use horae session web-search status|configure|disable.');
  const settings = await api.webSearchSettings();
  if (action === 'status') return void writeJson(settings);
  const apiKey = action === 'configure' ? process.env.HORAE_BRAVE_SEARCH_API_KEY?.trim() : null;
  if (apiKey === undefined || apiKey === '')
    throw new Error('Set HORAE_BRAVE_SEARCH_API_KEY to configure the search provider.');
  writeJson(await api.configureWebSearch({ expectedRevision: settings.revision, apiKey }));
}

async function networkCommand(
  api: HoraeClient,
  id: string,
  action: string | undefined,
  revision: string | undefined,
  domains: string[],
): Promise<void> {
  if (!action || action === 'status') return void writeJson(await api.network(id));
  if (action !== 'grant' && action !== 'revoke')
    throw new Error('Use horae session network <id> status|grant|revoke.');
  const expectedRevision =
    revision === undefined ? (await api.session(id)).revision : integer(revision, 0);
  writeJson(
    action === 'grant'
      ? await api.grantNetwork(id, { expectedRevision, domains })
      : await api.revokeNetwork(id, { expectedRevision }),
  );
}

async function sessionArchiveCommand(
  api: HoraeClient,
  action: string,
  id: string,
  objectId: string | undefined,
  options: {
    requestId: string;
    model?: string | undefined;
    portable?: boolean | undefined;
    output?: string | undefined;
  },
) {
  if (action === 'export' && objectId) {
    if (options.portable) {
      await publish(objectId, await api.exportBundle(id));
      return void writeJson({
        sessionId: id,
        path: resolve(objectId),
        format: 'horae-session-bundle-v1',
      });
    }
    const archive = await api.archive(id);
    await publish(objectId, JSON.stringify(archive));
    return void writeJson({ sessionId: id, path: resolve(objectId), sha256: archive.sha256 });
  }
  if (action === 'import' && !objectId) {
    const file = await open(id, 'r');
    try {
      const input = {
        requestId: options.requestId,
        ...(options.model && { modelEntryId: options.model }),
      };
      const magic = Buffer.from(SESSION_BUNDLE_MAGIC);
      const prefix = Buffer.alloc(magic.length);
      await file.read(prefix, 0, prefix.length, 0);
      if (prefix.equals(magic)) {
        const stream = Readable.toWeb(
          file.createReadStream({ start: 0, autoClose: false }),
        ) as unknown as ReadableStream<Uint8Array>;
        return void writeJson(await api.importBundle(input, stream));
      }
      if ((await file.stat()).size > MAX_SESSION_ARCHIVE_BYTES)
        throw new HoraeError(
          'SESSION_ARCHIVE_TOO_LARGE',
          'The portable transcript exceeds one MiB.',
        );
      const { archive } = ImportSessionArchiveSchema.parse({
        ...input,
        archive: JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(await file.readFile()),
        ),
      });
      return void writeJson(await api.importArchive({ ...input, archive }));
    } finally {
      await file.close();
    }
  }
  if (action === 'bundle-manifest' && !objectId)
    return void writeJson(await api.bundleManifest(id));
  if (action === 'bundle-artifact' && objectId && options.output) {
    await publish(options.output, await api.bundleArtifact(id, objectId));
    return void writeJson({ sessionId: id, hash: objectId, path: resolve(options.output) });
  }
  throw new Error('Invalid session archive command. See horae --help.');
}

function parseSessionCommandArgs(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
      ...serverOption,
      ...requestOption,
      ...reviewerOptions,
      ...languageOptions,
      query: { type: 'string' },
      archived: { type: 'string' },
      project: { type: 'string' },
      cursor: { type: 'string' },
      run: { type: 'string' },
      after: { type: 'string' },
      before: { type: 'string' },
      scope: { type: 'string' },
      path: { type: 'string' },
      portable: { type: 'boolean' },
      output: { type: 'string' },
      'continuation-id': { type: 'string' },
      through: { type: 'string' },
      budget: { type: 'string' },
      reason: { type: 'string' },
      'policy-revision': { type: 'string' },
      domain: { type: 'string', multiple: true },
      cancel: { type: 'boolean' },
    },
  });
}

async function listSessionsCommand(
  values: ReturnType<typeof parseSessionCommandArgs>['values'],
): Promise<void> {
  const archived = values.archived;
  if (
    archived !== undefined &&
    archived !== 'include' &&
    archived !== 'only' &&
    archived !== 'exclude'
  )
    throw new Error('Choose --archived exclude, include or only.');
  writeJson(
    await sessionClient(values.server).listSessions({
      ...(archived && { archived }),
      ...(values.query !== undefined && { query: values.query }),
      ...(values.project !== undefined && { projectId: values.project || null }),
      ...(values.limit !== undefined && { limit: integer(values.limit, 20, 50) }),
      ...(values.cursor !== undefined && { cursor: values.cursor }),
    }),
  );
}

export async function sessionCommand(args: string[]): Promise<void> {
  const { values, positionals } = parseSessionCommandArgs(args);
  const [action, id, objectId, ...extra] = positionals;
  if (action === 'list' && id === undefined) return listSessionsCommand(values);
  if (!action || !id || extra.length) throw new Error('Use horae session <action> <session-id>.');
  const api = sessionClient(values.server);
  if (action === 'messages' && objectId === undefined)
    return void writeJson(
      await api.getSessionMessages(id, {
        ...(values.after !== undefined && { afterSequence: integer(values.after, 0) }),
        ...(values.limit !== undefined && { limit: integer(values.limit, 20, 50) }),
        ...(values.cursor !== undefined && { cursor: values.cursor }),
      }),
    );
  const requestId = values['request-id'] ?? randomUUID();
  if (action === 'web-search' && !objectId) return webSearchCommand(api, id);
  if (action === 'rename' && objectId !== undefined)
    return void writeJson(
      await api.renameSession(id, {
        requestId,
        title: objectId,
        ...(values['expected-revision'] !== undefined && {
          expectedRevision: integer(values['expected-revision'], 0),
        }),
      }),
    );
  if (action === 'network')
    return networkCommand(api, id, objectId, values['expected-revision'], values.domain ?? []);
  if (['export', 'import', 'bundle-manifest', 'bundle-artifact'].includes(action))
    return sessionArchiveCommand(api, action, id, objectId, { ...values, requestId });
  if (action === 'status') return void writeJson(await api.session(id));
  if (action === 'watch-workspace' && !objectId) {
    const stop = signals();
    try {
      for await (const event of api.watchWorkspace(id, {
        ...(values.path && { path: values.path }),
        signal: stop.signal,
      }))
        if (!writeJson(event)) await once(process.stdout, 'drain', { signal: stop.signal });
    } catch (error) {
      if (!stop.signal.aborted) throw error;
    } finally {
      stop.dispose();
    }
    return;
  }
  if (action === 'checkpoints')
    return void writeJson(
      await api.checkpoints(id, values.after === undefined ? undefined : integer(values.after, 0)),
    );
  if (action === 'rewind' || action === 'rewind-files') {
    if (values.before === undefined)
      throw new Error('Choose a user message with --before <sequence>.');
    const scope = action === 'rewind-files' ? 'files' : values.scope;
    if (scope !== 'files' && scope !== 'conversation' && scope !== 'both')
      throw new Error('Choose --scope files, conversation, or both.');
    const checkpoint = {
      requestId,
      expectedRevision:
        values['expected-revision'] === undefined
          ? (await api.session(id)).revision
          : integer(values['expected-revision'], 0),
      beforeSequence: integer(values.before, 0),
    };
    return void writeJson(
      await api.rewind(
        id,
        scope === 'files'
          ? { ...checkpoint, scope }
          : {
              ...checkpoint,
              scope,
              ...(values['continuation-id'] && { continuationId: values['continuation-id'] }),
              ...(values.budget !== undefined && { budgetLimit: integer(values.budget, 0) }),
            },
      ),
    );
  }
  if (action === 'submission' && objectId)
    return void writeJson(await api.submission(id, objectId));
  if (action === 'approvals')
    return void writeJson(await api.approvals(id, integer(values.after, 0)));
  if (action === 'language' && objectId)
    return void writeJson(await api.workspaceLanguage(id, languageQuery(objectId, values)));
  if (action === 'approval-review' && objectId)
    return void writeJson(await api.approvalReview(id, objectId));
  if (action === 'approval-reviewer' && !objectId)
    return void writeJson(await api.approvalReviewerPolicy(id));
  if (action === 'configure-approval-reviewer' && !objectId)
    return void writeJson(await configureReviewer(api, id, values));
  if (
    action === 'review-approval' &&
    objectId &&
    values.model &&
    values['policy-revision'] !== undefined
  )
    return void writeJson(
      await api.startApprovalReview(id, objectId, {
        modelEntryId: values.model,
        policyRevision: integer(values['policy-revision'], 0),
      }),
    );
  if (
    (action === 'approve' || action === 'deny') &&
    objectId &&
    values['policy-revision'] !== undefined
  ) {
    return void writeJson(
      await api.decide(id, objectId, {
        requestId,
        policyRevision: integer(values['policy-revision'], 0),
        decision: action === 'approve' ? 'APPROVE' : 'DENY',
        ...(values.reason && { reason: values.reason }),
      }),
    );
  }
  const session = await api.session(id);
  if (action === 'fork' && values.budget !== undefined && values.through !== undefined)
    return void writeJson(
      await api.fork(id, {
        requestId,
        revision: session.revision,
        throughSequence: integer(values.through, 0),
        budgetLimit: integer(values.budget, 0),
      }),
    );
  const runId = values.run ?? session.fence.runId;
  if (!runId) throw new HoraeError('RUN_NOT_FOUND', 'The session has no run.');
  const ref = { sessionId: id, runId };
  if (action === 'result') return void writeJson(await api.result(ref));
  if (action === 'resume') {
    await api.resume(ref, { requestId, revision: session.revision });
  } else if (action === 'stop' || action === 'pause') {
    await api.stop(ref, {
      requestId,
      ownerEpoch: session.fence.ownerEpoch,
      action: action === 'pause' ? 'PAUSE' : values.cancel ? 'CANCEL' : 'INTERRUPT',
    });
  } else throw new Error('Unknown session action or missing required arguments.');
  writeJson(await api.result(ref));
}

export async function sandboxCommand(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      ...serverOption,
      argv: { type: 'string' },
      cwd: { type: 'string' },
      write: { type: 'boolean' },
      export: { type: 'string', multiple: true },
      timeout: { type: 'string' },
      'revision-hash': { type: 'string' },
    },
  });
  const [action, taskId, ...extra] = positionals;
  if (action !== 'run' || !taskId || extra.length || !values.argv)
    throw new Error('Use horae sandbox run <session-id> --argv <JSON array>.');
  const input = NativeSandboxQuerySchema.parse({
    argv: JSON.parse(values.argv),
    cwd: values.cwd,
    revisionHash: values['revision-hash'],
    access: values.write ? 'WORKSPACE_WRITE' : 'READ_ONLY',
    timeoutMs: integer(values.timeout, 30_000, 120_000),
    exportPaths: values.export ?? [],
  });
  const result = await sessionClient(values.server).runSandbox(taskId, input);
  writeJson(result);
  if (result.exitCode !== 0 || result.timedOut) process.exitCode = 1;
}
