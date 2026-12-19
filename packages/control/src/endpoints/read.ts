import { ForkUserTaskCommandSchema } from '../../../contracts/src/task-branch.js';
import { TaskDiagnosticsInputSchema } from '../../../contracts/src/task-diagnostics.js';
import { GetTaskPlanInputSchema } from '../../../contracts/src/task-plan.js';
import {
  ReadAssistantPreviewSchema,
  type ReadAssistantPreview,
  type AssistantPreviewPage,
} from '../../../contracts/src/assistant-preview.js';
import {
  GetSubagentInputSchema,
  ListSubagentsInputSchema,
} from '../../../contracts/src/subagent.js';
import {
  DesktopReadInputSchema,
  type DesktopReadInput,
  type DesktopReadResult,
} from '../../../contracts/src/desktop-read.js';
import { z } from 'zod';
import { IdentifierSchema } from '../../../contracts/src/index.js';
import { type ConnectionRecord } from '../../../contracts/src/connections.js';
import { KernelClient } from '../../../kernel/src/index.js';
import {
  GetUserInboxInputSchema,
  GetUserSubmissionInputSchema,
  GetUserTaskInputSchema,
  type UserTaskView,
} from '../../../contracts/src/user-task.js';
import {
  ArtifactExportInputSchema,
  GetUserQuestionInputSchema,
} from '../../../contracts/src/user-task.js';
import type { DesktopSnapshot } from '../types.js';
import { CredentialVault } from '../vault.js';
import { fitTaskMessagePage } from '../task-message-page.js';
export interface ReadPorts {
  client: Pick<KernelClient, 'request' | 'list' | 'info' | 'events'>;
  credentialSupport: boolean | undefined;
  background: boolean;
  injectedProtector: boolean;
  vault: CredentialVault;
  stopping: boolean;
  readDesktop: (input: DesktopReadInput) => Promise<DesktopReadResult>;
  readAssistantPreview: (input: ReadAssistantPreview) => Promise<AssistantPreviewPage | null>;
  running: () => void;
  changed: () => void;
}
async function handleArtifactExport(ports: ReadPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.artifactExport', ArtifactExportInputSchema.parse(raw));
}
async function handleUserQuestion(ports: ReadPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.userQuestion', GetUserQuestionInputSchema.parse(raw));
}
async function handleSnapshot(ports: ReadPorts): Promise<unknown> {
  ports.credentialSupport ??=
    (ports.background || ports.injectedProtector) && (await ports.vault.available());
  const [tasks, runtime, connections] = await Promise.all([
    ports.client.list(),
    ports.client.info(),
    ports.client.request<ConnectionRecord[]>('connection.list'),
  ]);
  const boundedTasks = await Promise.all(
    tasks.map(
      async (view) =>
        (
          await ports.client.request<UserTaskView | null>('control.userTask', {
            taskId: view.task.id,
          })
        )?.view ?? view,
    ),
  );
  const snapshot: DesktopSnapshot = {
    tasks: boundedTasks,
    runtime,
    connectionCount: connections.length,
    backend: ports.background ? 'native-pipe' : 'stdio-preview',
    capabilities: {
      modelExecution: ports.background && ports.credentialSupport,
      codeExecution: false,
      ultra: ports.background && ports.credentialSupport,
      background: ports.background,
      credentials: ports.credentialSupport,
    },
    notice: ports.stopping
      ? '后台正在停止或等待未决操作对账；新执行已关闭。'
      : ports.background
        ? '本机后台已连接；模型与工具按当前授权执行。'
        : 'stdio 预览可保存任务计划和运行固定任务包；禁止保存密钥或发起模型调用。退出会关闭后台，任务与证据持久保存。',
  };
  return snapshot;
}
async function handleRead(ports: ReadPorts, raw: unknown): Promise<unknown> {
  return ports.readDesktop(DesktopReadInputSchema.parse(raw));
}
async function handleUserTask(ports: ReadPorts, raw: unknown): Promise<unknown> {
  const input = GetUserTaskInputSchema.parse(raw);
  const task = await ports.client.request<UserTaskView | null>('control.userTask', input);
  return fitTaskMessagePage(task, input.beforeSequence !== undefined);
}
async function handleForkUserTask(ports: ReadPorts, raw: unknown): Promise<unknown> {
  ports.running();
  return ports.client.request('user.fork', ForkUserTaskCommandSchema.parse(raw)).then((result) => {
    ports.changed();
    return result;
  });
}
async function handleListUserSubagents(ports: ReadPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('subagent.list', ListSubagentsInputSchema.parse(raw));
}
async function handleGetUserSubagent(ports: ReadPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('subagent.get', GetSubagentInputSchema.parse(raw));
}
async function handleUserInbox(ports: ReadPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.userInbox', GetUserInboxInputSchema.parse(raw));
}
async function handleUserSubmission(ports: ReadPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.userSubmission', GetUserSubmissionInputSchema.parse(raw));
}
async function handleEvents(ports: ReadPorts, raw: unknown): Promise<unknown> {
  return ports.client.events(IdentifierSchema.parse(raw));
}
async function handleArtifact(ports: ReadPorts, raw: unknown): Promise<unknown> {
  return ports.client.request(
    'artifact.read',
    z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .parse(raw),
  );
}
export const ReadEndpoints = {
  'desktop.sessionInfo': (ports: ReadPorts, raw: unknown) =>
    ports.client.request('control.sessionInfo', raw),
  'desktop.sessionSubmission': (ports: ReadPorts, raw: unknown) =>
    ports.client.request('control.sessionSubmission', raw),
  'desktop.sessionMessages': (ports: ReadPorts, raw: unknown) =>
    ports.client.request('control.sessionMessages', raw),
  'desktop.sessionRunResult': (ports: ReadPorts, raw: unknown) =>
    ports.client.request('control.sessionRunResult', raw),
  'desktop.sessionRunEvents': (ports: ReadPorts, raw: unknown) =>
    ports.client.request('control.sessionRunEvents', raw),
  'desktop.sessionArchive': (ports: ReadPorts, raw: unknown) =>
    ports.client.request('control.sessionArchive', raw),
  'desktop.sessionBundleManifest': (ports: ReadPorts, raw: unknown) =>
    ports.client.request('control.sessionBundleManifest', raw),
  'desktop.workspaceWatchSource': (ports: ReadPorts, raw: unknown) =>
    ports.client.request('control.workspaceWatchSource', raw),
  'desktop.sessionCheckpoints': (ports: ReadPorts, raw: unknown) =>
    ports.client.request('control.sessionCheckpoints', raw),
  'desktop.readAssistantPreview': async (ports: ReadPorts, raw: unknown) =>
    ports.readAssistantPreview(ReadAssistantPreviewSchema.parse(raw)),
  'desktop.taskDiagnostics': async (ports: ReadPorts, raw: unknown) =>
    ports.client.request('control.taskDiagnostics', TaskDiagnosticsInputSchema.parse(raw)),
  'desktop.getTaskPlan': async (ports: ReadPorts, raw: unknown) =>
    ports.client.request('control.getTaskPlan', GetTaskPlanInputSchema.parse(raw)),
  'desktop.artifactExport': handleArtifactExport,
  'desktop.userQuestion': handleUserQuestion,
  'desktop.snapshot': handleSnapshot,
  'desktop.read': handleRead,
  'desktop.userTask': handleUserTask,
  'desktop.forkUserTask': handleForkUserTask,
  'desktop.listUserSubagents': handleListUserSubagents,
  'desktop.getUserSubagent': handleGetUserSubagent,
  'desktop.userInbox': handleUserInbox,
  'desktop.userSubmission': handleUserSubmission,
  'desktop.events': handleEvents,
  'desktop.artifact': handleArtifact,
};
