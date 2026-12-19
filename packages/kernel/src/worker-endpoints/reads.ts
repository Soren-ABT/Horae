import { NetOperationAuthority } from '../net-operations.js';
import { readStopState } from '../stop-state.js';
import { DesktopReadModel } from '../desktop-read.js';
import { Engine } from '../engine.js';
import type { ArtifactStore, Store } from '../../../storage/src/index.js';
import { readTaskDiagnostics } from '../task-diagnostics.js';
import { getTaskPlan } from '../task-plan-state.js';
import { controlIdentity } from '../worker-control-receipts.js';
import type { WorkerMessage } from '../worker-endpoint-types.js';
import { readSessionInfo, readSessionRunEvents, readSessionRunResult } from '../session-read.js';
import { readSessionSubmission } from '../session-submission-read.js';
import { readSessionMessages } from '../session-message-page.js';
import { readSessionCheckpoints } from '../session-rewind.js';
import { exportSessionArchive } from '../session-transfer.js';
import { exportSessionBundle } from '../session-bundle.js';
import { workspaceWatchSource } from '../workspace-watch-source.js';

export interface ReadsRequestsPorts {
  store: Store;
  artifacts: Pick<ArtifactStore, 'directory' | 'pathFor' | 'read' | 'readRange' | 'put'>;
  owner: { id: string; epoch: number };
  desktopRead: Pick<DesktopReadModel, 'read'>;
  network: Pick<NetOperationAuthority, 'releasedIds'>;
  controlReceipt: (raw: unknown) => { found: false } | { found: true; result: unknown };
  engine: Pick<
    Engine,
    | 'command'
    | 'userNextTurn'
    | 'userInboxApply'
    | 'userInboxYield'
    | 'userToolNext'
    | 'userToolBatch'
    | 'userToolResult'
    | 'userToolPending'
    | 'executionLog'
    | 'recordArtifactExport'
    | 'userQuestionGet'
    | 'userGet'
    | 'userSubmissionGet'
    | 'queryUserMessages'
    | 'openUserMessageSearchSource'
    | 'view'
    | 'list'
  >;
}

type CommandKind = 'command';
async function handleCommand(
  ports: ReadsRequestsPorts,
  message: WorkerMessage<CommandKind>,
): Promise<unknown> {
  let result: unknown;
  result = ports.engine.command(message.payload);
  return result;
}

async function handleNoop(ports: ReadsRequestsPorts, payload?: unknown): Promise<unknown> {
  let result: unknown;
  result = ports.store.transaction(() => {
    ports.store.assertOwner(ports.owner.id, ports.owner.epoch, Date.now());
    const previous = ports.controlReceipt(payload);
    if (previous.found) return { result: previous.result, applied: false };
    const identity = controlIdentity(payload);
    ports.store.putReceipt(identity.id, identity.hash, null);
    return { result: null, applied: true };
  });
  return result;
}

async function handleControlCommand(ports: ReadsRequestsPorts, raw?: unknown): Promise<unknown> {
  let result: unknown;
  const payload = raw as { id: string; hash: string; command: unknown };
  result = ports.store.transaction(() => {
    ports.store.assertOwner(ports.owner.id, ports.owner.epoch, Date.now());
    const previous = ports.controlReceipt(payload);
    if (previous.found) return { result: previous.result, applied: false };
    const identity = controlIdentity(payload);
    const value = ports.engine.command(payload.command);
    ports.store.putReceipt(identity.id, identity.hash, value);
    return { result: value, applied: true };
  });
  return result;
}

export const ReadsRequests = {
  'control.sessionInfo': (ports: ReadsRequestsPorts, payload?: unknown) =>
    readSessionInfo(ports.store, ports.artifacts, payload),
  'control.sessionSubmission': (ports: ReadsRequestsPorts, payload?: unknown) =>
    readSessionSubmission(ports.store, payload),
  'control.sessionMessages': (ports: ReadsRequestsPorts, payload?: unknown) =>
    readSessionMessages(ports.store, ports.artifacts, payload),
  'control.sessionRunResult': (ports: ReadsRequestsPorts, payload?: unknown) =>
    readSessionRunResult(ports.store, ports.artifacts, payload),
  'control.sessionRunEvents': (ports: ReadsRequestsPorts, payload?: unknown) =>
    readSessionRunEvents(ports.store, ports.artifacts, payload),
  'control.sessionArchive': (ports: ReadsRequestsPorts, payload?: unknown) =>
    exportSessionArchive(ports.store, ports.artifacts, payload),
  'control.sessionBundleManifest': (ports: ReadsRequestsPorts, payload?: unknown) =>
    exportSessionBundle(ports.store, ports.artifacts, payload),
  'control.workspaceWatchSource': (ports: ReadsRequestsPorts, payload?: unknown) =>
    workspaceWatchSource(ports.store, payload),
  'control.sessionCheckpoints': (ports: ReadsRequestsPorts, payload?: unknown) =>
    readSessionCheckpoints(ports.store, ports.artifacts, payload),
  'desktop.read': async (ports: ReadsRequestsPorts, payload?: unknown) =>
    ports.desktopRead.read(payload),
  command: (ports: ReadsRequestsPorts, payload?: unknown) =>
    handleCommand(ports, { kind: 'command', payload }),
  'user.nextTurn': async (ports: ReadsRequestsPorts, payload?: unknown) =>
    ports.engine.userNextTurn(payload),
  'user.inboxApply': async (ports: ReadsRequestsPorts, payload?: unknown) =>
    ports.engine.userInboxApply(payload),
  'user.inboxYield': async (ports: ReadsRequestsPorts, payload?: unknown) =>
    ports.engine.userInboxYield(payload),
  'user.toolNext': async (ports: ReadsRequestsPorts, payload?: unknown) =>
    ports.engine.userToolNext(payload),
  'user.toolBatch': async (ports: ReadsRequestsPorts, payload?: unknown) =>
    ports.engine.userToolBatch(payload),
  'user.toolRecover': async (ports: ReadsRequestsPorts, payload?: unknown) =>
    ports.engine.userToolNext(payload, true),
  'user.toolResult': async (ports: ReadsRequestsPorts, payload?: unknown) =>
    ports.engine.userToolResult(payload),
  'user.toolPending': async (ports: ReadsRequestsPorts, payload?: unknown) =>
    ports.engine.userToolPending(payload),
  'control.executionLog': async (ports: ReadsRequestsPorts, payload?: unknown) =>
    ports.engine.executionLog(payload),
  'control.receipt': async (ports: ReadsRequestsPorts, payload?: unknown) =>
    ports.controlReceipt(payload),
  'control.artifactExport': async (ports: ReadsRequestsPorts, payload?: unknown) =>
    ports.engine.recordArtifactExport(payload),
  'control.userQuestion': async (ports: ReadsRequestsPorts, payload?: unknown) =>
    ports.engine.userQuestionGet(payload),
  'control.userTask': async (ports: ReadsRequestsPorts, payload?: unknown) =>
    ports.engine.userGet(payload),
  'control.taskDiagnostics': async (ports: ReadsRequestsPorts, payload?: unknown) =>
    readTaskDiagnostics(ports.store, ports.artifacts, payload),
  'control.getTaskPlan': async (ports: ReadsRequestsPorts, payload?: unknown) =>
    getTaskPlan(ports.store, payload),
  'control.userSubmission': async (ports: ReadsRequestsPorts, payload?: unknown) =>
    ports.engine.userSubmissionGet(payload),
  'control.queryUserMessages': async (ports: ReadsRequestsPorts, payload?: unknown) =>
    ports.engine.queryUserMessages(payload),
  'control.openUserMessageSearchSource': async (ports: ReadsRequestsPorts, payload?: unknown) =>
    ports.engine.openUserMessageSearchSource(payload),
  'control.stopState': async (ports: ReadsRequestsPorts, payload?: unknown) =>
    readStopState(ports.store, ports.owner, () => ports.network.releasedIds(), payload),
  'control.noop': handleNoop,
  'control.command': handleControlCommand,
  view: async (ports: ReadsRequestsPorts, payload?: unknown) => ports.engine.view(String(payload)),
  list: async (ports: ReadsRequestsPorts) => ports.engine.list(),
  events: async (ports: ReadsRequestsPorts, raw?: unknown) => {
    const payload = raw as { taskId?: string; after: number };
    return ports.store.events(payload.taskId, payload.after);
  },
  'event.cursor': async (ports: ReadsRequestsPorts) =>
    (
      ports.store.db.prepare('SELECT COALESCE(MAX(seq), 0) AS cursor FROM events').get() as {
        cursor: number;
      }
    ).cursor,
};
