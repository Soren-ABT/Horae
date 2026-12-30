import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  listRegisteredKnowledge,
  reindexRegisteredKnowledge,
} from '../../../packages/kernel/src/knowledge-reindex.js';

const usage =
  'Use knowledge list --data-dir <existing-profile> [--offset <n>] [--limit <1..100>] or knowledge reindex <collection-id> <generation-hash> --data-dir <existing-profile> [--dry-run | --apply].';

function parseCommand(args: string[]) {
  const { values, positionals, tokens } = parseArgs({
    args,
    allowPositionals: true,
    tokens: true,
    options: {
      'data-dir': { type: 'string' },
      limit: { type: 'string' },
      offset: { type: 'string' },
      'dry-run': { type: 'boolean' },
      apply: { type: 'boolean' },
    },
  });
  const names = tokens.flatMap((token) => (token.kind === 'option' ? [token.name] : []));
  const profile = values['data-dir'];
  if (
    !profile?.trim() ||
    /^(?:[a-z][a-z0-9+.-]*:\/\/|[\\/]{2})/i.test(profile) ||
    names.length !== new Set(names).size ||
    tokens.some((token) => token.kind === 'option-terminator')
  )
    throw Error(usage);
  const dataDir = resolve(profile);
  const [action, collectionId, generationHash] = positionals;
  if (action === 'list' && positionals.length === 1 && !values.apply && !values['dry-run']) {
    if ([values.limit, values.offset].some((v) => v !== undefined && !/^\d+$/.test(v)))
      throw Error(usage);
    const limit = Number(values.limit ?? 50);
    const offset = Number(values.offset ?? 0);
    if (!Number.isSafeInteger(offset) || !Number.isInteger(limit) || limit < 1 || limit > 100)
      throw Error(usage);
    return { action, dataDir, limit, offset } as const;
  }
  if (
    action !== 'reindex' ||
    positionals.length !== 3 ||
    !collectionId ||
    !/^[A-Za-z0-9._-]{1,128}$/.test(collectionId) ||
    !generationHash ||
    !/^[a-f0-9]{64}$/.test(generationHash) ||
    values.offset !== undefined ||
    values.limit !== undefined ||
    (values['dry-run'] && values.apply)
  )
    throw Error(usage);
  return {
    action,
    dataDir,
    target: { collectionId, generationHash },
    apply: values.apply === true,
  } as const;
}

export async function runKnowledgeCli(args: string[]) {
  let command;
  try {
    command = parseCommand(args);
  } catch {
    throw Error(usage);
  }
  try {
    if (command.action === 'list')
      return listRegisteredKnowledge(command.dataDir, {
        offset: command.offset,
        limit: command.limit,
      });
    return await reindexRegisteredKnowledge(command.dataDir, command.target, command.apply);
  } catch (error) {
    // Keep file paths, catalog contents and validation inputs out of the CLI diagnostics.
    if (error instanceof Error) {
      const message = /^([A-Z][A-Z_0-9]{2,90})(?:$|: )/.exec(error.message)?.[1];
      if (message) throw Error(message);
    }
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    throw Error(/^[A-Z][A-Z_0-9]{2,90}$/.test(code) ? code : 'KNOWLEDGE_REINDEX_FAILED');
  }
}
