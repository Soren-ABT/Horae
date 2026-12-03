import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
  WorkflowCommandSchema,
  WorkflowDefinitionSchema,
  WorkflowRunRequestSchema,
} from '../../../packages/contracts/src/workflow.js';
import { sessionClient } from './session-client.js';

const load = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, 'utf8'));

export async function runWorkflowCli(args: string[]): Promise<unknown> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      server: { type: 'string' },
      revision: { type: 'string' },
      background: { type: 'boolean', default: false },
    },
  });
  const [action, target, ...rest] = positionals;
  if (rest.length) throw new Error('Provide at most one workflow ID or input file.');
  const api = sessionClient(values.server);
  if ((action === 'list' || action === 'definitions' || action === 'schedules') && !target)
    return api.workflow({ action });
  if (!target) throw new Error('Provide a workflow ID or JSON input file.');
  if (action === 'apply') return api.workflow(WorkflowCommandSchema.parse(await load(target)));
  if (action === 'define')
    return api.workflow({
      action,
      definition: WorkflowDefinitionSchema.parse(await load(target)),
      expectedRevision: values.revision === undefined ? null : Number(values.revision),
    });
  if (action === 'definition') return api.workflow({ action, definitionId: target });
  if (action === 'get' || action === 'result') return api.workflow({ action, runId: target });
  if (action === 'wait') {
    await api.waitWorkflow(target);
    return api.workflow({ action: 'result', runId: target });
  }
  if (action === 'start') {
    const run = await api.workflow({
      action,
      input: WorkflowRunRequestSchema.parse(await load(target)),
    });
    if (values.background) return run;
    await api.waitWorkflow(run.id);
    return api.workflow({ action: 'result', runId: run.id });
  }
  if (action === 'pause' || action === 'resume' || action === 'cancel') {
    const prior = await api.workflow({ action: 'get', runId: target });
    return api.workflow({
      action,
      runId: target,
      expectedRevision: values.revision === undefined ? prior.revision : Number(values.revision),
    });
  }
  throw new Error(
    'Use workflow define|definition|definitions|start|get|wait|result|pause|resume|cancel|list|schedules|apply.',
  );
}
