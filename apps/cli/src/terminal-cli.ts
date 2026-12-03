import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { HoraeError } from '../../../packages/contracts/src/index.js';
import type { UserHostExecView } from '../../../packages/contracts/src/host-exec-grant.js';
import type { SessionInfo, TerminalRef } from '../../../packages/contracts/src/session-api.js';
import type { HoraeClient } from '../../../packages/sdk/src/index.js';
import { connectProfile, selectedProfileDirectory } from './profile-cli.js';
import { sessionClient } from './session-client.js';

const print = (value: unknown) => void process.stdout.write(JSON.stringify(value) + '\n');
const DETACH = '\x1d';
const dimensions = () => ({
  columns: Math.min(500, process.stdout.columns ?? 80),
  rows: Math.min(300, process.stdout.rows ?? 24),
});

function int(value: string | undefined, fallback: number) {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error('Expected a non-negative integer option.');
  return Number(value);
}

async function localGrant(
  id: string,
  action: 'grant' | 'revoke',
  root?: string,
  profile?: string,
  dataDir?: string,
) {
  delete process.env.HORAE_SERVER_TOKEN;
  delete process.env.HORAE_MODEL_API_KEY;
  const control = await connectProfile(await selectedProfileDirectory(profile, dataDir));
  try {
    const session = await control.request<SessionInfo | null>('desktop.sessionInfo', {
      taskId: id,
    });
    if (!session) throw new HoraeError('SESSION_NOT_FOUND', 'The session is unavailable.');
    const reply = await control.request<UserHostExecView>(
      action === 'grant' ? 'desktop.enableUserHostExec' : 'desktop.revokeUserHostExec',
      { taskId: id, expectedRevision: session.revision, ...(root && { rootPath: resolve(root) }) },
    );
    print(reply.grant);
  } finally {
    await control.close();
  }
}

async function watch(api: HoraeClient, ref: TerminalRef, readOnly: boolean, offset: number) {
  const controller = new AbortController();
  const signal = controller.signal;
  const detach = () => controller.abort();
  const initial = await api.readTerminal(ref, offset);
  const owner = readOnly ? null : await api.attachTerminal(ref, initial.terminal.ownerRevision);
  const stdin = process.stdin;
  const raw = !!stdin.isTTY && !readOnly;
  let sequence = 0;
  let inputError: unknown;
  let inFlight = Promise.resolve();
  const onResize = () => {
    if (owner && !signal.aborted)
      void api.resizeTerminal(ref, owner, dimensions(), signal).catch((error: unknown) => {
        if (!signal.aborted) {
          inputError = error;
          detach();
        }
      });
  };
  const onInput = (text: string) => {
    stdin.pause();
    const escape = raw ? text.indexOf(DETACH) : -1;
    const data = escape >= 0 ? text.slice(0, escape) : text;
    inFlight = inFlight
      .then(async () => {
        if (!owner || signal.aborted) return;
        for (const chunk of data.match(/[\s\S]{1,1024}/gu) ?? []) {
          await api.writeTerminal(ref, owner, ++sequence, chunk, signal);
        }
        if (escape >= 0) detach();
        if (!signal.aborted) stdin.resume();
      })
      .catch((error: unknown) => {
        if (!signal.aborted) inputError = error;
        detach();
      });
  };
  process.once('SIGINT', detach);
  process.once('SIGTERM', detach);
  try {
    if (owner) {
      if (raw) stdin.setRawMode(true);
      stdin.setEncoding('utf8');
      stdin.on('data', onInput);
      process.stdout.on('resize', onResize);
      stdin.resume();
    }
    while (!signal.aborted) {
      const page = await api.readTerminal(ref, offset, signal);
      if (page.truncated) process.stderr.write('PTY replay starts at byte ' + page.from + '.\n');
      if (page.dataBase64 && !process.stdout.write(Buffer.from(page.dataBase64, 'base64')))
        await once(process.stdout, 'drain', { signal });
      offset = page.to;
      if (offset < page.terminal.outputEnd) continue;
      const state = page.terminal.state;
      if (state === 'EXITED') {
        if (page.terminal.exitCode) process.exitCode = 1;
        return;
      }
      if (state === 'LOST' || state === 'FAILED')
        throw new HoraeError('PTY_NOT_RUNNING', `Terminal outcome ${state}.`);
      await delay(80, undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    detach();
    process.off('SIGINT', detach);
    process.off('SIGTERM', detach);
    process.stdout.off('resize', onResize);
    if (owner) {
      stdin.off('data', onInput);
      stdin.pause();
      if (raw) stdin.setRawMode(false);
    }
    await inFlight;
    if (inputError) throw inputError;
  }
}

export async function terminalCommand(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      server: { type: 'string' },
      profile: { type: 'string' },
      'data-dir': { type: 'string' },
      'request-id': { type: 'string' },
      'read-only': { type: 'boolean' },
      after: { type: 'string' },
      columns: { type: 'string' },
      rows: { type: 'string' },
    },
  });
  const [action, id, item, ...extra] = positionals;
  if (!action || !id || extra.length) throw new Error('Use horae terminal <action> <session-id>.');
  if ((action === 'grant' && item) || (action === 'revoke' && !item))
    return localGrant(id, action, item, values.profile, values['data-dir']);
  const api = sessionClient(values.server);
  if (action === 'open' && !item) {
    const grant = await api.terminalGrant(id);
    if (!grant)
      throw new HoraeError(
        'PTY_GRANT_REQUIRED',
        'Run terminal grant for a local project directory.',
      );
    const size = dimensions();
    return print(
      await api.openTerminal(id, {
        requestId: values['request-id'] ?? randomUUID(),
        grantVersion: grant.version,
        columns: int(values.columns, size.columns),
        rows: int(values.rows, size.rows),
      }),
    );
  }
  if (!item) throw new Error('A terminal ID is required.');
  const ref = { sessionId: id, terminalId: item };
  const after = int(values.after, 0);
  if (action === 'read') return print(await api.readTerminal(ref, after));
  if (action === 'attach') return watch(api, ref, values['read-only'] ?? false, after);
  if (action === 'close') {
    const { terminal } = await api.readTerminal(ref);
    const owner = await api.attachTerminal(ref, terminal.ownerRevision);
    return print(await api.closeTerminal(ref, owner));
  }
  throw new Error('Unknown terminal action.');
}
