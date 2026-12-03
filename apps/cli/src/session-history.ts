import { createHash } from 'node:crypto';
import { mkdir, open, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { HoraeError, IdentifierSchema } from '../../../packages/contracts/src/index.js';
import { publish } from './output-file.js';
import { cliDataDirectory } from './profile-cli.js';

type Connection = { server: string; token: string };

async function historyPath(connection: Connection) {
  const directory = await realpath(process.cwd());
  const scope = createHash('sha256')
    .update(JSON.stringify([new URL(connection.server).origin, connection.token, directory]))
    .digest('hex');
  const root = process.env.HORAE_CLI_STATE_DIR
    ? resolve(process.env.HORAE_CLI_STATE_DIR)
    : join(cliDataDirectory(), 'cli-state');
  return join(root, 'sessions', `${scope}.session`);
}

export async function previousSession(connection: Connection): Promise<string> {
  const path = await historyPath(connection);
  const file = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT')
      throw new HoraeError(
        'NO_PREVIOUS_SESSION',
        'No previous CLI session in this directory for this server and credential.',
      );
    throw error;
  });
  try {
    const bytes = Buffer.alloc(130);
    const { bytesRead } = await file.read(bytes);
    const id = IdentifierSchema.safeParse(bytes.subarray(0, bytesRead).toString('utf8').trimEnd());
    if (bytesRead === bytes.length || !id.success)
      throw new HoraeError(
        'INVALID_SESSION_HISTORY',
        'The saved session ID is invalid. Use --resume with a session ID.',
      );
    return id.data;
  } finally {
    await file.close();
  }
}

export async function rememberSession(connection: Connection, sessionId: string) {
  const id = IdentifierSchema.parse(sessionId);
  const path = await historyPath(connection);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await publish(path, `${id}\n`);
}
