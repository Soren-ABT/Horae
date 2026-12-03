import { Engine } from '../engine.js';

export interface ScheduledRequestsPorts {
  engine: Pick<
    Engine,
    | 'userGetSchedule'
    | 'scheduledList'
    | 'scheduledGet'
    | 'scheduledCreate'
    | 'scheduledUpdate'
    | 'scheduledPause'
    | 'scheduledResume'
    | 'scheduledDelete'
    | 'scheduledRestore'
    | 'scheduledRunNow'
    | 'scheduledRuns'
    | 'scheduledFailures'
    | 'scheduledFailureAck'
    | 'scheduledBindThread'
    | 'scheduledTick'
    | 'scheduledPending'
    | 'scheduledReconcile'
    | 'scheduledRunDispatched'
    | 'scheduledRunRunning'
    | 'scheduledRunSettle'
  >;
}

export const ScheduledRequests = {
  'control.userGetSchedule': async (ports: ScheduledRequestsPorts, payload?: unknown) =>
    ports.engine.userGetSchedule(payload),
  'control.scheduledList': async (ports: ScheduledRequestsPorts, payload?: unknown) =>
    ports.engine.scheduledList(payload),
  'control.scheduledGet': async (ports: ScheduledRequestsPorts, payload?: unknown) =>
    ports.engine.scheduledGet(payload),
  'control.scheduledCreate': async (ports: ScheduledRequestsPorts, payload?: unknown) =>
    ports.engine.scheduledCreate(payload),
  'control.scheduledUpdate': async (ports: ScheduledRequestsPorts, payload?: unknown) =>
    ports.engine.scheduledUpdate(payload),
  'control.scheduledPause': async (ports: ScheduledRequestsPorts, payload?: unknown) =>
    ports.engine.scheduledPause(payload),
  'control.scheduledResume': async (ports: ScheduledRequestsPorts, payload?: unknown) =>
    ports.engine.scheduledResume(payload),
  'control.scheduledDelete': async (ports: ScheduledRequestsPorts, payload?: unknown) =>
    ports.engine.scheduledDelete(payload),
  'control.scheduledRestore': async (ports: ScheduledRequestsPorts, payload?: unknown) =>
    ports.engine.scheduledRestore(payload),
  'control.scheduledRunNow': async (ports: ScheduledRequestsPorts, payload?: unknown) =>
    ports.engine.scheduledRunNow(payload),
  'control.scheduledRuns': async (ports: ScheduledRequestsPorts, payload?: unknown) =>
    ports.engine.scheduledRuns(payload),
  'control.scheduledFailures': async (ports: ScheduledRequestsPorts, payload?: unknown) =>
    ports.engine.scheduledFailures(payload),
  'control.scheduledFailureAck': async (ports: ScheduledRequestsPorts, payload?: unknown) =>
    ports.engine.scheduledFailureAck(payload),
  'control.scheduledBindThread': async (ports: ScheduledRequestsPorts, payload?: unknown) =>
    ports.engine.scheduledBindThread(payload),
  'control.scheduledTick': async (ports: ScheduledRequestsPorts, payload?: unknown) =>
    ports.engine.scheduledTick(payload),
  'control.scheduledPending': async (ports: ScheduledRequestsPorts) =>
    ports.engine.scheduledPending(),
  'control.scheduledReconcile': async (ports: ScheduledRequestsPorts) =>
    ports.engine.scheduledReconcile(),
  'control.scheduledRunDispatched': async (ports: ScheduledRequestsPorts, payload?: unknown) =>
    ports.engine.scheduledRunDispatched(payload),
  'control.scheduledRunRunning': async (ports: ScheduledRequestsPorts, payload?: unknown) =>
    ports.engine.scheduledRunRunning(payload),
  'control.scheduledRunSettle': async (ports: ScheduledRequestsPorts, payload?: unknown) =>
    ports.engine.scheduledRunSettle(payload),
};
