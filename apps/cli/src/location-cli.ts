import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { LocationCommandSchema } from '../../../packages/contracts/src/execution-location.js';
import { SessionExecutionCommandSchema } from '../../../packages/contracts/src/user-execution.js';
import { sessionClient } from './session-client.js';

const usage = 'Use location list|info|probe|snapshot|pull|push|attach|jobs|apply.';
export async function runLocationCli(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      server: { type: 'string' },
      revision: { type: 'string' },
      'request-id': { type: 'string' },
      'expected-hash': { type: 'string' },
    },
  });
  const [action, id, target, file, ...rest] = positionals;
  if (rest.length) throw new Error(usage);
  const api = sessionClient(values.server);
  if (action === 'list' && !id) return api.locations({ action });
  if (action === 'info' && id && !target) return api.locations({ action, id });
  if (action === 'apply' && id && !target)
    return api.locations(LocationCommandSchema.parse(JSON.parse(await readFile(id, 'utf8'))));
  if (action === 'jobs' && id && !target) return api.execution(id, { action: 'list' });
  if (action === 'job-command' && id && target && !file)
    return api.execution(
      id,
      SessionExecutionCommandSchema.parse(JSON.parse(await readFile(target, 'utf8'))),
    );
  const revision = Number(values.revision);
  if (!id || !Number.isSafeInteger(revision) || revision < 1)
    throw new Error('Provide a location ID and --revision.');
  const selected = { id, revision };
  if (action === 'probe' && !target) return api.locations({ action, ...selected });
  if (action === 'snapshot' && !target)
    return api.locations({ action, ...selected, requestId: values['request-id'] ?? randomUUID() });
  if (action === 'files' && !file)
    return api.locations({
      action: 'list_files',
      ...selected,
      ...(target ? { path: target } : {}),
    });
  if (action === 'pull' && target && file) {
    const { data, ...remote } = await api.locations({
      action: 'read_file',
      ...selected,
      path: target,
    });
    await writeFile(file, Buffer.from(data, 'base64'), { flag: 'wx' });
    return remote;
  }
  if (action === 'push' && target && file && values['expected-hash']) {
    const data = (await readFile(file)).toString('base64');
    return api.locations(
      LocationCommandSchema.parse({
        action: 'write_file',
        ...selected,
        path: target,
        expectedHash: values['expected-hash'] === 'new' ? null : values['expected-hash'],
        data,
      }),
    );
  }
  if (action === 'attach' && target && !file) {
    const probe = await api.locations({ action: 'probe', ...selected });
    if (probe.status !== 'AVAILABLE') throw new Error(probe.reason);
    const session = await api.session(target);
    return api.execution(target, {
      action: 'enable',
      environmentId: id,
      environmentRevision: revision,
      expectedRevision: session.revision,
      requestId: values['request-id'] ?? randomUUID(),
    });
  }
  throw new Error(usage);
}
