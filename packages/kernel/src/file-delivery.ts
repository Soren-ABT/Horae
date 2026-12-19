import { createHash } from 'node:crypto';
import type { UserMessageRecord } from '../../contracts/src/user-task.js';
import { remainingReasoningSteps } from '../../contracts/src/reasoning-run-allowance.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import type { UserResultContext, UserResultPort } from './user-result-types.js';
import { orderedTaskTools } from './task-read-ledger.js';
import { currentFileRequirements, fileRequirements, reportsDelivery } from './file-requirements.js';
import { fileCheckpoint } from './file-checkpoint.js';
import { advertisedToolsInPrompt } from './native-tool-proposal.js';
import type { ModelExecutionRecord } from '../../contracts/src/index.js';

import type { RootTurnContextData, RootTurnContextHost } from './root-turn-context.js';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export function turnDeliveryProgress(
  data: RootTurnContextData,
  messages: UserMessageRecord[],
  artifacts: Pick<ArtifactStore, 'read'>,
  host: Pick<RootTurnContextHost, 'tools'>,
) {
  const { task, root, reasoning } = data;
  const { workspace, workspaceRevision } = data;
  const requirements =
    !reasoning &&
    !data.autoResponse &&
    workspace?.state === 'ACTIVE' &&
    workspace.authorizationVersion === task.authorizationVersion &&
    data.capabilities.allowedTools.includes('workspace.edit') &&
    currentFileRequirements(task, messages, artifacts, root.goal);
  return (
    requirements &&
    workspace &&
    workspaceRevision &&
    fileCheckpoint(
      artifacts,
      workspace,
      requirements,
      host
        .tools(task.id)
        .filter(
          (t) =>
            t.inputVersion === task.inputVersion &&
            t.contractVersion === task.contractVersion &&
            t.authorizationVersion === task.authorizationVersion &&
            t.workspaceId === workspace.id,
        ),
      workspaceRevision,
    ).checkpoint
  );
}
const notices = {
  zh: {
    ask: '尚未确认文件已保存。当前没有可用的项目写入权限，要检查项目访问设置吗？',
    retry: '还没有收到目标文件的写入回执，正在重新核对请求。',
    missing: '未确认写入目标文件。请查看本轮工具记录，文件可能尚未保存。',
    mismatch: '写入回执与目标文件或指定内容不符。请先检查本轮变更。',
  },
  en: {
    ask: 'The file has no confirmed write. Would you like to review project access?',
    retry: 'No write receipt for the requested file yet. Rechecking the request.',
    missing: 'The requested file has no confirmed write. Check the tool results before continuing.',
    mismatch:
      'The recorded change does not match the requested file or exact content. Check the changes before continuing.',
  },
};
const retryHashes = new Set(Object.values(notices).map((n) => hash(n.retry)));
export function isDeliveryReminder(message: UserMessageRecord) {
  return (
    message.role === 'assistant' &&
    message.kind === 'invalid' &&
    retryHashes.has(message.artifactHash)
  );
}

// Restrict the stop check to a direct create/save instruction plus the assistant's
// own claim or promise. Text can prompt another model turn, never authorize a write.
export function deliveryIntent(input: string, answer: string) {
  const requirements = fileRequirements(input);
  if (!requirements || !reportsDelivery(answer)) return;
  return {
    locale: requirements.locale,
    path: requirements.paths[0],
    expected: requirements.expected,
    ...(requirements.paths.length > 1 && { paths: requirements.paths }),
  };
}

export type FileCheck = { retry: boolean; notice: string; ask?: 'zh' | 'en' };
export function checkFileDelivery(
  store: Store,
  artifacts: ArtifactStore,
  host: UserResultPort,
  ctx: UserResultContext,
): FileCheck | undefined {
  const { task, turn, run, state, parsed, facts } = ctx;
  if (
    !(ctx.degraded || parsed?.kind === 'candidate') ||
    ctx.recovery ||
    ctx.staleReport ||
    turn.reasoning ||
    turn.reasoningAdvisory ||
    turn.collaboration?.phase === 'REVIEW' ||
    turn.duringDialogue ||
    run.scheduledDeadline ||
    run.reasoningOnlyWorkUnitId ||
    run.state !== 'ACTIVE' ||
    state.runId !== run.id ||
    !facts.terminal ||
    facts.hasErrors ||
    facts.reason !== 'complete' ||
    task.status === 'CANCELLED' ||
    task.stopReason === 'UNKNOWN_EFFECT_OR_BILL' ||
    task.inputVersion !== turn.inputVersion ||
    task.contractVersion !== turn.contractVersion
  )
    return;
  const op = host.op(task.id, turn.operationId);
  if (
    op.status !== 'SUCCEEDED' ||
    op.ownerEpoch !== task.ownerEpoch ||
    op.authorizationVersion !== task.authorizationVersion ||
    host.costBoundViolated(task.id)
  )
    return;
  if (!reportsDelivery(ctx.responseText)) return;
  const messages = store.recordsForTask<UserMessageRecord>('user-message', task.id);
  const intent = currentFileRequirements(
    task,
    messages,
    artifacts,
    store.getRecord<{ goal: string }>('user-root', task.id)?.goal,
  );
  if (!intent) return;
  const workspace = host.workspace(task.id);
  const noticesForTask = notices[intent.locale];
  const turns = host
    .userTurns(task.id)
    .filter(
      (t) =>
        t.ordinal < turn.ordinal &&
        t.inputVersion === task.inputVersion &&
        t.contractVersion === task.contractVersion,
    );
  const prior = new Map(turns.map((t) => [t.id, t]));
  const tools = orderedTaskTools(store, task.id).filter(
    (r) =>
      prior.get(r.sourceTurnId)?.operationId === r.sourceOperationId &&
      r.inputVersion === task.inputVersion &&
      r.contractVersion === task.contractVersion,
  );
  // A non-workspace artifact is not proof of a project file. Do not infer absence
  // either, or replay an external action to find out whether it succeeded.
  const external = tools.some((t) =>
    /^(workspace[.]run|agent[.]delegate|mcp[.]call|browser[.]control|procedures[.]apply|objects[.]transform)$/.test(
      t.call.name,
    ),
  );
  if (
    !task.allowedCapabilities?.includes('workspace.edit') ||
    workspace?.state !== 'ACTIVE' ||
    workspace.authorizationVersion !== task.authorizationVersion
  ) {
    if (external || turn.collaboration || tools.some((t) => t.call.name === 'workspace.edit'))
      return;
    return { retry: false, notice: noticesForTask.ask, ask: intent.locale };
  }
  const current = tools.filter((t) => t.authorizationVersion === task.authorizationVersion);
  const { checkpoint, unexpected, writes } = fileCheckpoint(artifacts, workspace, intent, current);
  const missing = checkpoint.targets.filter((t) => t.state !== 'confirmed');
  if (!missing.length) return;
  if (external && !intent.paths.length) return;
  // Allow a new reminder only when a requested file was actually added since
  // the last one. The target count bounds the number of such retries.
  const reminders = messages.flatMap((m) => {
    const t = m.turnId && prior.get(m.turnId);
    return t && t.runId === run.id && isDeliveryReminder(m) ? [t.ordinal] : [];
  });
  const lastReminder = Math.max(-1, ...reminders);
  const progress = writes.some((w) => (prior.get(w.sourceTurnId)?.ordinal ?? -1) > lastReminder);
  const request = store.getRecord<ModelExecutionRecord>(
    'model-execution',
    turn.operationId,
  )?.request;
  const retry =
    !external &&
    !unexpected &&
    current.length === tools.length &&
    missing.every((t) => t.state === 'unverified') &&
    (!reminders.length || (progress && reminders.length < checkpoint.targets.length)) &&
    tools.every((t) => t.state === 'SUCCEEDED' && t.resultStatus === 'OK') &&
    remainingReasoningSteps(run) >= 2 &&
    (facts.billing.status === 'KNOWN' || facts.billing.status === 'UNPRICED') &&
    !!request &&
    advertisedToolsInPrompt(request.prompt).includes('workspace.edit');
  return {
    retry,
    notice: retry
      ? noticesForTask.retry
      : writes.length
        ? noticesForTask.mismatch
        : noticesForTask.missing,
  };
}
