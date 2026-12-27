import { createHash } from 'node:crypto';
import type { UserMessageRecord, UserQuestionView } from '../../contracts/src/user-task.js';
import { remainingReasoningSteps } from '../../contracts/src/reasoning-run-allowance.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import type { UserResultContext, UserResultPort } from './user-result-types.js';
import { orderedTaskTools } from './task-read-ledger.js';
import {
  currentFileRequirements,
  fileRequirements,
  isPendingDelivery,
  reportsDelivery,
} from './file-requirements.js';
import { fileCheckpoint, type FileCheckpoint } from './file-checkpoint.js';
import { copyRequirement, issuedRead } from './read-proof.js';
import type { RequestedRead } from './read-request.js';
import { advertisedToolsInPrompt } from './native-tool-proposal.js';
import type { ModelExecutionRecord } from '../../contracts/src/index.js';

import type { RootTurnContextData } from './root-turn-context.js';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

/** Only a completely refused batch which passed every other policy can
 * prompt a new proposal. Never requeue an old request or carry over a grant. */
export function canCorrectFileTarget(store: Store, host: UserResultPort, ctx: UserResultContext) {
  const { task, run, turn, state, facts } = ctx;
  if (
    run.state !== 'ACTIVE' ||
    state.runId !== run.id ||
    run.scheduledDeadline ||
    turn.reasoning ||
    turn.collaboration ||
    turn.reasoningAdvisory ||
    turn.duringDialogue ||
    run.reasoningOnlyWorkUnitId ||
    remainingReasoningSteps(run) < 2 ||
    !facts.terminal ||
    facts.hasErrors ||
    !['KNOWN', 'UNPRICED'].includes(facts.billing.status) ||
    (facts.billing.status === 'KNOWN' && facts.billing.exceedsDeclaredTokenCeiling)
  )
    return false;
  const earlier = new Set(
    host
      .userTurns(task.id)
      .filter((t) => t.runId === run.id && t.ordinal < turn.ordinal)
      .map((t) => t.id),
  );
  return !orderedTaskTools(store, task.id).some(
    (t) =>
      earlier.has(t.sourceTurnId) && t.call.name === 'workspace.edit' && t.state !== 'SUCCEEDED',
  );
}

export function turnDeliveryProgress(
  store: Pick<Store, 'getRecord'>,
  data: RootTurnContextData,
  messages: UserMessageRecord[],
  artifacts: Pick<ArtifactStore, 'read'>,
  read?: RequestedRead,
) {
  const { task, root, reasoning } = data;
  const { workspace, workspaceRevision } = data;
  const requirements =
    !reasoning &&
    !data.autoResponse &&
    workspace?.state === 'ACTIVE' &&
    workspace.authorizationVersion === task.authorizationVersion &&
    data.capabilities.allowedTools.includes('workspace.edit') &&
    currentFileRequirements(store, task, messages, artifacts, root.goal, workspace.id);
  if (!requirements || !workspace || !workspaceRevision) return;
  const fromVersion = requirements.continuation?.fromVersion ?? task.inputVersion;
  const { checkpoint: deliveryProgress } = fileCheckpoint(
    artifacts,
    workspace,
    copyRequirement(requirements, read, artifacts),
    data.ledger
      .tools()
      .filter(
        (t) =>
          t.inputVersion >= fromVersion &&
          t.inputVersion <= task.inputVersion &&
          t.contractVersion === task.contractVersion &&
          t.authorizationVersion === task.authorizationVersion &&
          t.workspaceId === workspace.id,
      ),
    workspaceRevision,
  );
  const last = messages.at(-1);
  const previous = requirements.continuation?.notice;
  const checkDelivery =
    last &&
    last.inputVersion === task.inputVersion &&
    last.contractVersion === task.contractVersion &&
    (isDeliveryReminder(last) ||
      samePendingDelivery(last, deliveryProgress, data) ||
      (previous &&
        last.role === 'user' &&
        last.sequence === previous.sequence + 1 &&
        samePendingDelivery(previous, deliveryProgress, data, task.inputVersion - 1)));
  return { deliveryProgress, ...(checkDelivery && { checkDelivery: true as const }) };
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
function isDeliveryReminder(message: UserMessageRecord) {
  return (
    message.role === 'assistant' &&
    message.kind === 'invalid' &&
    retryHashes.has(message.artifactHash)
  );
}

// Compatibility probe for callers interested in explicit completion claims.
// A named target is checked independently of this heuristic at settlement.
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

export type FileCheck = {
  retry: boolean;
  read?: true;
  notice: string;
  ask?: 'zh' | 'en';
  targets?: FileCheckpoint['targets'];
  explanation?: true;
  resumeAtAuthorization?: number;
};

// The user started another run from the stopped task. Rebuild the checklist
// before repeating any guidance, including after application restart.
function samePendingDelivery(
  message: UserMessageRecord,
  progress: FileCheckpoint,
  data: RootTurnContextData,
  version = data.task.inputVersion,
) {
  if (
    data.autoResponse ||
    data.run.scheduledDeadline ||
    data.run.reasoningOnlyWorkUnitId ||
    !isPendingDelivery(message, data.task, version)
  )
    return false;
  const targets = message.fileDelivery!.targets!;
  return (
    progress.targets.length === targets.length &&
    progress.targets.some((t) => t.state === 'unverified' || t.appendOnly) &&
    progress.targets.every(
      (t, i) =>
        t.path === targets[i]?.path &&
        t.state === targets[i]?.state &&
        t.appendOnly === targets[i]?.appendOnly,
    )
  );
}

// Preserve an actual request for clarification or a refusal. An unrelated
// caveat later in a success report must not disable the receipt check.
function reportsBlocker(text: string) {
  const start = text
    .trimStart()
    .slice(0, 600)
    .replace(/^[#*\s-]+/u, '');
  return (
    /^(?:(?:抱歉|很抱歉)[，,。\s]*)?(?:(?:我|当前|目前|现在|暂时|仍然|还|由于|因为)\s*){0,3}(?:无法|不能|没有权限|无权|未能|未获|未创建|未写入|未保存|请确认|请提供|需要你|请先|请问|是否|尚未|还没|拒绝|目标文件已存在|文件已存在)/u.test(
      start,
    ) ||
    /^(?:sorry[,.! ]+)?(?:i(?:['’]m| am)?\s+|we\s+)?(?:(?:am |still )?(?:unable|cannot|can['’]t|could not|couldn['’]t|did not|didn['’]t|won['’]t|will not|have not|haven['’]t|need (?:your|more)|do not have|don['’]t have)|please (?:confirm|provide)|permission denied|(?:the )?file already exists)\b/iu.test(
      start,
    ) ||
    /^(?:what|which|where|should|would|do you|can you|could you)\b[^.!?\n]*\?/iu.test(start)
  );
}

function deliveryHistory(
  store: Store,
  host: UserResultPort,
  { task, turn }: UserResultContext,
  fromVersion: number,
) {
  const turns = host
    .userTurns(task.id)
    .filter(
      (t) =>
        t.ordinal < turn.ordinal &&
        t.inputVersion >= fromVersion &&
        t.inputVersion <= task.inputVersion &&
        t.contractVersion === task.contractVersion,
    );
  const prior = new Map(turns.map((t) => [t.id, t]));
  const tools = orderedTaskTools(store, task.id).filter(
    (r) =>
      prior.get(r.sourceTurnId)?.operationId === r.sourceOperationId &&
      prior.get(r.sourceTurnId)?.inputVersion === r.inputVersion &&
      r.contractVersion === task.contractVersion,
  );
  return { prior, tools };
}

const readNotices = {
  zh: {
    retry: '还没有完整的读取回执，正在核对源文件。',
    unverified: '没有核实源文件的全部内容。请核对文件路径和读取权限。',
    unavailable: '当前会话还不能读取该文件。请选择包含它的项目，或直接提供文件内容。',
  },
  en: {
    retry: 'Checking the source file for a complete read receipt.',
    unverified: 'The source file could not be fully verified. Check the path and read access.',
    unavailable:
      'This chat cannot read the file yet. Select its project or provide the file contents.',
  },
};
function checkRequestedRead(
  ctx: UserResultContext,
  request: ModelExecutionRecord['request'],
  read: RequestedRead,
  messages: UserMessageRecord[],
  host: UserResultPort,
  canContinue: boolean,
): FileCheck {
  const { task, run, turn, facts } = ctx;
  const n = readNotices[read.language];
  const ids = new Set(
    host
      .userTurns(task.id)
      .filter((t) => t.runId === run.id && t.ordinal < turn.ordinal)
      .map((t) => t.id),
  );
  const seen = (text: string) =>
    messages.some(
      (m) =>
        m.turnId && ids.has(m.turnId) && m.artifactHash === hash(text) && m.role === 'assistant',
    );
  const canPrompt =
    canContinue &&
    !turn.collaboration &&
    !turn.reasoning &&
    !turn.duringDialogue &&
    ['KNOWN', 'UNPRICED'].includes(facts.billing.status) &&
    !(facts.billing.status === 'KNOWN' && facts.billing.exceedsDeclaredTokenCeiling);
  if (read.state === 'unavailable')
    return {
      read: true,
      retry: false,
      notice: n.unavailable,
      ...(canPrompt && !seen(n.unavailable) && { ask: read.language }),
    };
  const retry =
    canPrompt &&
    read.state !== 'failed' &&
    !!read.tool &&
    advertisedToolsInPrompt(request.prompt).includes(read.tool) &&
    remainingReasoningSteps(run) >= 2 &&
    !seen(n.retry);
  return { read: true, retry, notice: retry ? n.retry : n.unverified };
}

export function checkFileDelivery(
  store: Store,
  artifacts: ArtifactStore,
  host: UserResultPort,
  ctx: UserResultContext,
  canContinue = true,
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
  const messages = store.recordsForTask<UserMessageRecord>('user-message', task.id);
  const workspace = host.workspace(task.id);
  const sourceRequest = store.getRecord<ModelExecutionRecord>(
    'model-execution',
    turn.operationId,
  )?.request;
  const read = issuedRead(sourceRequest?.prompt);
  if (read && read.state !== 'confirmed')
    return checkRequestedRead(ctx, sourceRequest!, read, messages, host, canContinue);
  const requirements = currentFileRequirements(
    store,
    task,
    messages,
    artifacts,
    store.getRecord<{ goal: string }>('user-root', task.id)?.goal,
    workspace?.id,
  );
  const intent = requirements && copyRequirement(requirements, read, artifacts);
  if (!intent || (!intent.paths.length && !intent.standalone && !reportsDelivery(ctx.responseText)))
    return;
  const fromVersion = intent.continuation?.fromVersion ?? task.inputVersion;
  const noticesForTask = notices[intent.locale];
  const blocked = reportsBlocker(ctx.responseText);
  const stopNotice = (notice: string): FileCheck => ({
    retry: false,
    ...(blocked && { explanation: true as const }),
    notice: blocked ? notice + '\n\n' + ctx.responseText : notice,
  });
  const { prior, tools } = deliveryHistory(store, host, ctx, fromVersion);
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
    const previous = store.getRecord<UserQuestionView>('user-question', task.id);
    const alreadyAsked =
      previous?.taskId === task.id &&
      prior.has(previous.questionId) &&
      previous.question.options.some((o) => o.id === 'workspace_access');
    if (
      !canContinue ||
      alreadyAsked ||
      external ||
      turn.collaboration ||
      tools.some((t) => t.call.name === 'workspace.edit')
    )
      return intent.paths.length || intent.standalone
        ? stopNotice(noticesForTask.missing)
        : undefined;
    return { retry: false, notice: noticesForTask.ask, ask: intent.locale };
  }
  const current = tools.filter((t) => t.authorizationVersion === task.authorizationVersion);
  const { checkpoint, unexpected, writes, refused } = fileCheckpoint(
    artifacts,
    workspace,
    intent,
    current,
  );
  const missing = checkpoint.targets.filter((t) => t.state !== 'confirmed');
  if (!missing.length) return;
  if (external && !intent.paths.length && !intent.standalone) return;
  // Allow a new reminder only when a requested file was actually added since
  // the last one. The target count bounds the number of such retries.
  const reminders = messages.flatMap((m) => {
    const t = m.turnId && prior.get(m.turnId);
    return t && t.runId === run.id && isDeliveryReminder(m) ? [t.ordinal] : [];
  });
  const lastReminder = Math.max(-1, ...reminders);
  const progress = writes.some((w) => (prior.get(w.sourceTurnId)?.ordinal ?? -1) > lastReminder);
  const eligible =
    !blocked &&
    !external &&
    !unexpected &&
    current.length === tools.length &&
    missing.every(
      (t) => t.state === 'unverified' || (t.state === 'content_mismatch' && t.appendOnly),
    ) &&
    tools.every((t) => refused.has(t.id) || (t.state === 'SUCCEEDED' && t.resultStatus === 'OK')) &&
    (facts.billing.status === 'KNOWN' || facts.billing.status === 'UNPRICED') &&
    !(facts.billing.status === 'KNOWN' && facts.billing.exceedsDeclaredTokenCeiling) &&
    !!sourceRequest &&
    advertisedToolsInPrompt(sourceRequest.prompt).includes('workspace.edit');
  const retry =
    eligible &&
    canContinue &&
    remainingReasoningSteps(run) >= 2 &&
    (!reminders.length || (progress && reminders.length < checkpoint.targets.length));
  return retry
    ? { retry, notice: noticesForTask.retry }
    : {
        ...stopNotice(writes.length ? noticesForTask.mismatch : noticesForTask.missing),
        targets: checkpoint.targets,
        ...(eligible &&
          canContinue &&
          (intent.paths.length > 0 || intent.standalone) && {
            resumeAtAuthorization: task.authorizationVersion,
          }),
      };
}

export function fileAccessQuestion(check: FileCheck) {
  const zh = check.ask === 'zh';
  return {
    prompt: check.notice,
    multiSelect: false,
    allowCustom: false,
    options: check.read
      ? [
          {
            id: 'project_read_access',
            label: zh ? '选择包含源文件的项目' : 'Select the source project',
          },
          {
            id: 'provide_contents',
            label: zh ? '我会提供文件内容' : 'I will supply the file contents',
          },
        ]
      : [
          { id: 'workspace_access', label: zh ? '检查项目权限' : 'Review project access' },
          { id: 'keep_read_only', label: zh ? '保持只读' : 'Keep read-only' },
        ],
  };
}
