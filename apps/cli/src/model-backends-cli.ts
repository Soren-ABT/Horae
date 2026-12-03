import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { ManageModelResourcesSchema } from '../../../packages/contracts/src/model-resources.js';
import { sessionClient } from './session-client.js';

export async function runModelBackendsCli(args: string[]) {
  const {
    values,
    positionals: [action, filename, ...rest],
  } = parseArgs({ args, allowPositionals: true, options: { server: { type: 'string' } } });
  if (rest.length || (action === 'list' ? filename : !filename))
    throw new Error(
      'Use models list | connection|model|pool|preferences|catalog|test <input.json>.',
    );
  const input = filename ? JSON.parse(await readFile(filename, 'utf8')) : undefined;
  const key = process.env.HORAE_MODEL_API_KEY;
  const command = ManageModelResourcesSchema.parse({
    action,
    ...(filename
      ? {
          input: action === 'connection' && key ? { ...input, apiKey: key } : input,
        }
      : {}),
  });
  return sessionClient(values.server).manageModels(command);
}
