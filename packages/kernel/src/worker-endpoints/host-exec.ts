import { Engine } from '../engine.js';

export interface HostExecRequestsPorts {
  engine: Pick<
    Engine,
    | 'userHostExecGet'
    | 'hostExecStart'
    | 'hostExecOutput'
    | 'hostExecCancel'
    | 'userStartJob'
    | 'userJobs'
    | 'userJobTail'
    | 'userJobStop'
  >;
}

export const HostExecRequests = {
  'control.userHostExec': async (ports: HostExecRequestsPorts, payload?: unknown) =>
    ports.engine.userHostExecGet(payload),
  'control.hostExecStart': async (ports: HostExecRequestsPorts, payload?: unknown) =>
    ports.engine.hostExecStart(payload),
  'control.hostExecOutput': async (ports: HostExecRequestsPorts, payload?: unknown) =>
    ports.engine.hostExecOutput(payload),
  'control.hostExecCancel': async (ports: HostExecRequestsPorts, payload?: unknown) =>
    ports.engine.hostExecCancel(payload),
  'control.jobStart': async (ports: HostExecRequestsPorts, payload?: unknown) =>
    ports.engine.userStartJob(payload),
  'control.userJobs': async (ports: HostExecRequestsPorts, payload?: unknown) =>
    ports.engine.userJobs(payload),
  'control.jobTail': async (ports: HostExecRequestsPorts, payload?: unknown) =>
    ports.engine.userJobTail(payload),
  'control.jobStop': async (ports: HostExecRequestsPorts, payload?: unknown) =>
    await ports.engine.userJobStop(payload),
};
