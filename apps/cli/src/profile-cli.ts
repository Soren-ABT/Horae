import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  SaveApiConnectionInputSchema,
  SaveModelEntryInputSchema,
  type ModelResourceCatalog,
} from '../../../packages/contracts/src/model-resources.js';
import type { PipeDaemonClient } from '../../../packages/control/src/pipe-client.js';

const PROFILE_NAME = /^[a-z][a-z0-9_-]{0,62}$/;
const providers = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  google: 'https://generativelanguage.googleapis.com',
};

export function cliDataDirectory() {
  if (process.platform === 'win32')
    return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Horae');
  if (process.platform === 'darwin')
    return join(homedir(), 'Library', 'Application Support', 'Horae');
  return join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'horae');
}

function profilesDirectory() {
  return process.env.HORAE_PROFILES_DIR
    ? resolve(process.env.HORAE_PROFILES_DIR)
    : join(cliDataDirectory(), 'profiles');
}

function profileDirectory(name: string): string {
  if (!PROFILE_NAME.test(name))
    throw new Error('Profile names use lowercase letters, digits, - and _.');
  return join(profilesDirectory(), name);
}

export async function existingProfile(name: string) {
  const directory = profileDirectory(name);
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('INVALID_PROFILE_DIRECTORY');
  return directory;
}

export async function selectedProfileDirectory(name?: string, directory?: string) {
  if (name && directory) throw new Error('Choose one of --data-dir and --profile.');
  if (name) return existingProfile(name);
  const desktop = process.env.APPDATA
    ? join(process.env.APPDATA, 'Horae', 'runtime')
    : '.horae/desktop';
  return resolve(directory ?? process.env.HORAE_DATA_DIR ?? desktop);
}

export async function connectProfile(dataDir: string, start = true) {
  const { PipeDaemonClient } = await import('../../../packages/control/src/pipe-client.js');
  return PipeDaemonClient.connect({
    dataDir,
    nodePath: process.execPath,
    daemonPath: fileURLToPath(new URL('../../daemon/src/main.js', import.meta.url)),
    start,
  });
}

const missing = (error: unknown) =>
  error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
const print = (value: unknown) => void process.stdout.write(JSON.stringify(value) + '\n');

function stableId(prefix: string, parts: string[]) {
  return (
    prefix + '-' + createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
  );
}

async function configureModel(
  control: PipeDaemonClient,
  input: {
    provider: string | undefined;
    endpoint: string | undefined;
    model: string | undefined;
    apiKey: string;
    makeDefault: boolean;
  },
) {
  const provider = SaveApiConnectionInputSchema.shape.provider.parse(input.provider);
  const target = SaveApiConnectionInputSchema.shape.endpoint.parse(
    input.endpoint ?? providers[provider],
  );
  const connectionId = stableId('api', [provider, target]);
  const model = SaveModelEntryInputSchema.shape.model.parse(input.model);
  const modelEntryId = stableId('model', [connectionId, model]);
  let catalog = await control.request<ModelResourceCatalog>('desktop.initializeModelResources');
  const prior = catalog.connections.find((item) => item.id === connectionId);
  const connection = SaveApiConnectionInputSchema.parse({
    id: connectionId,
    ...(prior && {
      expectedRevision: prior.revision,
      quota: prior.quota,
      quotaGroupId: prior.quotaGroupId,
      enabled: prior.enabled,
    }),
    label: prior?.label ?? provider,
    provider,
    endpoint: target,
    apiKey: input.apiKey,
  });
  catalog = await control.request<ModelResourceCatalog>('desktop.saveApiConnection', connection);
  if (!catalog.models.some((item) => item.id === modelEntryId))
    catalog = await control.request<ModelResourceCatalog>('desktop.saveModelEntry', {
      id: modelEntryId,
      apiConnectionId: connectionId,
      model,
    });
  const pool = catalog.pools.find((item) => item.role === catalog.preferences.executorPool);
  if (
    pool &&
    (input.makeDefault || pool.members.length === 0) &&
    pool.defaultModelEntryId !== modelEntryId
  ) {
    const members = pool.members.some((item) => item.modelEntryId === modelEntryId)
      ? pool.members
      : [...pool.members, { modelEntryId }];
    await control.request('desktop.saveRolePool', {
      role: pool.role,
      expectedRevision: pool.revision,
      members,
      defaultModelEntryId: modelEntryId,
      strategy: 'FIXED',
    });
  }
  return { connectionId, modelEntryId };
}

export async function profileCommand(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      provider: { type: 'string' },
      endpoint: { type: 'string' },
      model: { type: 'string' },
      default: { type: 'boolean' },
    },
  });
  const [action, name, path, ...extra] = positionals;
  if (action === 'list' && !name) {
    const profiles = await readdir(profilesDirectory(), { withFileTypes: true }).catch(
      (error: unknown) => {
        if (missing(error)) return [];
        throw error;
      },
    );
    return print(
      profiles
        .filter((item) => item.isDirectory() && PROFILE_NAME.test(item.name))
        .map((item) => item.name)
        .sort(),
    );
  }
  if (!action || !name || extra.length) throw new Error('Use horae profile <action> <name>.');
  const directory = profileDirectory(name);
  if (action === 'create' && !path) {
    await mkdir(profilesDirectory(), { recursive: true, mode: 0o700 });
    await mkdir(directory, { mode: 0o700 });
    const { KernelClient } = await import('../../../packages/kernel/src/index.js');
    const kernel = await KernelClient.open(directory);
    await kernel.close();
    return print({ name, directory });
  }
  if (action === 'restore' && path) {
    const { restoreBackup } = await import('../../../packages/storage/src/backup-restore.js');
    restoreBackup(resolve(path), directory);
    return print({ name, directory });
  }
  if (!(
    (action === 'stop' && !path) ||
    (action === 'backup' && path) ||
    (action === 'model' && !path && values.model && values.provider)
  ))
    throw new Error('Unknown profile action or missing required arguments.');
  await existingProfile(name);
  const apiKey = action === 'model' ? process.env.HORAE_MODEL_API_KEY : undefined;
  delete process.env.HORAE_MODEL_API_KEY;
  delete process.env.HORAE_SERVER_TOKEN;
  if (action === 'model' && !apiKey)
    throw new Error('Set HORAE_MODEL_API_KEY for this invocation.');
  const control = await connectProfile(directory, action !== 'stop');
  try {
    if (action === 'stop') {
      await control.shutdown();
      print({ name, stopped: true });
    } else if (action === 'backup' && path) {
      await control.request('profile.backup', resolve(path));
      print({ name, backup: resolve(path) });
    } else if (apiKey) {
      print(
        await configureModel(control, {
          provider: values.provider,
          endpoint: values.endpoint,
          model: values.model,
          apiKey,
          makeDefault: values.default ?? false,
        }),
      );
    }
  } finally {
    await control.close();
  }
}
