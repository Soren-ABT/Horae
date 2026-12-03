import { KernelClient } from '../../../kernel/src/index.js';
import {
  CancelHostExecInputSchema,
  EnableHostExecInputSchema,
  GetHostExecInputSchema,
  RevokeHostExecInputSchema,
  RunHostExecInputSchema,
  type UserHostExecView,
} from '../../../contracts/src/host-exec-grant.js';
import type { HostExecRecord } from '../../../contracts/src/host-exec.js';
import {
  GetBackgroundJobsInputSchema,
  StartBackgroundJobInputSchema,
  StopBackgroundJobInputSchema,
  TailBackgroundJobInputSchema,
  type BackgroundJobRecord,
  type BackgroundJobTail,
  type UserBackgroundJobsView,
} from '../../../contracts/src/background-job.js';
import type { Identity, Applied, Receipt } from '../endpoint-types.js';
export interface HostExecPorts {
  client: Pick<KernelClient, 'request'>;
  changed: () => void;
  receipt: (identity: Identity) => Promise<Receipt>;
}
async function handleUserHostExec(ports: HostExecPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.userHostExec', GetHostExecInputSchema.parse(raw));
}
async function handleHostExecOutput(ports: HostExecPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.hostExecOutput', CancelHostExecInputSchema.parse(raw));
}
async function handleHostExecCancel(ports: HostExecPorts, raw: unknown): Promise<unknown> {
  const record = await ports.client.request<HostExecRecord>(
    'control.hostExecCancel',
    CancelHostExecInputSchema.parse(raw),
  );
  ports.changed();
  return record;
}
async function handleStartHostExec(ports: HostExecPorts, raw: unknown): Promise<unknown> {
  const record = await ports.client.request<HostExecRecord>(
    'control.hostExecStart',
    RunHostExecInputSchema.parse(raw),
  );
  ports.changed();
  return record;
}
async function handleStartJob(ports: HostExecPorts, raw: unknown): Promise<unknown> {
  const record = await ports.client.request<BackgroundJobRecord>(
    'control.jobStart',
    StartBackgroundJobInputSchema.parse(raw),
  );
  ports.changed();
  return record;
}
async function handleStopJob(ports: HostExecPorts, raw: unknown): Promise<unknown> {
  const record = await ports.client.request<BackgroundJobRecord>(
    'control.jobStop',
    StopBackgroundJobInputSchema.parse(raw),
  );
  ports.changed();
  return record;
}
async function handleUserJobs(ports: HostExecPorts, raw: unknown): Promise<unknown> {
  return ports.client.request<UserBackgroundJobsView>(
    'control.userJobs',
    GetBackgroundJobsInputSchema.parse(raw),
  );
}
async function handleJobTail(ports: HostExecPorts, raw: unknown): Promise<unknown> {
  return ports.client.request<BackgroundJobTail>(
    'control.jobTail',
    TailBackgroundJobInputSchema.parse(raw),
  );
}
async function handleEnableUserHostExec(
  ports: HostExecPorts,
  method: 'desktop.enableUserHostExec' | 'desktop.revokeUserHostExec',
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input =
    method === 'desktop.enableUserHostExec'
      ? EnableHostExecInputSchema.parse(raw)
      : RevokeHostExecInputSchema.parse(raw);
  const target =
    method === 'desktop.enableUserHostExec'
      ? 'control.userEnableHostExec'
      : 'control.userRevokeHostExec';
  let view: UserHostExecView;
  try {
    const result = await ports.client.request<Applied<UserHostExecView>>(target, {
      ...identity!,
      input,
    });
    view = result.result;
  } catch (error) {
    const prior = await ports.receipt(identity!).catch(() => ({
      found: false as const,
    }));
    if (!prior.found) throw error;
    view = prior.result as UserHostExecView;
  }
  ports.changed();
  return view;
}
export const HostExecEndpoints = {
  'desktop.userHostExec': handleUserHostExec,
  'desktop.hostExecOutput': handleHostExecOutput,
  'desktop.hostExecCancel': handleHostExecCancel,
  'desktop.startHostExec': handleStartHostExec,
  'desktop.startJob': handleStartJob,
  'desktop.stopJob': handleStopJob,
  'desktop.userJobs': handleUserJobs,
  'desktop.jobTail': handleJobTail,
  'desktop.enableUserHostExec': (
    ports: HostExecPorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleEnableUserHostExec(ports, 'desktop.enableUserHostExec', raw, identity),
  'desktop.revokeUserHostExec': (
    ports: HostExecPorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleEnableUserHostExec(ports, 'desktop.revokeUserHostExec', raw, identity),
};
